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

package live_test

// The relay allowance's control-plane side (ADR-0006 Appendix C, R-8):
// minting under the allowance and fail-closed, and the meter's report
// endpoint. Each SECURE test fails without its control.

import (
	"context"
	"encoding/json"
	"net/http"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/relay"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	turnSecret = "turn-secret"
	allowance  = 50_000_000 // the harness lane's 50 MB
	bootA      = "0123456789abcdef0123456789abcdef"
	bootB      = "fedcba9876543210fedcba9876543210"
)

func withAllowance(s *cptest.Setup) {
	s.Config.TURN = config.TURN{URLs: []string{"stun:turn.lem.test:3478", "turn:turn.lem.test:3478?transport=udp"},
		Secret: turnSecret, TTL: time.Minute, Allowance: allowance}
}

// meterReport is one report as the meter sends it, signed with key.
type meterReport struct {
	rep    relay.Report
	key    []byte
	header http.Header
	body   []byte // overrides the encoding
}

func send(t *testing.T, h *cptest.Harness, m meterReport) *cptest.Response {
	t.Helper()
	if m.rep.Usage == nil {
		m.rep.Usage = []relay.Use{}
	}
	body := m.body
	if body == nil {
		var err error
		if body, err = m.rep.Encode(); err != nil {
			t.Fatal(err)
		}
	}
	key := m.key
	if key == nil {
		key = turn.MeterKey(turnSecret)
	}
	hdr := http.Header{relay.SignatureHeader: {relay.Sign(key, body)}}
	for k, v := range m.header {
		hdr[k] = v
	}
	return h.Do(cptest.Request{Method: http.MethodPost, Path: "/v1/relay/report", Body: body, Header: hdr})
}

func answer(t *testing.T, r *cptest.Response) relay.Answer {
	t.Helper()
	if r.Status != http.StatusOK {
		t.Fatalf("report: %d %s", r.Status, r.Body)
	}
	var a relay.Answer
	if err := json.Unmarshal(r.Body, &a); err != nil {
		t.Fatal(err)
	}
	return a
}

// relayUse is a relay.usage.response read for these tests: the own pool's
// line flat (Own false when it is absent, the pool unlimited), the shared
// pool's as sent.
type relayUse struct {
	Own                       bool
	Used, Allowance, ResetsAt int64
	Shared                    *wire.RelayPoolUsage
}

// usage is the user's relay.usage.response.
func usage(t *testing.T, b *cptest.Browser) relayUse {
	t.Helper()
	r := cptest.Body[wire.RelayUsageResponse](t, b.Do(http.MethodGet, "/v1/relay/usage", nil), "relay.usage.response")
	u := relayUse{ResetsAt: r.ResetsAt, Shared: r.Shared}
	if r.Own != nil {
		u.Own, u.Used, u.Allowance = true, r.Own.Used, r.Own.Allowance
	}
	return u
}

// relayOf is a connection's TURN entries and its relay note.
func relayOf(t *testing.T, w *world, transport string) (turnURLs int, note string, problem string) {
	t.Helper()
	r := w.b.Connections(w.m.ID, trm, transport)
	if r.Status != http.StatusCreated {
		return 0, "", r.Error()
	}
	cr := cptest.Body[wire.ConnectionCreateResponse](t, r, "connection.create.response")
	for _, s := range cr.ICEServers {
		for _, u := range s.URLs {
			if strings.HasPrefix(u, "turn:") || strings.HasPrefix(u, "turns:") {
				turnURLs++
			}
		}
	}
	return turnURLs, cr.Relay, ""
}

func handleFor(w *world) string {
	_, _, id := w.b.Me()
	return turn.Handle(turnSecret, id)
}

// alive keeps the meter reporting (empty reports), as the real one does
// every interval, so that fail-closed stays off while a test advances
// the clock.
type alive struct {
	t   *testing.T
	h   *cptest.Harness
	seq int64
}

func (a *alive) tick(d time.Duration, usage ...relay.Use) relay.Answer {
	a.t.Helper()
	a.h.Clock.Advance(d)
	a.seq++
	return answer(a.t, send(a.t, a.h, meterReport{rep: relay.Report{CoturnBoot: bootA, Seq: a.seq, Usage: usage}}))
}

