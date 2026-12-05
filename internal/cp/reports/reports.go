// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

// Package reports is the intake of abuse reports (ADR-0010 §9, ADR-0011
// §12.3), with the limits ADR-0011 §20 step 2 puts before any report
// button or form exists: every report goes through Intake.Submit, which
// stores it in the one reports table only if
//
//   - it is a valid report (store.Report.Validate);
//   - its reporter (a user) and its source network are within their
//     hourly limits;
//   - the grant it names, if any, exists and the reporter is a party to
//     it (Options.GrantExists);
//   - its subjects (the user and the grant it names) are within their
//     daily limit, and the deployment within its daily cap; a csam report
//     is never refused by either, and has a daily cap of its own
//     (CSAMDailyCap), so that nobody can use the shared cap to keep one
//     out.
//
// The limits are in memory, as the control plane's other rate limits
// (ADR-0006 §9.3): a restart forgets them. Nothing here holds an address:
// the caller passes the reporter's network, an IPv4 /24 or an IPv6 /48,
// and a submission naming anything finer is refused. The network must be
// derived from the client address the control plane's other limits use
// and nothing else: httpx.Network of httpx.ClientAddr(r,
// cfg.TrustProxyHeaders), so that X-Real-IP is believed only behind a
// proxy configured to overwrite it. The network limiter holds at most
// MaxNetworks networks and never evicts a live one (a reporter cannot
// reset its own count by flooding it with others): while it is full, a
// report from a network it does not hold is refused, unless a signed-in
// user files it, whose own hourly limit then holds it.
//
// The operator hears of reports through the log: one line with the prefix
// AlertPrefix at most once per AlertEvery, carrying the count since the
// last, and one when the daily cap is reached (docs/operations/deploy.md,
// "Limits and abuse reports").
package reports

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/netip"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/cp/ratelimit"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/token"
)

// The intake limits. Reports are evidence for a person to read, not
// traffic: a real reporter files a handful, so the limits are set to stop
// one account or one network from burying the operator, and the daily cap
// bounds what the table and the operator take on the worst day. A subject
// that reaches its daily limit has been reported enough for the operator
// to act; more of the same adds nothing they need that day.
const (
	PerReporter     = 10  // reports per reporting user per hour
	PerNetwork      = 20  // reports per source network (/24 or /48) per hour
	PerSubject      = 20  // reports naming one user, or one grant, per day
	DailyCap        = 500 // reports per deployment per day
	reporterWindow  = time.Hour
	subjectWindow   = 24 * time.Hour
	AlertEvery      = time.Hour
	AlertPrefix     = "WARNING: abuse reports:"
	reportIDPrefix  = "rpt"
	networkV4Bits   = 24
	networkV6Bits   = 48
	allKey          = "all"
	reporterKeyHead = "user:"
)

// CSAMDailyCap is the csam reports a deployment takes per day, apart from
// DailyCap: other reports cannot use it up, and it still bounds a flood of
// csam reports (each also within its reporter's and its network's hourly
// limits). A real day brings a handful at most.
const CSAMDailyCap = 100

// MaxNetworks bounds the networks the network limiter holds: IPv6 /48s are
// cheap to churn through.
const MaxNetworks = 10000

// ErrLimited is a report refused by a limit: the reporter's, the
// network's, a subject's or the daily cap. Nothing was stored.
var ErrLimited = errors.New("reports: limited")

// ErrNoSuchGrant is a report naming a grant that does not exist, or one
// the reporter is not a party to: the two are one refusal, so that a
// report cannot probe for grants. Nothing was stored.
var ErrNoSuchGrant = errors.New("reports: no such grant")

// GrantCheck reports whether a grant (a share or a publication) with this
// ID exists and the reporter (a user ID, "" for an anonymous visitor) may
// report it: for a share, its owner, its grantee, or the invitee it is
// addressed to (store.DB.ShareReportable). false for any other reporter,
// exactly as for a grant that does not exist.
type GrantCheck func(ctx context.Context, grantID, reporterUserID string) (bool, error)

