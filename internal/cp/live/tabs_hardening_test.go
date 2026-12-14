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

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func extraTerminals(w *sworld, n int) []string {
	var ids []string
	for i := 0; i < n; i++ {
		id := fmt.Sprintf("trm_01JDX5Q0Z8K3M4N5P6R7S8%04d", i)
		ids = append(ids, id)
		w.apps = append(w.apps, cptest.Terminal(id))
	}
	w.snap()
	return ids
}

// Another site's page must not spend the visitor's address budget.
func TestTabCrossSiteCannotSpendBudget(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	evil := http.Header{"Sec-Fetch-Site": {"cross-site"}, "Origin": {"https://evil.test"}}
	other := &tabClient{t: t, h: w.h, host: "t" + strings.Repeat("a", 20) + "." + cptest.CrossSiteSuffix, ip: c.ip}
	for i := 0; i < 2*live.TabRequestsPerAddr; i++ {
		to := c
		if i%2 == 1 {
			to = other
		}
		r := to.do(http.MethodPost, "/__lem/tab/session",
			map[string]string{"code": protocol.EncodeBase64URL(token.Random(32))}, evil)
		if r.Error() != "not_found" {
			t.Fatalf("cross-site request %d answered %d %s", i, r.Status, r.Body)
		}
	}
	if st := c.state(); st != wire.TabLive {
		t.Fatalf("the visitor's tab after a cross-site flood: %q", st)
	}
	tabConnect(t, w, c, c.socket())
}

// Refused before anything is recorded, so forged nonces cannot fill the spent set.
func TestTabSpentSetHoldsIssuedNoncesOnly(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	before := w.h.Core.Hub.TabSpent()
	for i := 0; i < 40; i++ {
		n := protocol.EncodeBase64URL(token.Random(56))
		r := c.do(http.MethodPost, "/__lem/tab/token", map[string]string{"nonce": n, "jkt": c.key.jkt,
			"sig": c.key.sign(t, signed("token", c.origin(), n))}, nil)
		if r.Error() != "conflict" {
			t.Fatalf("forged nonce %d", r.Status)
		}
	}
	if got := w.h.Core.Hub.TabSpent(); got != before {
		t.Fatalf("forged nonces recorded: %d → %d", before, got)
	}
	if st := c.state(); st != wire.TabLive {
		t.Fatal(st)
	}
	if got := w.h.Core.Hub.TabSpent(); got != before+1 {
		t.Fatalf("an issued nonce was not recorded: %d → %d", before, got)
	}
}

// Many /64s of one /48 must not multiply the rate.
func TestTabWideNetworkLimit(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	limited := 0
	sent := 0
	for i := 0; i*live.TabRequestsPerAddr <= 2*live.TabRequestsPerWide && limited == 0; i++ {
		x := &tabClient{t: t, h: w.h, host: c.host, ip: fmt.Sprintf("2001:db8:7:%x::1", i)}
		for j := 0; j < live.TabRequestsPerAddr-1; j++ {
			sent++
			if r := x.do(http.MethodPost, "/__lem/tab/nonce", nil, http.Header{"Content-Type": {"application/json"}}); r.Status == http.StatusTooManyRequests {
				limited = sent
				break
			}
		}
	}
	if limited == 0 || limited > live.TabRequestsPerWide+1 {
		t.Fatalf("one /48's /64s were limited after %d requests (want by %d)", limited, live.TabRequestsPerWide+1)
	}
	if st := c.state(); st != wire.TabLive {
		t.Fatalf("another network held up: %q", st)
	}
}

func TestTabSocketsPerSignIn(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	per := live.TabSocketsPerTab
	n := live.TabSocketsPerSignIn/per + 1
	res := append([]string{trm, trm2, trm3}, extraTerminals(w, n)...)
	for i := 0; i < live.TabSocketsPerSignIn/per; i++ {
		c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, res[i], "", ""))
		for j := 0; j < per; j++ {
			c.socket()
		}
		want := (i + 1) * per
		eventually(t, "the tab sockets", func() bool { return w.h.Core.Hub.TabSockets() == want })
	}
	last := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, res[n-1], "", ""))
	if code := last.socket().CloseCode(wait); code != wire.SignalingProtocol {
		t.Fatalf("a socket past the sign-in's %d: close %d", live.TabSocketsPerSignIn, code)
	}
}

func TestTabEndsWithMachineRemoval(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	s := c.socket()
	tabConnect(t, w, c, s)
	if r := w.alice.Do(http.MethodPost, "/v1/machines/"+w.m.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("remove %d %s", r.Status, r.Body)
	}
	if code := s.CloseCode(wait); code != wire.SignalingSessionEnded {
		t.Fatalf("the tab socket after the machine's removal: close %d", code)
	}
	if st, _, err := w.h.Core.DB.TabByKey(context.Background(), c.host, c.key.jkt); err != nil ||
		st.EndedAt == nil || st.EndReason != wire.TabGone {
		t.Fatalf("the row after the machine's removal %+v %v", st.TabSession, err)
	}
	if st := c.state(); st != wire.TabGone {
		t.Fatalf("state %q", st)
	}
}