// SECURE (Appendix C.7): over the allowance a user gets no TURN entry; an
// auto connection is still created, STUN only, saying "exhausted"; a
// relay-only one is refused with relay_exhausted. The answer to the meter
// names the user's handle; another user is unaffected; the usage endpoint
// says so, with the next month's start. A new month starts again.
func TestRelayAllowanceExhausted(t *testing.T) {
	w := setup(t, withAllowance)
	m := &alive{t: t, h: w.h}
	if n, note, p := relayOf(t, w, "auto"); n != 1 || note != "" || p != "" {
		t.Fatalf("under the allowance: %d TURN urls, relay %q, problem %q", n, note, p)
	}
	h := handleFor(w)
	a := m.tick(relay.Interval, relay.Use{Handle: h, Bytes: allowance - 1})
	if len(a.Over) != 0 {
		t.Fatalf("one byte under the allowance, over: %v", a.Over)
	}
	if u := usage(t, w.b); u.Used != allowance-1 || u.Allowance != allowance {
		t.Fatalf("usage %+v", u)
	}
	if n, _, _ := relayOf(t, w, "auto"); n != 1 {
		t.Fatal("one byte under the allowance, no relay")
	}
	a = m.tick(relay.Interval, relay.Use{Handle: h, Bytes: 1})
	if len(a.Over) != 1 || a.Over[0] != h {
		t.Fatalf("SECURE: at the allowance, the meter is told over=%v, want [%s]", a.Over, h)
	}
	n, note, p := relayOf(t, w, "auto")
	if p != "" || n != 0 || note != "exhausted" {
		t.Fatalf("SECURE: over the allowance an auto connection got %d TURN urls, relay %q, problem %q", n, note, p)
	}
	if _, _, p := relayOf(t, w, "relay"); p != "relay_exhausted" {
		t.Fatalf("SECURE: over the allowance a relay-only connection got %q, want relay_exhausted", p)
	}
	u := usage(t, w.b)
	now := w.h.Clock.Now().UTC()
	next := time.Date(now.Year(), now.Month()+1, 1, 0, 0, 0, 0, time.UTC)
	if u.Used != allowance || u.ResetsAt != next.UnixMilli() {
		t.Fatalf("usage %+v, want used %d resets %d", u, allowance, next.UnixMilli())
	}
	// Another user relays.
	bob := w.h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	bm := cptest.EnrollMachine(t, bob, w.h.NewEngine("192.0.2.11"))
	bm.Snapshot(t, bm.Connect(t, w.h), 1, cptest.Terminal(trm))
	r := bob.Connections(bm.ID, trm, "relay")
	if r.Status != http.StatusCreated {
		t.Fatalf("SECURE: with alice over, bob's relay-only connection: %d %s", r.Status, r.Body)
	}
	// The next UTC month starts at zero (read from the store: a session
	// would not outlive the clock moved that far).
	_, _, aliceID := w.b.Me()
	if n, err := w.h.Core.DB.RelayUsage(context.Background(), aliceID, "own", store.Month(next)); err != nil || n != 0 {
		t.Fatalf("the next month: used %d %v", n, err)
	}
	if store.Month(next.Add(-time.Millisecond)) != store.Month(now) || store.Month(next) == store.Month(now) {
		t.Fatalf("months: %s %s", store.Month(now), store.Month(next))
	}
}

