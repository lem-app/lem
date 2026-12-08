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

// Package relay is the control plane's side of the per-user monthly relay
// allowance (ADR-0006 Appendix C, R-8): it counts the relay meter's signed
// usage reports into relay_usage, answers the meter with the handles over
// their allowance, and decides at every mint whether a user may relay:
// yes, no because the allowance is used up ("exhausted"), or no for
// everyone because the meter cannot be trusted now ("unavailable", fail
// closed). Each user relays from two pools (ADR-0015 §8.4, O-11), own (the
// user's own machines) and shared (what is shared with them), each with its
// own handle and its own allowance, so a hostile shared app can spend the
// shared pool only; the caller names the pool from the connection's
// authorisation. Each allowance is the user's entitlement (ADR-0011 §10.3,
// internal/cp/entitlements): the deployment's configured allowance for the
// free plan, unless the operator overrode it. The meter itself, which
// reads coturn's log beside coturn and ends over handles' sessions, is
// internal/cp/relaymeter: it knows handles only, and needs no pool.
package relay

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"sort"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/entitlements"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Appendix C's numbers.
const (
	// Interval is F, how often the meter reports, even empty.
	Interval = 10 * time.Second
	// StaleAfter: no counted report for this long fails closed, and the
	// meter ends every mapped session once its reports go unacknowledged
	// this long.
	StaleAfter = 60 * time.Second
	// Window is the span of the two other fail-closed triggers.
	Window = 5 * time.Minute
	// MinMints in Window with no allocation reported fails closed.
	MinMints = 5
	// UnmappedLimit is the unmapped bytes in Window that fail closed.
	UnmappedLimit = 50_000_000
	// Rate is R, the most one handle can be charged per second: user-quota
	// 16 × the 2 charged directions of an allocation (out to the client,
	// out to the peer: each delivered byte once, ADR-0006 §17 R8.20) ×
	// max-bps 625,000 B/s (deploy/coturn/turnserver.conf). A report
	// charges each pool of a user (one handle each) at most R × the time
	// it covers.
	Rate = 16 * 2 * 625_000
	// mintSettle: a mint this recent may not have allocated yet, so the
	// allocation trigger counts only older ones.
	mintSettle = 3 * Interval
	// StartGrace: after a CP start with no fresh report, relay is allowed
	// this long. Appendix C.7 gives one interval; the meter's next report
	// can arrive a full interval after the CP is back, plus the network's
	// time, so two (implementation note R8.14).
	StartGrace = 2 * Interval
)

// State is what a user may do with the relay now.
type State int

const (
	// OK: relay credentials are minted.
	OK State = iota
	// Exhausted: the user's allowance for the month is used up.
	Exhausted
	// Unavailable: the meter is not trusted now; no one relays.
	Unavailable
)

// Options are New's inputs.
type Options struct {
	// Metered: the deployment sets an allowance (turn.allowance), so the
	// meter runs and each user's allowance is enforced. Without it every
	// user relays without limit, whatever their entitlements say: there is
	// no meter to count with.
	Metered bool
	// Entitlements gives each user's allowances (RelayBytes and
	// SharedRelayBytes, bytes per UTC month; Unlimited, or at least 0).
	// Required when Metered.
	Entitlements *entitlements.Lookup
	Secret       string // the TURN secret, which K_m and handles derive from
	DB           *store.DB
	Now          func() time.Time // nil = time.Now
}

// Ledger counts reports and decides mints. A nil *Ledger, or one not
// metered, allows every user and serves no route.
type Ledger struct {
	metered bool
	ents    *entitlements.Lookup
	secret  string
	key     []byte
	db      *store.DB
	now     func() time.Time
	started time.Time

	mu      sync.Mutex
	seen    time.Time // the last counted report's arrival
	samples []sample  // counted reports in the last Window
	mints   []time.Time
	closed  string // the fail-closed reason last logged, "" when open
	alerted string // the alert last logged, "" when none
}

type sample struct {
	at               time.Time
	allocs, unmapped int64
}

// New returns a ledger; with an allowance it reads when the meter last
// reported, which a restart keeps (Appendix C.7).
func New(ctx context.Context, o Options) (*Ledger, error) {
	now := o.Now
	if now == nil {
		now = time.Now
	}
	l := &Ledger{metered: o.Metered, ents: o.Entitlements, secret: o.Secret, db: o.DB, now: now, started: now()}
	if !l.Enabled() {
		return l, nil
	}
	if o.Entitlements == nil {
		return nil, errors.New("relay: a metered ledger needs the entitlements lookup")
	}
	l.key = turn.MeterKey(o.Secret)
	seen, err := o.DB.RelayMeterSeen(ctx)
	if err != nil {
		return nil, err
	}
	l.seen = seen
	return l, nil
}