// Options are New's inputs.
type Options struct {
	DB  *store.DB
	Now func() time.Time // nil = time.Now
	// GrantExists checks a grant the report names. nil: any report naming
	// a grant is refused (ErrNoSuchGrant), since there is nothing it could
	// name (a control plane without sharing).
	GrantExists GrantCheck
}

// Submission is one report as a caller files it.
type Submission struct {
	ReporterUserID string // "" anonymous
	Network        string // the reporter's network, already truncated (IPv4 /24, IPv6 /48); never a full IP
	SubjectUserID  string
	SubjectGrantID string
	Reason         string // one of store.ReportReasons
	Text           string
}

// Intake files reports within the limits.
type Intake struct {
	db          *store.DB
	now         func() time.Time
	grantExists GrantCheck

	reporter *ratelimit.Window // user:<id>
	network  *ratelimit.Window // the network prefix
	subject  *ratelimit.Window // user:<id>, grant:<id>
	all      *ratelimit.Window // allKey
	csam     *ratelimit.Window // allKey: csam reports, apart from all

	mu        sync.Mutex
	lastAlert time.Time // when the last coalesced line went out; zero: never
	unalerted int       // reports stored since it
	capAlert  time.Time // when the daily cap's line went out
	csamAlert time.Time // when the csam cap's line went out
	fullAlert time.Time // when the full network table's line went out
}

// New returns an intake.
func New(o Options) *Intake {
	now := o.Now
	if now == nil {
		now = time.Now
	}
	return &Intake{
		db: o.DB, now: now, grantExists: o.GrantExists,
		reporter: ratelimit.New(PerReporter, reporterWindow),
		network:  ratelimit.New(PerNetwork, reporterWindow),
		subject:  ratelimit.New(PerSubject, subjectWindow),
		all:      ratelimit.New(DailyCap, subjectWindow),
		csam:     ratelimit.New(CSAMDailyCap, subjectWindow),
	}
}

// networkKey returns s as the limiter's key: an IPv4 /24 or an IPv6 /48,
// masked. Anything else (an address, another length) is refused, so that
// no full address reaches the intake's memory.
func networkKey(s string) (string, bool) {
	p, err := netip.ParsePrefix(s)
	if err != nil || p != p.Masked() {
		return "", false
	}
	if (p.Addr().Is4() && p.Bits() == networkV4Bits) ||
		(p.Addr().Is6() && !p.Addr().Is4In6() && p.Bits() == networkV6Bits) {
		return p.String(), true
	}
	return "", false
}

// Submit validates s, applies the limits and stores it, returning its ID.
// s.Network is httpx.Network(ip, 24, 48) of the ip httpx.ClientAddr gives
// for the request with the configuration's TrustProxyHeaders, never an
// address taken from anywhere else.
// Refusals: an error wrapping store.ErrBadReport (not a valid report, or
// a network that is not a /24 or /48), ErrLimited, ErrNoSuchGrant; any
// other error is the database's.
//
// The reporter's and the network's limits are charged before the grant is
// looked up, so the lookup cannot be used to probe grant IDs faster than a
// reporter may report; the subjects' limits and the daily cap only once
// the report would be stored, so that reports naming nothing cannot use
// them up.
func (in *Intake) Submit(ctx context.Context, s Submission) (string, error) {
	now := in.now()
	r := store.Report{
		ID: reportIDPrefix + token.ULID(now), CreatedAt: now, ReporterUserID: s.ReporterUserID,
		SubjectUserID: s.SubjectUserID, SubjectGrantID: s.SubjectGrantID, Reason: s.Reason, Text: s.Text,
	}
	if err := r.Validate(); err != nil {
		return "", err
	}
	netKey, ok := networkKey(s.Network)
	if !ok {
		return "", fmt.Errorf("%w: the network is not an IPv4 /24 or an IPv6 /48", store.ErrBadReport)
	}
	if s.ReporterUserID != "" && !in.reporter.Allow(reporterKeyHead+s.ReporterUserID, now) {
		return "", ErrLimited
	}
	if ok, full := in.network.AllowBounded(netKey, now, MaxNetworks); !ok && (!full || s.ReporterUserID == "") {
		if full {
			in.alertOnce(&in.fullAlert, now, fmt.Sprintf("%s the network limiter holds %d networks: anonymous reports "+
				"from any other are refused until one ages out", AlertPrefix, MaxNetworks))
		}
		return "", ErrLimited
	}
	if s.SubjectGrantID != "" {
		if in.grantExists == nil {
			return "", ErrNoSuchGrant
		}
		ok, err := in.grantExists(ctx, s.SubjectGrantID, s.ReporterUserID)
		if err != nil {
			return "", err
		}
		if !ok {
			return "", ErrNoSuchGrant
		}
	}
	var subjects []string
	if s.SubjectUserID != "" {
		subjects = append(subjects, "user:"+s.SubjectUserID)
	}
	if s.SubjectGrantID != "" {
		subjects = append(subjects, "grant:"+s.SubjectGrantID)
	}
	if !in.charge(subjects, s.Reason == store.ReasonCSAM, now) {
		return "", ErrLimited
	}
	if err := in.db.AddReport(ctx, r); err != nil {
		return "", err
	}
	in.stored(now)
	return r.ID, nil
}