// SECURE (Appendix C.5): a report counts only with the right signature
// over its exact bytes, and never with an Origin, Fetch Metadata or a
// cookie (a browser's request); a refused report is no sign of life.
func TestRelayReportRefused(t *testing.T) {
	w := setup(t, withAllowance)
	relayOf(t, w, "auto") // records alice's handle
	h := handleFor(w)
	use := relay.Report{CoturnBoot: bootA, Seq: 1, Usage: []relay.Use{{Handle: h, Bytes: allowance}}}
	w.h.Clock.Advance(relay.Interval)
	wrongKey := turn.MeterKey("another-secret")
	other, _ := relay.Report{CoturnBoot: bootA, Seq: 1, Usage: []relay.Use{{Handle: h, Bytes: 1}}}.Encode()
	for _, tc := range []struct {
		name string
		m    meterReport
		want string
	}{
		{"another key", meterReport{rep: use, key: wrongKey}, "unauthenticated"},
		{"the TURN secret itself as key", meterReport{rep: use, key: []byte(turnSecret)}, "unauthenticated"},
		{"a signature over other bytes", meterReport{rep: use, header: http.Header{relay.SignatureHeader: {relay.Sign(turn.MeterKey(turnSecret), other)}}}, "unauthenticated"},
		{"no signature", meterReport{rep: use, header: http.Header{relay.SignatureHeader: {""}}}, "unauthenticated"},
		{"an Origin", meterReport{rep: use, header: http.Header{"Origin": {cptest.Origin}}}, "forbidden_origin"},
		{"Fetch Metadata", meterReport{rep: use, header: http.Header{"Sec-Fetch-Site": {"same-origin"}}}, "forbidden_origin"},
		{"a cookie", meterReport{rep: use, header: http.Header{"Cookie": {"__Host-lem_session=x"}}}, "forbidden_origin"},
		{"an unknown member, signed", meterReport{rep: use, body: []byte(`{"coturn_boot":"` + bootA + `","seq":1,"allocs":0,"unmapped":0,"usage":[{"handle":"` + h + `","bytes":50000000}],"x":1}`)}, "bad_request"},
		{"a case-folded duplicate, signed", meterReport{rep: use, body: []byte(`{"coturn_boot":"` + bootA + `","seq":1,"allocs":0,"unmapped":0,"usage":[{"handle":"` + h + `","bytes":1}],"USAGE":[{"handle":"` + h + `","bytes":50000000}]}`)}, "bad_request"},
		{"a handle twice, signed", meterReport{rep: relay.Report{CoturnBoot: bootA, Seq: 1, Usage: []relay.Use{{Handle: h, Bytes: 1}, {Handle: h, Bytes: allowance}}}}, "bad_request"},
		{"negative bytes, signed", meterReport{rep: relay.Report{CoturnBoot: bootA, Seq: 1, Usage: []relay.Use{{Handle: h, Bytes: -1}}}}, "bad_request"},
	} {
		if r := send(t, w.h, tc.m); r.Error() != tc.want {
			t.Errorf("SECURE: %s: %d %s, want %s", tc.name, r.Status, r.Body, tc.want)
		}
	}
	if u := usage(t, w.b); u.Used != 0 {
		t.Fatalf("SECURE: refused reports charged alice %d bytes", u.Used)
	}
	// None was a sign of life: with no report counted the meter is stale.
	w.h.Clock.Advance(relay.StaleAfter)
	if _, note, _ := relayOf(t, w, "auto"); note != "unavailable" {
		t.Fatalf("SECURE: refused reports kept the meter alive: relay %q", note)
	}
}

// SECURE (Appendix C.5): each (coturn_boot, seq) counts once: a replay, or
// a report behind its stream, counts nothing and keeps nothing alive;
// another boot's seq 1 counts.
func TestRelayReportReplay(t *testing.T) {
	w := setup(t, withAllowance)
	relayOf(t, w, "auto")
	h := handleFor(w)
	w.h.Clock.Advance(relay.Interval)
	rep := relay.Report{CoturnBoot: bootA, Seq: 2, Usage: []relay.Use{{Handle: h, Bytes: 1000}}}
	answer(t, send(t, w.h, meterReport{rep: rep}))
	for i := 0; i < 3; i++ {
		w.h.Clock.Advance(relay.Interval)
		answer(t, send(t, w.h, meterReport{rep: rep}))
	}
	rep.Seq = 1
	answer(t, send(t, w.h, meterReport{rep: rep}))
	if u := usage(t, w.b); u.Used != 1000 {
		t.Fatalf("SECURE: a report replayed charged %d bytes, want 1000", u.Used)
	}
	rep.CoturnBoot, rep.Seq = bootB, 1
	answer(t, send(t, w.h, meterReport{rep: rep}))
	if u := usage(t, w.b); u.Used != 2000 {
		t.Fatalf("another boot's report: used %d, want 2000", u.Used)
	}
	// Replays are no sign of life.
	w.h.Clock.Advance(relay.StaleAfter - relay.Interval)
	for i := 0; i < 5; i++ {
		w.h.Clock.Advance(relay.Interval)
		answer(t, send(t, w.h, meterReport{rep: rep}))
	}
	if _, note, _ := relayOf(t, w, "auto"); note != "unavailable" {
		t.Fatalf("SECURE: replayed reports kept the meter alive: relay %q", note)
	}
}