// Ended at the sweep, in that transaction.
func TestTabEndsWithUserDisabled(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	s := c.socket()
	_, jti := tabConnect(t, w, c, s)
	if _, err := w.h.Core.DB.SQL().Exec(`UPDATE users SET status = 'disabled' WHERE id = ?`, w.aliceID); err != nil {
		t.Fatal(err)
	}
	if _, err := w.h.Core.Auth.SweepSessions(context.Background()); err != nil {
		t.Fatal(err)
	}
	if st, _, err := w.h.Core.DB.TabByKey(context.Background(), c.host, c.key.jkt); err != nil ||
		st.EndedAt == nil || st.EndReason != wire.TabSignedOut {
		t.Fatalf("the row after the user was disabled %+v %v", st.TabSession, err)
	}
	if code := s.CloseCode(wait); code != wire.SignalingSessionEnded {
		t.Fatalf("the tab socket after the user was disabled: close %d", code)
	}
	revokedPermit(t, w.ctl, jti)
}

// A later sign-out rewrites the replaced row to signed_out, so the shell clears
// the frame's data all the same.
func TestTabReplacedThenSignedOut(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	res := append([]string{trm, trm2, trm3}, extraTerminals(w, store.TabsPerSession+1-3)...)
	var tabs []*tabClient
	for i := 0; i < store.TabsPerSession; i++ {
		if i > 0 && i%live.TabCodesPerUser == 0 {
			w.h.Clock.Advance(live.TabCodeTTL + 2*time.Minute) // past remembering the codes
		}
		tabs = append(tabs, land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, res[i], "", "")))
	}
	w.h.Clock.Advance(time.Second)
	if st := tabs[0].state(); st != wire.TabLive { // the oldest made, used last
		t.Fatal(st)
	}
	victim := tabs[1]
	s := victim.socket()
	_, jti := tabConnect(t, w, victim, s)
	land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, res[store.TabsPerSession], "", ""))
	revokedPermit(t, w.ctl, jti)
	if code := s.CloseCode(wait); code != wire.SignalingSessionEnded {
		t.Fatalf("the replaced tab's socket: close %d", code)
	}
	if st := victim.state(); st != wire.TabReplaced {
		t.Fatalf("the replaced tab %q", st)
	}
	if st := tabs[0].state(); st != wire.TabLive {
		t.Fatalf("the most recently used tab was replaced: %q", st)
	}
	if r := w.alice.Do(http.MethodPost, "/auth/logout", nil); r.Status != http.StatusNoContent {
		t.Fatalf("logout %d", r.Status)
	}
	if st := victim.state(); st != wire.TabSignedOut {
		t.Fatalf("a replaced tab after sign-out answers %q, want signed_out", st)
	}
}

func TestTabGoneThenSignedOut(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	if r := w.alice.Do(http.MethodPost, "/v1/machines/"+w.m.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("remove %d", r.Status)
	}
	if st := c.state(); st != wire.TabGone {
		t.Fatal(st)
	}
	if r := w.alice.Do(http.MethodPost, "/auth/logout", nil); r.Status != http.StatusNoContent {
		t.Fatalf("logout %d", r.Status)
	}
	if st := c.state(); st != wire.TabSignedOut {
		t.Fatalf("a gone tab after sign-out answers %q, want signed_out", st)
	}
}

type once struct{ armed atomic.Bool }

func (o *once) fire(f func()) func() {
	return func() {
		if o.armed.CompareAndSwap(true, false) {
			f()
		}
	}
}

// Reports a failure instead of stopping, since it runs inside a hook.
func exchangeIn(t *testing.T, h *cptest.Harness, op *open) {
	c := &tabClient{t: t, h: h, host: op.host, key: op.key, ip: "198.51.100.8"}
	if r := c.do(http.MethodPost, "/__lem/tab/session", exchangeBody(t, op, op.key, op.origin()), nil); r.Status != http.StatusOK {
		t.Errorf("exchange in the hook: %d %s", r.Status, r.Body)
	}
}

// A re-key landing during registration must be seen by the re-checks after it.
func TestTabRechecksAfterRegistration(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	s := w.share(trm3, "terminal.viewer")
	t.Run("socket", func(t *testing.T) {
		c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
		next := mint(t, w.alice, w.aliceID, w.m.ID, trm, "", "")
		var o once
		w.h.Core.Hub.BeforeTabRegister(o.fire(func() { exchangeIn(t, w.h, next) }))
		o.armed.Store(true)
		if code := c.socket().CloseCode(wait); code != wire.SignalingReconnect {
			t.Fatalf("a socket re-keyed during its registration: close %d", code)
		}
	})
	t.Run("owner connection", func(t *testing.T) {
		c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm2, "", ""))
		next := mint(t, w.alice, w.aliceID, w.m.ID, trm2, "", "")
		var o once
		w.h.Core.Hub.OwnerMinted(o.fire(func() { exchangeIn(t, w.h, next) }))
		o.armed.Store(true)
		if r := c.connectReq("auto"); r.Error() != "not_found" {
			t.Fatalf("a connection re-keyed while recorded: %d %s", r.Status, r.Body)
		}
	})
	t.Run("guest connection", func(t *testing.T) {
		c := land(t, w.h, mint(t, w.bob, w.bobID, w.m.ID, trm3, s.ID, ""))
		next := mint(t, w.bob, w.bobID, w.m.ID, trm3, s.ID, "")
		var o once
		w.h.Core.Hub.GuestMinted(o.fire(func() { exchangeIn(t, w.h, next) }))
		o.armed.Store(true)
		if r := c.connectReq("auto"); r.Error() != "not_found" {
			t.Fatalf("a guest connection re-keyed while recorded: %d %s", r.Status, r.Body)
		}
	})
}
