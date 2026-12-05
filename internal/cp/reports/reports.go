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
//     it (Options.GrantExists), by their account or by the link of an
//     invitation they hold (Submission.LinkTokenHash);
//   - its subjects (the user and the grant it names) are within their
//     daily limit, and the deployment within its daily cap;
//   - a csam report is refused by neither of those, nor by any limit
//     other reporters can fill: only by its own network's and its own
//     reporter's daily csam limits (CSAMPerNetwork, CSAMPerReporter).
//     Past CSAMCeiling csam reports a day it is still stored, its text
//     cut to CSAMOverflowText bytes, so that a flood bounds what the
//     table takes without keeping a real report out.
//
// Every refusal is a *Refused naming the deployment's abuse mailbox
// (config abuse_contact, ADR-0011 §12.3), so that the route can tell a
// reporter a limit turned away where to write instead.
//
// The limits are in memory, as the control plane's other rate limits
// (ADR-0006 §9.3): a restart forgets them. Nothing here holds an address:
// the caller passes the reporter's network, an IPv4 /24 or an IPv6 /48,
// and a submission naming anything finer is refused. The network must be
// derived from the client address the control plane's other limits use
// and nothing else: httpx.Network of httpx.ClientAddr(r,
// cfg.TrustProxyHeaders), so that X-Real-IP is believed only behind a
// proxy configured to overwrite it. The network limiters hold at most
// MaxNetworks networks each and never evict a live one (a reporter cannot
// reset its own count by flooding them with others). While the hourly one
// is full, anonymous reports from networks it does not hold share one
// allowance, NetworkOverflow an hour, so that reporting degrades rather
// than stops; a signed-in reporter's own hourly limit holds theirs. While
// the csam one is full, a network it does not hold has no daily csam
// limit of its own (the hourly limits still hold it).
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
	"unicode/utf8"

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

// The csam limits, apart from DailyCap and PerSubject, which anyone can
// fill. A real reporter files one or two; a network or a reporter past
// three a day is flooding. CSAMCeiling is no refusal: past it, csam
// reports are stored with their text cut to CSAMOverflowText bytes (the
// subjects, the reason and the time are kept whole).
const (
	CSAMPerNetwork   = 3    // csam reports per source network per day
	CSAMPerReporter  = 3    // csam reports per reporting user per day
	CSAMCeiling      = 1000 // csam reports per deployment per day stored whole
	CSAMOverflowText = 280  // bytes of text kept past CSAMCeiling
)

// MaxNetworks bounds the networks each network limiter holds: IPv6 /48s
// are cheap to churn through. NetworkOverflow is the hourly allowance the
// networks the full hourly limiter does not hold share.
const (
	MaxNetworks     = 10000
	NetworkOverflow = 100
	overflowKey     = "overflow"
)

// ErrLimited is a report refused by a limit: the reporter's, the
// network's, a subject's or the daily cap. Nothing was stored.
var ErrLimited = errors.New("reports: limited")

// ErrNoSuchGrant is a report naming a grant that does not exist, or one
// the reporter is not a party to: the two are one refusal, so that a
// report cannot probe for grants. Nothing was stored.
var ErrNoSuchGrant = errors.New("reports: no such grant")

// GrantCheck reports whether a grant (a share or a publication) with this
// ID exists and the reporter (a user ID, "" for an anonymous visitor) may
// report it: for a share, its owner, its grantee, the invitee it is
// addressed to, or one who holds its link (linkTokenHash, the hash of the
// invitation's link token the reporter presented; nil for none)
// (store.DB.ShareReportable). false for any other reporter, and for a
// link that proves nothing, exactly as for a grant that does not exist.
type GrantCheck func(ctx context.Context, grantID, reporterUserID string, linkTokenHash []byte) (bool, error)

// Refused is every error Submit returns: the reason (ErrLimited,
// ErrNoSuchGrant, store.ErrBadReport, or the database's error), which
// errors.Is sees through it, and the deployment's abuse mailbox, which its
// message names so that a route returning it tells the reporter where to
// write instead.
type Refused struct {
	Err     error
	Contact string // config abuse_contact; "" none configured
}

func (e *Refused) Error() string {
	if e.Contact == "" {
		return e.Err.Error() + "; the report was not stored, and this deployment names no abuse contact"
	}
	return fmt.Sprintf("%v; the report was not stored: write to %s instead", e.Err, e.Contact)
}

func (e *Refused) Unwrap() error { return e.Err }

// Options are New's inputs.
type Options struct {
	DB  *store.DB
	Now func() time.Time // nil = time.Now
	// AbuseContact is the deployment's abuse mailbox (config
	// abuse_contact), named by every refusal.
	AbuseContact string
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
	// LinkTokenHash is the hash of an invitation's link token the reporter
	// presented as their standing to report SubjectGrantID (ADR-0010
	// §17): only the grant check sees it, and it is never stored.
	LinkTokenHash []byte
}