// SECURE (Appendix C.5): a user is charged at most R × the time since the
// previous report; and usage of a handle no mint recorded is charged to no
// one.
func TestRelayReportClamp(t *testing.T) {
	w := setup(t, withAllowance)
	relayOf(t, w, "auto")
	h := handleFor(w)
	m := &alive{t: t, h: w.h}
	m.tick(relay.Interval)
	m.tick(relay.Interval, relay.Use{Handle: h, Bytes: 1 << 40}, relay.Use{Handle: "aaaaaaaaaaaaaaaa", Bytes: 1 << 30})
	if u := usage(t, w.b); u.Used != int64(relay.Rate)*10 {
		t.Fatalf("SECURE: 1 TiB in 10 s charged %d, want R x 10 s = %d", u.Used, int64(relay.Rate)*10)
	}
	_, _, aliceID := w.b.Me()
	db := w.h.Core.DB
	for _, uid := range []string{aliceID} {
		n, err := db.RelayUsage(context.Background(), uid, "own", store.Month(w.h.Clock.Now()))
		if err != nil || n != int64(relay.Rate)*10 {
			t.Fatalf("usage of %s: %d %v", uid, n, err)
		}
	}
	// A report covering 60 s (the catch-up after a CP outage), arriving
	// 10 s after the previous one, is clamped at R x 60 s (review
	// relay-allowance-1 S-2); a span past MaxSpan is refused.
	before := usage(t, w.b).Used
	w.h.Clock.Advance(relay.Interval)
	m.seq++
	answer(t, send(t, w.h, meterReport{rep: relay.Report{CoturnBoot: bootA, Seq: m.seq, SpanMS: 60_000,
		Usage: []relay.Use{{Handle: h, Bytes: 1 << 40}}}}))
	if got := usage(t, w.b).Used - before; got != int64(relay.Rate)*60 {
		t.Fatalf("a report covering 60 s charged %d, want R x 60 s = %d", got, int64(relay.Rate)*60)
	}
	m.seq++
	if r := send(t, w.h, meterReport{rep: relay.Report{CoturnBoot: bootA, Seq: m.seq, SpanMS: relay.MaxSpan.Milliseconds() + 1}}); r.Error() != "bad_request" {
		t.Fatalf("SECURE: a span past MaxSpan: %d %s", r.Status, r.Body)
	}
}

