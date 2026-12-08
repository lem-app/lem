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

// The relay's two pools per user (ADR-0015 §8.4, O-11): connections to the
// user's own machines relay under the own handle and allowance, every
// connection through a share under the shared ones. The CP picks the pool
// from the connection's authorisation. A hostile shared app holds the
// credentials of its guest's connections (they reach its frame), so what
// it can take with them, the quota of their handle and the allowance it is
// metered to, must be the shared pool's only. Each SECURE test fails
// without its control (the pull request that added this file lists them).

import (
	"context"
	"net/http"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/entitlements"
	"github.com/lem-app/lem/internal/cp/relay"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// minted is one connection.create answer read for the relay: the TURN
// handle its credential carries ("" for none), its relay note, or the
// problem that refused it.
type minted struct {
	handle, note, problem string
}

func mintedOf(t *testing.T, r *cptest.Response) minted {
	t.Helper()
	if r.Status != http.StatusCreated {
		return minted{problem: r.Error()}
	}
	cr := cptest.Body[wire.ConnectionCreateResponse](t, r, "connection.create.response")
	m := minted{note: cr.Relay}
	for _, s := range cr.ICEServers {
		if s.Username == "" {
			continue
		}
		if s.Credential != turn.Credential(turnSecret, s.Username) {
			t.Fatalf("credential for %q", s.Username)
		}
		_, h, ok := strings.Cut(s.Username, ":")
		if !ok || (m.handle != "" && m.handle != h) {
			t.Fatalf("usernames %+v", cr.ICEServers)
		}
		m.handle = h
	}
	return m
}

// poolWorld is Alice's machine sharing two apps with Bob, who has a
// machine of his own, under a 50 MB allowance per pool.
type poolWorld struct {
	*sworld
	bm            *cptest.Machine
	s1, s2        wire.ShareView
	own, shared   string // Bob's handles
	aliceOwn      string
	meter         *alive
	bobOwnMachine func(transport string) minted
	bobShared     func(share wire.ShareView, transport string) minted
	overIs        func(a relay.Answer, want ...string)
	usageOfBob    func() relayUse
}

func poolSetup(t *testing.T, opts ...func(*cptest.Setup)) *poolWorld {
	t.Helper()
	opts = append([]func(*cptest.Setup){withAllowance, cptest.WithPlans(plan(map[string]string{"guest_connections": "8"}))}, opts...)
	w := &poolWorld{sworld: appSetup(t, wire.VersionAppSharing, false, opts...)}
	w.s1, w.s2 = w.give(w.bob, app1, use), w.give(w.bob, app2, use)
	w.snap(item(w.s1), item(w.s2))
	w.bm = cptest.EnrollMachine(t, w.bob, w.h.NewEngine("192.0.2.11"))
	w.bm.Snapshot(t, w.bm.Connect(t, w.h), 1, cptest.Terminal(trm), cptest.Terminal(trm2))
	w.own, w.shared = turn.Handle(turnSecret, w.bobID), turn.SharedHandle(turnSecret, w.bobID)
	w.aliceOwn = turn.Handle(turnSecret, w.aliceID)
	w.meter = &alive{t: t, h: w.h}
	terminals := []string{trm, trm2}
	n := 0
	w.bobOwnMachine = func(transport string) minted {
		t.Helper()
		n++ // the CP caps connections per user and resource
		return mintedOf(t, w.bob.Connections(w.bm.ID, terminals[n%2], transport))
	}
	w.bobShared = func(s wire.ShareView, transport string) minted {
		t.Helper()
		return mintedOf(t, w.bob.GuestConnection(s.ID, w.m.ID, s.Resource, transport))
	}
	w.overIs = func(a relay.Answer, want ...string) {
		t.Helper()
		if want == nil {
			want = []string{}
		}
		sort.Strings(want)
		if !reflect.DeepEqual(a.Over, want) {
			t.Fatalf("SECURE: the meter is told over=%v, want %v", a.Over, want)
		}
	}
	w.usageOfBob = func() relayUse { return usage(t, w.bob) }
	return w
}

// SECURE (ADR-0015 §8.4, the attack planted): Bob opens Alice's shared app
// once. Its frame holds the credential of his guest connection, sends it
// out, and an outside client spends it: here, relayed bytes the meter
// reports on its handle, up to and past the allowance (the 16 allocations
// it can hold on the handle are coturn's, on the same key: e2e
// TestRelayPoolsApart). Without the pools that is Bob's one handle and one
// allowance, and every relayed connection to his own machine is then
// refused. With them, the harvested handle is his shared one: his own
// machine still relays, the meter is told to end the shared handle only,
// and only his connections through shares go direct only.
func TestRelayHarvestedSharedCredentialSparesOwn(t *testing.T) {
	w := poolSetup(t)
	harvested := w.bobShared(w.s1, "auto")
	if harvested.handle == "" || harvested.note != "" {
		t.Fatalf("Bob's guest connection: %+v", harvested)
	}
	if harvested.handle == w.own {
		t.Fatalf("SECURE: Bob's guest connection carries his own handle %s: a shared app holds his own relay quota", w.own)
	}
	if harvested.handle != w.shared {
		t.Fatalf("SECURE: Bob's guest connection carries %s, want his shared handle %s", harvested.handle, w.shared)
	}
	// The outside client relays on it until the allowance is spent.
	w.meter.tick(relay.Interval)
	w.overIs(w.meter.tick(relay.Interval, relay.Use{Handle: harvested.handle, Bytes: allowance - 1}))
	w.overIs(w.meter.tick(relay.Interval, relay.Use{Handle: harvested.handle, Bytes: 1}), w.shared)
	// Bob's own machine is unaffected.
	if m := w.bobOwnMachine("auto"); m.handle != w.own || m.note != "" || m.problem != "" {
		t.Fatalf("SECURE: with the shared pool spent, Bob's own auto connection: %+v", m)
	}
	if m := w.bobOwnMachine("relay"); m.handle != w.own || m.problem != "" {
		t.Fatalf("SECURE: with the shared pool spent, Bob's own relay-only connection: %+v", m)
	}
	u := w.usageOfBob()
	if !u.Own || u.Used != 0 || u.Allowance != allowance || u.Shared == nil || u.Shared.Used != allowance ||
		u.Shared.Allowance != allowance {
		t.Fatalf("SECURE: Bob's usage %+v (shared %+v): the harvested bytes are not his shared pool's alone", u, u.Shared)
	}
	// What is shared with him is direct only, through any share.
	if m := w.bobShared(w.s2, "auto"); m.handle != "" || m.note != "exhausted" || m.problem != "" {
		t.Fatalf("SECURE: with the shared pool spent, a guest auto connection: %+v", m)
	}
	if m := w.bobShared(w.s1, "relay"); m.problem != "relay_exhausted" {
		t.Fatalf("SECURE: with the shared pool spent, a guest relay-only connection: %+v", m)
	}
	// Alice, the owner, is charged nothing for her guest's relay.
	if a := usage(t, w.alice); a.Used != 0 || a.Shared == nil || a.Shared.Used != 0 {
		t.Fatalf("SECURE: Alice was charged for Bob's relay: %+v %+v", a, a.Shared)
	}
}

// SECURE: the reverse. Bob's own pool spent (by his own connections) leaves
// what is shared with him relaying, and the meter ends his own handle
// only. Each pool's override is its own: relay_shared changes nothing of
// the own pool, relay nothing of the shared.
func TestRelayOwnSpentSharedRelays(t *testing.T) {
	w := poolSetup(t)
	if m := w.bobOwnMachine("auto"); m.handle != w.own {
		t.Fatalf("Bob's own connection: %+v", m)
	}
	if m := w.bobShared(w.s1, "auto"); m.handle != w.shared {
		t.Fatalf("Bob's guest connection: %+v", m)
	}
	w.meter.tick(relay.Interval)
	w.overIs(w.meter.tick(relay.Interval, relay.Use{Handle: w.own, Bytes: allowance}, relay.Use{Handle: w.shared, Bytes: 10}), w.own)
	if m := w.bobOwnMachine("auto"); m.handle != "" || m.note != "exhausted" {
		t.Fatalf("SECURE: with the own pool spent, Bob's own auto connection: %+v", m)
	}
	if m := w.bobOwnMachine("relay"); m.problem != "relay_exhausted" {
		t.Fatalf("SECURE: with the own pool spent, Bob's own relay-only connection: %+v", m)
	}
	if m := w.bobShared(w.s2, "relay"); m.handle != w.shared || m.problem != "" {
		t.Fatalf("SECURE: with the own pool spent, Bob's guest relay-only connection: %+v", m)
	}
	// Overrides: a shared allowance below what he used ends the shared
	// handle too; an own one above it lets his own machine relay again.
	w.h.MustAdmin("entitle", w.bobID, "relay_shared=5", "--note", "test: shared below")
	w.h.MustAdmin("entitle", w.bobID, "relay=100MB", "--note", "test: own above")
	w.overIs(w.meter.tick(relay.Interval), w.shared)
	if m := w.bobOwnMachine("relay"); m.handle != w.own || m.problem != "" {
		t.Fatalf("own pool over its override: %+v", m)
	}
	if m := w.bobShared(w.s2, "auto"); m.note != "exhausted" {
		t.Fatalf("SECURE: shared pool at its override: %+v", m)
	}
	if u := w.usageOfBob(); u.Allowance != 100_000_000 || u.Shared == nil || u.Shared.Allowance != 5 {
		t.Fatalf("usage after the overrides: %+v %+v", u, u.Shared)
	}
}

// SECURE: the client cannot choose its pool. The pool is the CP's, from the
// connection's authorisation: no request field names it (an unknown member
// is refused), an own connection never carries the shared handle, a guest
// connection never the own one, on the dashboard's path and a tab's alike,
// and a share_id that does not authorise the caller as its grantee (the
// owner of the share, a share of another resource, none) mints nothing.
func TestRelayPoolIsTheCPs(t *testing.T) {
	w := poolSetup(t, withOwnTabs)
	if m := w.bobOwnMachine("auto"); m.handle != w.own {
		t.Fatalf("SECURE: Bob's own connection carries %q, want his own handle", m.handle)
	}
	if m := mintedOf(t, w.alice.Connections(w.m.ID, app1, "auto")); m.handle != w.aliceOwn {
		t.Fatalf("SECURE: Alice's connection to her own app carries %q, want her own handle", m.handle)
	}
	if m := w.bobShared(w.s1, "auto"); m.handle != w.shared {
		t.Fatalf("SECURE: Bob's guest connection carries %q, want his shared handle", m.handle)
	}
	// No field chooses the pool.
	for _, k := range []string{"pool", "relay_pool", "bucket"} {
		r := w.bob.Do(http.MethodPost, "/v1/connections", map[string]string{"user_id": w.bobID, "machine_id": w.bm.ID,
			"resource": trm, "fp_b": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "transport": "auto", k: "shared"})
		if r.Error() != "bad_request" {
			t.Fatalf("SECURE: a connection request naming %s: %d %s", k, r.Status, r.Body)
		}
	}
	// A share_id that does not make the caller its grantee: nothing minted.
	before := handles(t, w)
	for name, r := range map[string]*cptest.Response{
		"the owner under her own share":   w.alice.GuestConnection(w.s1.ID, w.m.ID, app1, "auto"),
		"Bob, a share on his own machine": w.bob.GuestConnection(w.s1.ID, w.bm.ID, trm, "auto"),
		"Bob, no such share":              w.bob.GuestConnection(noShare, w.m.ID, app1, "auto"),
	} {
		if r.Status != http.StatusNotFound {
			t.Errorf("SECURE: %s: %d %s", name, r.Status, r.Body)
		}
	}
	if after := handles(t, w); !reflect.DeepEqual(before, after) {
		t.Fatalf("SECURE: refused requests recorded handles: %v, then %v", before, after)
	}
	if _, ok := before[turn.SharedHandle(turnSecret, w.aliceID)]; ok {
		t.Fatal("SECURE: Alice, who is no one's guest, has a shared handle")
	}
	// A tab's connection: the tab session's share decides, as on the
	// dashboard's path.
	guest := land(t, w.h, mint(t, w.bob, w.bobID, w.m.ID, app1, w.s1.ID, ""))
	if m := mintedOf(t, guest.connectReq("auto")); m.handle != w.shared {
		t.Fatalf("SECURE: Bob's guest tab connection carries %q, want his shared handle", m.handle)
	}
	ownTab := land(t, w.h, mint(t, w.bob, w.bobID, w.bm.ID, trm, "", ""))
	if m := mintedOf(t, ownTab.connectReq("auto")); m.handle != w.own {
		t.Fatalf("SECURE: Bob's own tab connection carries %q, want his own handle", m.handle)
	}
	// Each handle recorded once, under its pool.
	got := handles(t, w)
	want := map[string]string{w.own: "own", w.shared: "shared", w.aliceOwn: "own"}
	for h, pool := range want {
		if got[h] != pool {
			t.Fatalf("SECURE: handle %s recorded as %q, want %q (all: %v)", h, got[h], pool, got)
		}
	}
}

// handles is relay_handles: handle → pool.
func handles(t *testing.T, w *poolWorld) map[string]string {
	t.Helper()
	rows, err := w.h.Core.DB.SQL().Query(`SELECT handle, pool FROM relay_handles`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var h, p string
		if err := rows.Scan(&h, &p); err != nil {
			t.Fatal(err)
		}
		out[h] = p
	}
	return out
}

// Attribution survives a restart: what the ledger knows of pools is the
// store's (relay_handles, relay_usage), so a ledger made anew on the same
// database, as at a control plane start, charges the shared handle's bytes
// to the shared pool, answers the meter with the same handles, and decides
// each pool as the first did. The meter needs no pool: a handle is all it
// reports.
func TestRelayPoolsAcrossRestart(t *testing.T) {
	w := poolSetup(t)
	w.bobOwnMachine("auto")
	w.bobShared(w.s1, "auto")
	w.meter.tick(relay.Interval)
	w.meter.tick(relay.Interval, relay.Use{Handle: w.shared, Bytes: allowance}, relay.Use{Handle: w.own, Bytes: 7})
	ctx := context.Background()
	ents, err := entitlements.New(w.h.Core.DB, w.h.Core.Config)
	if err != nil {
		t.Fatal(err)
	}
	l, err := relay.New(ctx, relay.Options{Metered: true, Entitlements: ents, Secret: turnSecret, DB: w.h.Core.DB,
		Now: w.h.Clock.Now})
	if err != nil {
		t.Fatal(err)
	}
	over, err := l.Over(ctx, w.h.Clock.Now())
	if err != nil || !reflect.DeepEqual(over, []string{w.shared}) {
		t.Fatalf("after a restart the meter is told over=%v %v, want [%s]", over, err, w.shared)
	}
	if s, err := l.Decide(ctx, w.bobID, turn.Shared); err != nil || s != relay.Exhausted {
		t.Fatalf("after a restart, Bob's shared pool: %v %v", s, err)
	}
	if s, err := l.Decide(ctx, w.bobID, turn.Own); err != nil || s != relay.OK {
		t.Fatalf("after a restart, Bob's own pool: %v %v", s, err)
	}
	month := store.Month(w.h.Clock.Now())
	// A report counted after the restart, on the same stream: still per pool.
	got, err := w.h.Core.DB.ApplyRelayReport(ctx, store.RelayReport{Boot: bootA, Seq: w.meter.seq + 1,
		Usage: map[string]int64{w.shared: 3, w.own: 4}}, w.h.Clock.Now().Add(relay.Interval), relay.Rate, relay.Interval)
	if err != nil || got.Duplicate {
		t.Fatalf("a report after the restart: %+v %v", got, err)
	}
	for pool, want := range map[string]int64{"own": 11, "shared": allowance + 3} {
		if n, err := w.h.Core.DB.RelayUsage(ctx, w.bobID, pool, month); err != nil || n != want {
			t.Fatalf("Bob's %s pool after the restart: %d %v, want %d", pool, n, err, want)
		}
	}
}
