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

// Fails closed: when the meter cannot be trusted no one relays. Two pools, own and shared, so a
// hostile shared app spends the shared pool only; the caller names the pool from the authorisation.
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

const (
	Interval = 10 * time.Second
	// No counted report for this long fails closed; the meter ends every mapped session once its
	// reports go unacknowledged this long.
	StaleAfter    = 60 * time.Second
	Window        = 5 * time.Minute
	MinMints      = 5
	UnmappedLimit = 50_000_000
	// user-quota 16 × 2 charged directions × max-bps 625,000 B/s: must stay in step with
	// deploy/coturn/turnserver.conf.
	Rate = 16 * 2 * 625_000
	// A mint this recent may not have allocated yet.
	mintSettle = 3 * Interval
	// The meter's next report can arrive a full interval after the CP is back, plus the network's time.
	StartGrace = 2 * Interval
)

type State int

const (
	OK State = iota
	Exhausted
	Unavailable
)

type Options struct {
	// Without it every user relays without limit, whatever their entitlements say: there is no meter.
	Metered      bool
	Entitlements *entitlements.Lookup
	Secret       string
	DB           *store.DB
	Now          func() time.Time
}

// A nil *Ledger, or one not metered, allows every user and serves no route.
type Ledger struct {
	metered bool
	ents    *entitlements.Lookup
	secret  string
	key     []byte
	db      *store.DB
	now     func() time.Time
	started time.Time

	mu      sync.Mutex
	seen    time.Time
	samples []sample
	mints   []time.Time
	closed  string
	alerted string
}

type sample struct {
	at               time.Time
	allocs, unmapped int64
}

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

func (l *Ledger) Enabled() bool { return l != nil && l.metered }

// Reading it neither evaluates the triggers nor logs: the admin dashboard must not change it.
type Status struct {
	Enabled         bool
	Allowance       int64
	SharedAllowance int64
	FailClosed      string
	Alert           string
	LastReport      time.Time
}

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

func AllowanceOf(e entitlements.Entitlements, pool turn.Pool) int64 {
	if pool == turn.Shared {
		return e.SharedRelayBytes
	}
	return e.RelayBytes
}

// Fail closed first: a meter that cannot be trusted cannot say who is under the allowance.
// The other pool's usage never counts.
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
			// A handle's user always exists (a foreign key); were one missing, nothing of theirs may relay.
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

// Recorded before the credential leaves the CP. Only relay-only mints count toward the allocation
// trigger: a browser on an auto connection that goes direct may never allocate.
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

// Relay-only mints with no allocation seen are an alert only: one user can cause that with their
// own connections, so it must not close relay for everyone.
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

// A request with an Origin, Fetch Metadata or a cookie is a browser's, never the meter's: refused.
// A (coturn_boot, seq) is counted once; a replay is answered but counts nothing and is no sign of life.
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
	// Counted as soon as it is: should what follows fail, the meter resends it as a duplicate that
	// carries nothing, and an unmapped flood would never reach the trigger.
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

func NextMonth(t time.Time) time.Time {
	t = t.UTC()
	return time.Date(t.Year(), t.Month()+1, 1, 0, 0, 0, 0, time.UTC)
}