// Intake files reports within the limits.
type Intake struct {
	db          *store.DB
	now         func() time.Time
	grantExists GrantCheck
	contact     string

	reporter     *ratelimit.Window // user:<id>
	network      *ratelimit.Window // the network prefix
	overflow     *ratelimit.Window // overflowKey: networks the full network limiter does not hold
	subject      *ratelimit.Window // user:<id>, grant:<id>
	all          *ratelimit.Window // allKey
	csamNetwork  *ratelimit.Window // the network prefix: csam reports
	csamReporter *ratelimit.Window // user:<id>: csam reports
	csamAll      *ratelimit.Window // allKey: csam reports stored whole

	mu        sync.Mutex
	lastAlert time.Time // when the last coalesced line went out; zero: never
	unalerted int       // reports stored since it
	capAlert  time.Time // when the daily cap's line went out
	csamAlert time.Time // when the csam ceiling's line went out
	fullAlert time.Time // when the full network table's line went out
}

// New returns an intake.
func New(o Options) *Intake {
	now := o.Now
	if now == nil {
		now = time.Now
	}
	return &Intake{
		db: o.DB, now: now, grantExists: o.GrantExists, contact: o.AbuseContact,
		reporter:     ratelimit.New(PerReporter, reporterWindow),
		network:      ratelimit.New(PerNetwork, reporterWindow),
		overflow:     ratelimit.New(NetworkOverflow, reporterWindow),
		subject:      ratelimit.New(PerSubject, subjectWindow),
		all:          ratelimit.New(DailyCap, subjectWindow),
		csamNetwork:  ratelimit.New(CSAMPerNetwork, subjectWindow),
		csamReporter: ratelimit.New(CSAMPerReporter, subjectWindow),
		csamAll:      ratelimit.New(CSAMCeiling, subjectWindow),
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
// Every error is a *Refused naming the abuse contact, wrapping
// store.ErrBadReport (not a valid report, or a network that is not a /24
// or /48), ErrLimited, ErrNoSuchGrant, or the database's error.
//
// The reporter's and the network's limits are charged before the grant is
// looked up, so the lookup cannot be used to probe grant IDs faster than a
// reporter may report; the subjects' limits, the daily cap and the csam
// limits only once the report would be stored, so that reports naming
// nothing cannot use them up.
func (in *Intake) Submit(ctx context.Context, s Submission) (string, error) {
	id, err := in.submit(ctx, s)
	if err != nil {
		return "", &Refused{Err: err, Contact: in.contact}
	}
	return id, nil
}

func (in *Intake) submit(ctx context.Context, s Submission) (string, error) {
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
	if ok, full := in.network.AllowBounded(netKey, now, MaxNetworks); full {
		in.alertOnce(&in.fullAlert, now, fmt.Sprintf("%s the network limiter holds %d networks: anonymous reports "+
			"from any other share %d an hour until some age out", AlertPrefix, MaxNetworks, NetworkOverflow))
		if s.ReporterUserID == "" && !in.overflow.Allow(overflowKey, now) {
			return "", ErrLimited
		}
	} else if !ok {
		return "", ErrLimited
	}
	if s.SubjectGrantID != "" {
		if in.grantExists == nil {
			return "", ErrNoSuchGrant
		}
		ok, err := in.grantExists(ctx, s.SubjectGrantID, s.ReporterUserID, s.LinkTokenHash)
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
	if s.Reason == store.ReasonCSAM {
		whole, ok := in.chargeCSAM(s.ReporterUserID, netKey, now)
		if !ok {
			return "", ErrLimited
		}
		if !whole {
			r.Text = truncate(r.Text, CSAMOverflowText)
		}
	} else if !in.charge(subjects, now) {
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
// pass a limit only one of them fits. A csam report is never charged
// here (chargeCSAM).
func (in *Intake) charge(subjects []string, now time.Time) bool {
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

// chargeCSAM applies a csam report's own limits, as one step: its
// reporter's (signed in) and its network's daily csam limits, which only
// that reporter and that network can use up, refuse it (ok false); the
// deployment's CSAMCeiling never does, but past it the report is stored
// cut (whole false). A network the full csam limiter does not hold has no
// daily csam limit of its own: the hourly limits held it already.
func (in *Intake) chargeCSAM(reporter, netKey string, now time.Time) (whole, ok bool) {
	in.mu.Lock()
	if reporter != "" && in.csamReporter.Exceeded(reporterKeyHead+reporter, now) {
		in.mu.Unlock()
		return false, false
	}
	if allowed, full := in.csamNetwork.AllowBounded(netKey, now, MaxNetworks); !allowed && !full {
		in.mu.Unlock()
		return false, false
	}
	if reporter != "" {
		in.csamReporter.Add(reporterKeyHead+reporter, now)
	}
	whole = in.csamAll.Allow(allKey, now)
	in.mu.Unlock()
	if !whole {
		in.alertOnce(&in.csamAlert, now, fmt.Sprintf("%s the daily csam ceiling of %d is reached: further csam reports "+
			"are stored with their text cut to %d bytes until it frees", AlertPrefix, CSAMCeiling, CSAMOverflowText))
	}
	return whole, true
}

// truncate is s cut to at most n bytes, at a character boundary.
func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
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
