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

// A csam report is refused only by its own network's and reporter's limits, never by one other
// reporters can fill. The network limiters never evict a live network, so a reporter cannot reset
// its count by flooding them with others.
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

const (
	PerReporter     = 10
	PerNetwork      = 20
	PerSubject      = 20
	DailyCap        = 500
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

// CSAMCeiling refuses nothing: past it a csam report is stored with its text cut to CSAMOverflowText bytes.
const (
	CSAMPerNetwork   = 3
	CSAMPerReporter  = 3
	CSAMCeiling      = 1000
	CSAMOverflowText = 280
)

// IPv6 /48s are cheap to churn through.
const (
	MaxNetworks     = 10000
	NetworkOverflow = 100
	overflowKey     = "overflow"
)

var ErrLimited = errors.New("reports: limited")

// One refusal for both, so that a report cannot probe for grants.
var ErrNoSuchGrant = errors.New("reports: no such grant")

// false for a link that proves nothing, exactly as for a grant that does not exist.
type GrantCheck func(ctx context.Context, grantID, reporterUserID string, linkTokenHash []byte) (bool, error)

type Refused struct {
	Err     error
	Contact string
}

func (e *Refused) Error() string {
	if e.Contact == "" {
		return e.Err.Error() + "; the report was not stored, and this deployment names no abuse contact"
	}
	return fmt.Sprintf("%v; the report was not stored: write to %s instead", e.Err, e.Contact)
}

func (e *Refused) Unwrap() error { return e.Err }

type Options struct {
	DB           *store.DB
	Now          func() time.Time
	AbuseContact string
	// nil: any report naming a grant is refused.
	GrantExists GrantCheck
}

type Submission struct {
	ReporterUserID string
	Network        string // the reporter's network, already truncated (IPv4 /24, IPv6 /48); never a full IP
	SubjectUserID  string
	SubjectGrantID string
	Reason         string
	Text           string
	// Only the grant check sees it; it is never stored.
	LinkTokenHash []byte
}

type Intake struct {
	db          *store.DB
	now         func() time.Time
	grantExists GrantCheck
	contact     string

	reporter     *ratelimit.Window // user:<id>
	network      *ratelimit.Window
	overflow     *ratelimit.Window
	subject      *ratelimit.Window // user:<id>, grant:<id>
	all          *ratelimit.Window
	csamNetwork  *ratelimit.Window
	csamReporter *ratelimit.Window
	csamAll      *ratelimit.Window

	mu        sync.Mutex
	lastAlert time.Time
	unalerted int
	capAlert  time.Time
	csamAlert time.Time
	fullAlert time.Time
}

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

// Anything else is refused, so that no full address reaches the intake's memory.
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

// s.Network comes from httpx.ClientAddr with TrustProxyHeaders, never from anywhere else. The reporter's
// and network's limits are charged before the grant lookup, so it cannot probe grant IDs faster than a
// reporter may report; the rest only once the report would be stored.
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

// One step, so two reports at once cannot both pass a limit only one of them fits.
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

// A network the full csam limiter does not hold has no daily csam limit of its own: the hourly limits held it.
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

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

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

func (in *Intake) stored(now time.Time) {
	in.mu.Lock()
	in.unalerted++
	in.mu.Unlock()
	in.flush(now)
}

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

func (in *Intake) Flush() { in.flush(in.now()) }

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