// SECURE (Appendix C.7): fail closed, for everyone, on each trigger: no
// counted report for 60 s (with two intervals of grace after a start);
// over 50 MB
// unmapped in 5 minutes. A relay-only connection is refused unavailable;
// an auto one goes STUN only, saying "unavailable". Each clears.
func TestRelayFailClosed(t *testing.T) {
	t.Run("stale", func(t *testing.T) {
		w := setup(t, withAllowance)
		// Grace: no report yet, within StartGrace of the start.
		if n, note, _ := relayOf(t, w, "auto"); n != 1 || note != "" {
			t.Fatalf("within the grace: %d TURN urls, relay %q", n, note)
		}
		w.h.Clock.Advance(relay.StartGrace + time.Second)
		if n, note, _ := relayOf(t, w, "auto"); n != 0 || note != "unavailable" {
			t.Fatalf("SECURE: no report since the start: %d TURN urls, relay %q", n, note)
		}
		if _, _, p := relayOf(t, w, "relay"); p != "unavailable" {
			t.Fatalf("SECURE: no report: relay-only got %q", p)
		}
		m := &alive{t: t, h: w.h}
		m.tick(0)
		if n, note, _ := relayOf(t, w, "auto"); n != 1 || note != "" {
			t.Fatalf("a report: %d TURN urls, relay %q", n, note)
		}
		w.h.Clock.Advance(relay.StaleAfter + time.Second)
		if _, note, _ := relayOf(t, w, "auto"); note != "unavailable" {
			t.Fatalf("SECURE: 61 s without a report: relay %q", note)
		}
	})
	t.Run("no allocations", func(t *testing.T) {
		w := setup(t, withAllowance)
		m := &alive{t: t, h: w.h}
		m.tick(0)
		// Auto mints do not count: a browser whose connection goes direct
		// may never allocate.
		for i := 0; i < relay.MinMints; i++ {
			if n, _, _ := relayOf(t, w, "auto"); n != 1 {
				t.Fatalf("auto mint %d: no relay", i+1)
			}
		}
		for i := 0; i < 4; i++ {
			m.tick(relay.Interval) // allocs 0
		}
		if n, note, _ := relayOf(t, w, "auto"); n != 1 || note != "" {
			t.Fatalf("%d auto mints, no allocation: relay %q, want open", relay.MinMints, note)
		}
		// Relay-only mints, on a second terminal (the CP caps connections
		// per resource).
		w.m.Snapshot(t, w.ctl, 2, cptest.Terminal(trm), cptest.Terminal(trm2))
		for i := 0; i < relay.MinMints; i++ {
			if r := w.b.Connections(w.m.ID, trm2, "relay"); r.Status != http.StatusCreated {
				t.Fatalf("relay-only mint %d: %d %s", i+1, r.Status, r.Body)
			}
		}
		var a relay.Answer
		for i := 0; i < 4; i++ {
			a = m.tick(relay.Interval) // allocs 0
		}
		// SECURE (review relay-allowance-1 B-2): one user's own relay-only
		// connections that never allocate raise the alert, for the
		// operator, and close relay for no one: not for her, not for
		// another user.
		if a.Alert == "" || a.FailClosed != "" {
			t.Fatalf("%d relay-only mints, no allocation: the meter was told alert %q, fail_closed %q", relay.MinMints, a.Alert, a.FailClosed)
		}
		if n, note, _ := relayOf(t, w, "auto"); n != 1 || note != "" {
			t.Fatalf("SECURE: one user's %d relay-only mints with no allocation closed relay: %d TURN urls, relay %q", relay.MinMints, n, note)
		}
		bob := w.h.NewBrowser()
		bob.Login("idp", cptest.Bob.Subject)
		bm := cptest.EnrollMachine(t, bob, w.h.NewEngine("192.0.2.11"))
		bm.Snapshot(t, bm.Connect(t, w.h), 1, cptest.Terminal(trm))
		if r := bob.Connections(bm.ID, trm, "relay"); r.Status != http.StatusCreated {
			t.Fatalf("SECURE: alice's relay-only mints closed relay for bob: %d %s", r.Status, r.Body)
		}
		// An allocation reported clears the alert.
		m.h.Clock.Advance(relay.Interval)
		m.seq++
		a = answer(t, send(t, w.h, meterReport{rep: relay.Report{CoturnBoot: bootA, Seq: m.seq, Allocs: 1, Usage: []relay.Use{}}}))
		if a.Alert != "" {
			t.Fatalf("an allocation seen: alert %q", a.Alert)
		}
	})
	t.Run("unmapped", func(t *testing.T) {
		w := setup(t, withAllowance)
		m := &alive{t: t, h: w.h}
		m.tick(0)
		m.h.Clock.Advance(relay.Interval)
		m.seq++
		a := answer(t, send(t, w.h, meterReport{rep: relay.Report{CoturnBoot: bootA, Seq: m.seq, Unmapped: relay.UnmappedLimit + 1, Usage: []relay.Use{}}}))
		if a.FailClosed == "" {
			t.Fatal("SECURE: the meter was not told the CP fails closed")
		}
		if _, note, _ := relayOf(t, w, "auto"); note != "unavailable" {
			t.Fatalf("SECURE: over 50 MB unmapped: relay %q", note)
		}
		for i := 0; i < 31; i++ {
			m.tick(relay.Interval)
		}
		if n, note, _ := relayOf(t, w, "auto"); n != 1 || note != "" {
			t.Fatalf("5 minutes later: %d TURN urls, relay %q", n, note)
		}
	})
}