// Enabled reports whether the deployment meters relay (an allowance is
// configured).
func (l *Ledger) Enabled() bool { return l != nil && l.metered }

// Status is the ledger's state as Run last evaluated it (at most Interval
// old), for the admin dashboard (ADR-0012), which must not change it:
// reading it neither evaluates the triggers nor logs.
type Status struct {
	Enabled         bool
	Allowance       int64     // the free plan's own, before any user's override
	SharedAllowance int64     // the free plan's shared, before any user's override
	FailClosed      string    // why relay is refused to everyone, or ""
	Alert           string    // the warning that does not refuse relay, or ""
	LastReport      time.Time // the last counted report's arrival; zero if none
}

// Status returns the ledger's state.
func (l *Ledger) Status() Status {
	if !l.Enabled() {
		return Status{}
	}
	plan := l.ents.Plan(entitlements.Free)
	l.mu.Lock()
	defer l.mu.Unlock()
	return Status{Enabled: true, Allowance: plan.RelayBytes, SharedAllowance: plan.SharedRelayBytes,
		FailClosed: l.closed, Alert: l.alerted, LastReport: l.seen}
}

// AllowanceOf is e's allowance of pool: RelayBytes for Own,
// SharedRelayBytes for Shared.
func AllowanceOf(e entitlements.Entitlements, pool turn.Pool) int64 {
	if pool == turn.Shared {
		return e.SharedRelayBytes
	}
	return e.RelayBytes
}

// Decide is what userID may do with the relay of pool now. Fail closed
// first: a meter that cannot be trusted cannot say who is under the
// allowance. The allowance is the user's entitlement of that pool, read at
// every decision, so an operator's override takes effect at the user's
// next connection; the other pool's usage never counts.
func (l *Ledger) Decide(ctx context.Context, userID string, pool turn.Pool) (State, error) {
	if !pool.Valid() {
		return Unavailable, errors.New("relay: no such pool")
	}
	if !l.Enabled() {
		return OK, nil
	}
	now := l.now()
	if l.FailClosed(now) != "" {
		return Unavailable, nil
	}
	e, err := l.ents.For(ctx, userID)
	if err != nil {
		return Unavailable, err
	}
	allowance := AllowanceOf(e, pool)
	if allowance == entitlements.Unlimited {
		return OK, nil
	}
	used, err := l.db.RelayUsage(ctx, userID, string(pool), store.Month(now))
	if err != nil {
		return Unavailable, err
	}
	if used >= allowance {
		return Exhausted, nil
	}
	return OK, nil
}

// Over is every handle at or over its pool's allowance in now's UTC
// month, sorted: what the meter is told to end. A handle is one user's
// pool, so a user over the shared allowance has the shared handle ended
// and the own one kept, and the reverse. Each allowance is the user's
// entitlement, so a user whose override is lower than the plan's is ended
// at it, and one whose allowance is 0 is ended whatever they used.
func (l *Ledger) Over(ctx context.Context, now time.Time) ([]string, error) {
	handles, err := l.db.RelayHandleUsage(ctx, store.Month(now))
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(handles))
	seen := map[string]bool{}
	for _, h := range handles {
		if !seen[h.UserID] {
			seen[h.UserID] = true
			ids = append(ids, h.UserID)
		}
	}
	ents, err := l.ents.ForUsers(ctx, ids)
	if err != nil {
		return nil, err
	}
	over := []string{}
	for _, h := range handles {
		e, ok := ents[h.UserID]
		if !ok {
			// A handle's user always exists (a foreign key); were one
			// missing, nothing of theirs may relay.
			over = append(over, h.Handle)
			continue
		}
		if a := AllowanceOf(e, turn.Pool(h.Pool)); a != entitlements.Unlimited && h.Bytes >= a {
			over = append(over, h.Handle)
		}
	}
	sort.Strings(over)
	return over, nil
}