// charge applies the subjects' daily limit and the daily cap, and counts
// the report against each, as one step: two reports at once cannot both
// pass a limit only one of them fits. A csam report is charged to
// CSAMDailyCap alone: neither the subjects' limit nor the shared cap,
// which anyone can fill, ever refuses one.
func (in *Intake) charge(subjects []string, csam bool, now time.Time) bool {
	if csam {
		if in.csam.Allow(allKey, now) {
			return true
		}
		in.alertOnce(&in.csamAlert, now, fmt.Sprintf("%s the daily csam cap of %d is reached: further csam reports "+
			"are refused until it frees", AlertPrefix, CSAMDailyCap))
		return false
	}
	in.mu.Lock()
	defer in.mu.Unlock()
	for _, k := range subjects {
		if in.subject.Exceeded(k, now) {
			return false
		}
	}
	if !in.all.Allow(allKey, now) {
		if in.capAlert.IsZero() || now.Sub(in.capAlert) >= subjectWindow {
			in.capAlert = now
			slog.Warn(fmt.Sprintf("%s the daily cap of %d is reached: further reports are refused until it frees",
				AlertPrefix, DailyCap), "cap", DailyCap)
		}
		return false
	}
	for _, k := range subjects {
		in.subject.Add(k, now)
	}
	return true
}

// alertOnce logs line at most once per subjectWindow, *last recording
// when it last did.
func (in *Intake) alertOnce(last *time.Time, now time.Time, line string) {
	in.mu.Lock()
	due := last.IsZero() || now.Sub(*last) >= subjectWindow
	if due {
		*last = now
	}
	in.mu.Unlock()
	if due {
		slog.Warn(line)
	}
}

// stored counts a stored report toward the coalesced alert and writes it
// if it is due.
func (in *Intake) stored(now time.Time) {
	in.mu.Lock()
	in.unalerted++
	in.mu.Unlock()
	in.flush(now)
}

// flush writes the coalesced line, "N new since the last alert", when
// reports were stored since the last line and that line is at least
// AlertEvery old (or there was none): at most one line per AlertEvery.
func (in *Intake) flush(now time.Time) {
	in.mu.Lock()
	n := in.unalerted
	due := n > 0 && (in.lastAlert.IsZero() || now.Sub(in.lastAlert) >= AlertEvery)
	if due {
		in.lastAlert, in.unalerted = now, 0
	}
	in.mu.Unlock()
	if due {
		slog.Warn(fmt.Sprintf("%s %d new since the last alert; read them with lem-control admin reports", AlertPrefix, n),
			"new", n)
	}
}

// Flush writes the coalesced line if it is due: Run calls it every
// minute, so that the tail of a burst is reported within AlertEvery and a
// minute of its last line even if no report follows.
func (in *Intake) Flush() { in.flush(in.now()) }

// Run calls Flush every minute until ctx ends.
func (in *Intake) Run(ctx context.Context) {
	t := time.NewTicker(time.Minute)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			in.Flush()
		}
	}
}