// SECURE (Appendix C.1, C.7): a credential is minted only once its handle
// is recorded, so its usage reaches its user; the TTL is capped under an
// allowance.
func TestRelayMintRecordsHandle(t *testing.T) {
	w := setup(t, withAllowance)
	n, _, _ := relayOf(t, w, "auto")
	if n != 1 {
		t.Fatal("no relay")
	}
	m := &alive{t: t, h: w.h}
	m.tick(relay.Interval, relay.Use{Handle: handleFor(w), Bytes: 1234})
	if u := usage(t, w.b); u.Used != 1234 {
		t.Fatalf("SECURE: a minted handle's usage reached its user as %d bytes", u.Used)
	}
	cfg := *w.h.Core.Config
	cfg.TURN.TTL = 3 * time.Minute
	if err := cfg.Validate(); err == nil || !strings.Contains(err.Error(), "at most 2m") {
		t.Fatalf("SECURE: a 3-minute TTL under an allowance: %v", err)
	}
}

// Without an allowance there is no meter: no route, and relay as before.
func TestRelayNoAllowance(t *testing.T) {
	w := setup(t, withTURN)
	if r := send(t, w.h, meterReport{rep: relay.Report{CoturnBoot: bootA, Seq: 1}}); r.Error() != "not_found" {
		t.Fatalf("report without an allowance: %d %s", r.Status, r.Body)
	}
	if r := w.b.Do(http.MethodGet, "/v1/relay/usage", nil); r.Error() != "not_found" {
		t.Fatalf("usage without an allowance: %d %s", r.Status, r.Body)
	}
	w.h.Clock.Advance(time.Hour)
	if n, note, _ := relayOf(t, w, "auto"); n != 1 || note != "" {
		t.Fatalf("no allowance: %d TURN urls, relay %q", n, note)
	}
	// An override does not turn a meter on: without one, nothing counts.
	_, _, alice := w.b.Me()
	w.h.MustAdmin("entitle", alice, "relay=0", "--note", "test: no meter")
	if n, note, _ := relayOf(t, w, "auto"); n != 1 || note != "" {
		t.Fatalf("no allowance, an override of 0: %d TURN urls, relay %q", n, note)
	}
}