// Minted records a relay credential minted for userID's pool: its handle
// and pool, so the meter's reports reach that pool, before the credential
// leaves the CP; and,
// for a relay-only connection, the time, for the allocation trigger. Only
// relay-only mints count there: the host end of a relay-only connection
// always allocates (the engine's pion is given the relay alone), while a
// browser on an auto connection that goes direct may never allocate
// (WebKit in the harness did not: implementation note R8.3).
func (l *Ledger) Minted(ctx context.Context, userID string, pool turn.Pool, relayOnly bool) error {
	if !pool.Valid() {
		return errors.New("relay: no such pool")
	}
	if !l.Enabled() {
		return nil
	}
	if err := l.db.PutRelayHandle(ctx, turn.PoolHandle(l.secret, userID, pool), userID, string(pool)); err != nil {
		return err
	}
	if relayOnly {
		l.mu.Lock()
		l.mints = append(l.mints, l.now())
		l.mu.Unlock()
	}
	return nil
}

// FailClosed is why no one may relay at now, or "" (Appendix C.7):
//   - no counted report for StaleAfter, with StartGrace after the CP
//     starts (seen_at survives a restart);
//   - more than UnmappedLimit unmapped bytes reported in Window (the
//     meter counts only relayed, peer-side bytes as unmapped, which need
//     an authenticated allocation: review relay-allowance-1 B-1).
//
// C.7's third trigger, relay-only mints with no allocation seen, is an
// alert only (Alert): one user can make it happen with their own
// connections, so it must not close relay for everyone (review
// relay-allowance-1 B-2; owner's decision 2026-11-30). A change is
// logged at Warn.
func (l *Ledger) FailClosed(now time.Time) string {
	if !l.Enabled() {
		return ""
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.prune(now)
	reason := ""
	seen := l.seen
	if grace := l.started.Add(StartGrace - StaleAfter); grace.After(seen) {
		seen = grace
	}
	var unmapped int64
	for _, s := range l.samples {
		unmapped += s.unmapped
	}
	switch {
	case now.Sub(seen) > StaleAfter:
		reason = "no relay meter report for 60 s"
	case unmapped > UnmappedLimit:
		reason = "the meter saw over 50 MB of unmapped relay usage"
	}
	if reason != l.closed {
		if reason != "" {
			slog.Warn("relay: fail closed: relay refused to every user", "reason", reason)
		} else {
			slog.Warn("relay: open again: the meter is reporting", "was", l.closed)
		}
		l.closed = reason
	}
	return reason
}

// Alert is a warning that does not refuse relay, or "": MinMints or more
// relay-only mints in Window, each older than mintSettle, while the
// reports of Window name no allocation. A meter blind to allocations, or
// one user's connections that never reach the offer, look alike here, so
// it goes to the operator (the CP's log at Warn, and the meter's status,
// which raises the TURN host's warning), not to every user.
func (l *Ledger) Alert(now time.Time) string {
	if !l.Enabled() {
		return ""
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.prune(now)
	var allocs int64
	for _, s := range l.samples {
		allocs += s.allocs
	}
	settled := 0
	for _, t := range l.mints {
		if !t.After(now.Add(-mintSettle)) {
			settled++
		}
	}
	reason := ""
	if settled >= MinMints && allocs == 0 {
		reason = "relay-only credentials minted but the meter saw no allocation"
	}
	if reason != l.alerted {
		if reason != "" {
			slog.Warn("relay: alert: relay still allowed; check the meter", "reason", reason)
		} else {
			slog.Warn("relay: alert cleared", "was", l.alerted)
		}
		l.alerted = reason
	}
	return reason
}

func (l *Ledger) prune(now time.Time) {
	cut := now.Add(-Window)
	i := 0
	for i < len(l.samples) && !l.samples[i].at.After(cut) {
		i++
	}
	l.samples = l.samples[i:]
	j := 0
	for j < len(l.mints) && !l.mints[j].After(cut) {
		j++
	}
	l.mints = l.mints[j:]
}

// Run evaluates FailClosed every Interval, so that a change is logged when
// it happens rather than at the next connection, until ctx ends.
func (l *Ledger) Run(ctx context.Context) {
	if !l.Enabled() {
		return
	}
	t := time.NewTicker(Interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			l.FailClosed(l.now())
			l.Alert(l.now())
		}
	}
}

// Report is POST /v1/relay/report, the meter's report (Appendix C.5).
// nginx passes it only from the TURN instance's address; here a request
// with an Origin, Fetch Metadata or a cookie is refused (a browser's, never
// the meter's), then the signature over the exact body, then the body.
// A (coturn_boot, seq) is counted once; a replay is answered but counts
// nothing and is no sign of life.
func (l *Ledger) Report(w http.ResponseWriter, r *http.Request) {
	if len(r.Header.Values("Origin")) > 0 || r.Header.Get("Sec-Fetch-Site") != "" || len(r.Cookies()) > 0 {
		httpx.Problem(w, "forbidden_origin")
		return
	}
	if mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/json" {
		httpx.Problem(w, "bad_request")
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, MaxReportBytes))
	if err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			httpx.Problem(w, "too_large")
		} else {
			httpx.Problem(w, "bad_request")
		}
		return
	}
	if !Verify(l.key, body, r.Header.Get(SignatureHeader)) {
		slog.Warn("relay: a report with a bad signature was refused")
		httpx.Problem(w, "unauthenticated")
		return
	}
	rep, err := ParseReport(body)
	if err != nil {
		slog.Warn("relay: a signed report did not parse", "err", err)
		httpx.Problem(w, "bad_request")
		return
	}
	now := l.now()
	usage := make(map[string]int64, len(rep.Usage))
	for _, u := range rep.Usage {
		usage[u.Handle] = u.Bytes
	}
	got, err := l.db.ApplyRelayReport(r.Context(), store.RelayReport{Boot: rep.CoturnBoot, Seq: rep.Seq, Usage: usage,
		Span: time.Duration(rep.SpanMS) * time.Millisecond},
		now, Rate, Interval)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	// A counted report is the meter's sign of life, and its allocations and
	// unmapped bytes join the window, as soon as it is counted: if what
	// follows fails, the meter sends the same report again, which is then
	// a duplicate and would carry neither (an unmapped flood would never
	// reach the trigger).
	if !got.Duplicate {
		l.mu.Lock()
		if now.After(l.seen) {
			l.seen = now
		}
		l.samples = append(l.samples, sample{at: now, allocs: rep.Allocs, unmapped: rep.Unmapped})
		l.mu.Unlock()
	}
	// Answered duplicate or not: a replayed report still learns who is over.
	over, err := l.Over(r.Context(), now)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	for a, n := range got.Clamped {
		slog.Warn("relay: a report charged a user more than the relay can carry; the excess was not counted",
			"user_id", a.UserID, "pool", a.Pool, "excess_bytes", n)
	}
	if got.Unknown > 0 {
		slog.Warn("relay: usage of handles no mint recorded was charged to no one", "bytes", got.Unknown)
	}
	writeJSON(w, Answer{Over: over, FailClosed: l.FailClosed(now), Alert: l.Alert(now)})
}