// SECURE (ADR-0011 §10.3): the relay allowance is the user's entitlement,
// on both paths that enforce it, the mint (Decide) and the meter's answer
// (Over), and on the usage line. An override below the deployment's
// allowance stops the user at it; one above lets them past it; unlimited is
// never over and has no usage line; 0 stops them before another byte, and
// the meter is told to end what is open; removing the override restores
// the plan's, the deployment's. Another user keeps the deployment's
// allowance throughout. Overrides are set with the real admin command.
func TestRelayAllowanceFollowsEntitlement(t *testing.T) {
	w := setup(t, withAllowance)
	m := &alive{t: t, h: w.h}
	_, _, alice := w.b.Me()
	h := handleFor(w)
	if n, _, _ := relayOf(t, w, "auto"); n != 1 {
		t.Fatal("no relay to start with")
	}
	bob := w.h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	bm := cptest.EnrollMachine(t, bob, w.h.NewEngine("192.0.2.11"))
	bm.Snapshot(t, bm.Connect(t, w.h), 1, cptest.Terminal(trm))
	bobRelays := func() bool { return bob.Connections(bm.ID, trm, "relay").Status == http.StatusCreated }
	if !bobRelays() {
		t.Fatal("bob: no relay to start with")
	}
	_, _, bobID := bob.Me()
	bh := turn.Handle(turnSecret, bobID)
	over := func(a relay.Answer, want ...string) {
		t.Helper()
		sort.Strings(want)
		if want == nil {
			want = []string{}
		}
		if !reflect.DeepEqual(a.Over, want) {
			t.Fatalf("SECURE: the meter is told over=%v, want %v", a.Over, want)
		}
	}

	// Below the deployment's 50 MB.
	const low = 10_000_000
	w.h.MustAdmin("entitle", alice, "relay=10MB", "--note", "test: below the plan")
	if u := usage(t, w.b); u.Allowance != low {
		t.Fatalf("SECURE: the usage line says allowance %d, want the override's %d", u.Allowance, low)
	}
	over(m.tick(relay.Interval, relay.Use{Handle: h, Bytes: low - 1}, relay.Use{Handle: bh, Bytes: low}))
	if n, _, _ := relayOf(t, w, "auto"); n != 1 {
		t.Fatal("one byte under the override, no relay")
	}
	over(m.tick(relay.Interval, relay.Use{Handle: h, Bytes: 1}), h)
	if n, note, p := relayOf(t, w, "auto"); n != 0 || note != "exhausted" || p != "" {
		t.Fatalf("SECURE: at the override an auto connection got %d TURN urls, relay %q, problem %q", n, note, p)
	}
	if _, _, p := relayOf(t, w, "relay"); p != "relay_exhausted" {
		t.Fatalf("SECURE: at the override a relay-only connection got %q", p)
	}
	if !bobRelays() {
		t.Fatal("SECURE: bob, at 10 MB of the deployment's 50, was refused")
	}

	// Above it: past the deployment's allowance, still under hers.
	w.h.MustAdmin("entitle", alice, "relay=100MB", "--note", "test: above the plan")
	over(m.tick(relay.Interval, relay.Use{Handle: h, Bytes: allowance - low}))
	if n, note, _ := relayOf(t, w, "auto"); n != 1 || note != "" {
		t.Fatalf("at the deployment's allowance, under her 100 MB: %d TURN urls, relay %q", n, note)
	}
	if u := usage(t, w.b); u.Used != allowance || u.Allowance != 100_000_000 {
		t.Fatalf("usage %+v", u)
	}

	// Unlimited: never over, and no usage line for the pool, as without an
	// allowance; with both pools unlimited, no usage at all.
	w.h.MustAdmin("entitle", alice, "relay=unlimited", "--note", "test: unlimited")
	over(m.tick(relay.Interval, relay.Use{Handle: h, Bytes: 100_000_000}))
	if n, note, _ := relayOf(t, w, "auto"); n != 1 || note != "" {
		t.Fatalf("unlimited at 150 MB: %d TURN urls, relay %q", n, note)
	}
	if u := usage(t, w.b); u.Own || u.Shared == nil || u.Shared.Allowance != allowance {
		t.Fatalf("usage with the own pool unlimited: %+v", u)
	}
	w.h.MustAdmin("entitle", alice, "relay_shared=unlimited", "--note", "test: unlimited")
	if r := w.b.Do(http.MethodGet, "/v1/relay/usage", nil); r.Error() != "not_found" {
		t.Fatalf("usage of an unlimited user: %d %s", r.Status, r.Body)
	}
	w.h.MustAdmin("entitle", alice, "relay_shared=default")

	// 0: no relay, whatever was used, and the meter ends what is open.
	w.h.MustAdmin("entitle", alice, "relay=0", "--note", "test: relay off")
	over(m.tick(relay.Interval), h)
	if _, _, p := relayOf(t, w, "relay"); p != "relay_exhausted" {
		t.Fatalf("SECURE: with relay 0 a relay-only connection got %q", p)
	}

	// Removed: the plan's, the deployment's 50 MB, which she is over; bob
	// reaches it too.
	w.h.MustAdmin("entitle", alice, "relay=default")
	if u := usage(t, w.b); u.Allowance != allowance {
		t.Fatalf("usage after the override went: %+v", u)
	}
	over(m.tick(relay.Interval, relay.Use{Handle: bh, Bytes: allowance - low}), h, bh)
	if bobRelays() {
		t.Fatal("SECURE: bob at the deployment's allowance still relays")
	}
}

// breakEntitlements makes every entitlements lookup fail until the
// returned function restores the table.
func breakEntitlements(t *testing.T, w *world) (restore func()) {
	t.Helper()
	db := w.h.Core.DB.SQL()
	if _, err := db.Exec(`ALTER TABLE entitlement_overrides RENAME TO entitlement_overrides_gone`); err != nil {
		t.Fatal(err)
	}
	return func() {
		t.Helper()
		if _, err := db.Exec(`ALTER TABLE entitlement_overrides_gone RENAME TO entitlement_overrides`); err != nil {
			t.Fatal(err)
		}
	}
}

// SECURE: the meter is told to end a handle whose user the entitlements
// lookup does not return (a row the foreign key should have prevented):
// with no allowance to read, nothing of that handle may relay.
func TestRelayOverEndsAHandleWithoutAUser(t *testing.T) {
	w := setup(t, withAllowance)
	m := &alive{t: t, h: w.h}
	ctx := context.Background()
	conn, err := w.h.Core.DB.SQL().Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	const ghost = "ghost0handle0000"
	for _, q := range []string{`PRAGMA foreign_keys = OFF`,
		`INSERT INTO relay_handles (handle, user_id) VALUES ('` + ghost + `', 'u_gone')`, `PRAGMA foreign_keys = ON`} {
		if _, err := conn.ExecContext(ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	conn.Close()
	a := m.tick(relay.Interval) // usage of it could not be charged: there is no user
	if !reflect.DeepEqual(a.Over, []string{ghost}) {
		t.Fatalf("SECURE: a handle without a user: the meter is told over=%v, want [%s]", a.Over, ghost)
	}
}

// SECURE: when the user's entitlements cannot be read, no relay
// credential is minted: the connection is refused (internal) before any
// permit or handle, auto and relay-only alike; the usage line fails too.
// Once the lookup works again, relay is minted as before.
func TestRelayRefusedWhenTheLookupFails(t *testing.T) {
	w := setup(t, withAllowance)
	restore := breakEntitlements(t, w)
	for _, transport := range []string{"auto", "relay"} {
		if n, note, p := relayOf(t, w, transport); p != "internal" || n != 0 {
			t.Fatalf("SECURE: %s with the lookup failing: %d TURN urls, relay %q, problem %q", transport, n, note, p)
		}
	}
	if r := w.b.Do(http.MethodGet, "/v1/relay/usage", nil); r.Error() != "internal" {
		t.Fatalf("usage with the lookup failing: %d %s", r.Status, r.Body)
	}
	var handles int
	if err := w.h.Core.DB.SQL().QueryRow(`SELECT count(*) FROM relay_handles`).Scan(&handles); err != nil || handles != 0 {
		t.Fatalf("SECURE: with the lookup failing, %d handles were recorded (%v)", handles, err)
	}
	restore()
	if n, note, p := relayOf(t, w, "auto"); n != 1 || note != "" || p != "" {
		t.Fatalf("with the lookup back: %d TURN urls, relay %q, problem %q", n, note, p)
	}
}

// SECURE (Appendix C.7): a report counted while the over-list cannot be
// computed still counts toward fail-closed. The meter sends it again (a
// duplicate, which carries nothing); were its unmapped bytes dropped with
// the failed answer, an unmapped flood would never close relay.
func TestRelayReportCountedWhenTheOverListFails(t *testing.T) {
	w := setup(t, withAllowance)
	// A minted handle: the over-list reads its user's entitlements.
	if n, _, _ := relayOf(t, w, "auto"); n != 1 {
		t.Fatal("no relay to start with")
	}
	restore := breakEntitlements(t, w)
	flood := meterReport{rep: relay.Report{CoturnBoot: bootA, Seq: 1, Unmapped: relay.UnmappedLimit + 1}}
	if r := send(t, w.h, flood); r.Error() != "internal" {
		t.Fatalf("a report with the over-list failing: %d %s", r.Status, r.Body)
	}
	restore()
	a := answer(t, send(t, w.h, flood))
	if !strings.Contains(a.FailClosed, "unmapped") {
		t.Fatalf("SECURE: an unmapped flood counted while the over-list failed did not close relay: %+v", a)
	}
	if n, note, _ := relayOf(t, w, "auto"); n != 0 || note != "unavailable" {
		t.Fatalf("SECURE: after the flood an auto connection got %d TURN urls, relay %q", n, note)
	}
}