func writeJSON(w http.ResponseWriter, v any) {
	b, err := json.Marshal(v)
	if err != nil {
		httpx.Problem(w, "internal")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(b)
}

// Usage is GET /v1/relay/usage: the signed-in user's relayed bytes this
// UTC month and their allowance, for each pool whose allowance is not
// unlimited (own: their own machines; shared: what is shared with them),
// and when the month resets (Appendix C, Numbers; ADR-0015 §8.4). A user
// both of whose allowances are unlimited is answered as a deployment
// without an allowance is: not_found.
func (l *Ledger) Usage(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	now := l.now().UTC()
	e, err := l.ents.For(r.Context(), p.User.ID)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	resp := wire.RelayUsageResponse{ResetsAt: NextMonth(now).UnixMilli()}
	for _, pool := range turn.Pools {
		allowance := AllowanceOf(e, pool)
		if allowance == entitlements.Unlimited {
			continue
		}
		used, err := l.db.RelayUsage(r.Context(), p.User.ID, string(pool), store.Month(now))
		if err != nil {
			httpx.Internal(w, r, err)
			return
		}
		u := &wire.RelayPoolUsage{Used: used, Allowance: allowance}
		if pool == turn.Shared {
			resp.Shared = u
		} else {
			resp.Own = u
		}
	}
	if resp.Own == nil && resp.Shared == nil {
		httpx.NotFound(w)
		return
	}
	httpx.Reply(w, r, http.StatusOK, "relay.usage.response", resp)
}

// NextMonth is the start of the UTC month after t's.
func NextMonth(t time.Time) time.Time {
	t = t.UTC()
	return time.Date(t.Year(), t.Month()+1, 1, 0, 0, 0, 0, time.UTC)
}
