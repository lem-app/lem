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
	"encoding/json"
	"fmt"
	"net/http"
	"testing"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The PR #247 verification's findings (N1 to N6), S2-6 and S3-1's
// remainder: bounds that one party cannot hold for everyone.

// scope is a problem body's scope member ("" when absent).
func scope(t *testing.T, r *cptest.Response) string {
	t.Helper()
	var p struct {
		Code  string `json:"code"`
		Scope string `json:"scope"`
	}
	if err := json.Unmarshal(r.Body, &p); err != nil {
		t.Fatalf("problem body %s: %v", r.Body, err)
	}
	return p.Scope
}

func postNonce(x *tabClient) *cptest.Response {
	return x.do(http.MethodPost, "/__lem/tab/nonce", nil, http.Header{"Content-Type": {"application/json"}})
}

// N1, OT-25 (§5.2): the per-address table filled with addresses refuses no
// new address: the network's limit alone decides for it, and still does.
func TestTabFullAddressTableRefusesNoOne(t *testing.T) {
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	w.h.Core.Hub.FillTabAddrs(live.TabRateKeys)
	x := &tabClient{t: t, h: w.h, host: c.host, key: c.key, ip: "203.0.113.9"}
	if st := x.state(); st != wire.TabLive {
		t.Fatalf("SECURE: OT-25: a new address with the address table full: %q", st)
	}
	for i := 0; i <= live.TabRequestsPerWide; i++ {
		r := postNonce(x)
		if r.Status == http.StatusTooManyRequests {
			if s := scope(t, r); s != wire.ScopeNetwork || i < live.TabRequestsPerAddr {
				t.Fatalf("SECURE: OT-25: refused after %d with scope %q", i, s)
			}
			return
		}
	}
	t.Fatalf("SECURE: OT-25: with the address table full, the network's limit did not hold")
}

// N1, OT-25 (§5.2): the network is charged first, so addresses its limit
// refuses take no room in the address table; and a 429 by the network's
// limit says so (N5), one by the address's does not.
func TestTabNetworkChargedFirst(t *testing.T) {
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	ip := func(i int) string { return fmt.Sprintf("2001:db8:7:%x::1", i) }
	i, sent := 0, 0
	for ; ; i++ {
		x := &tabClient{t: t, h: w.h, host: c.host, ip: ip(i)}
		r := postNonce(x)
		sent++
		if r.Status == http.StatusTooManyRequests {
			if s := scope(t, r); s != wire.ScopeNetwork {
				t.Fatalf("SECURE: OT-25: the network's refusal has scope %q", s)
			}
			break
		}
		if sent > live.TabRequestsPerWide {
			t.Fatalf("SECURE: OT-25: one /48 not limited after %d /64s", sent)
		}
	}
	keys := w.h.Core.Hub.TabAddrKeys()
	for j := 1; j <= 50; j++ {
		x := &tabClient{t: t, h: w.h, host: c.host, ip: ip(i + j)}
		if r := postNonce(x); r.Status != http.StatusTooManyRequests {
			t.Fatalf("SECURE: OT-25: a /64 of a limited /48 answered %d", r.Status)
		}
	}
	if got := w.h.Core.Hub.TabAddrKeys(); got != keys {
		t.Fatalf("SECURE: OT-25: refused /64s took room in the address table: %d → %d", keys, got)
	}
	// The address's own limit: no scope, and it leaves its network's budget
	// to the others.
	y := &tabClient{t: t, h: w.h, host: c.host, ip: "203.0.113.30"}
	limited := -1
	for k := 0; k <= live.TabRequestsPerAddr; k++ {
		if r := postNonce(y); r.Status == http.StatusTooManyRequests {
			if s := scope(t, r); s != "" || r.Header.Get("Retry-After") != "60" {
				t.Fatalf("the address's refusal: scope %q, Retry-After %q", s, r.Header.Get("Retry-After"))
			}
			limited = k
			break
		}
	}
	if limited != live.TabRequestsPerAddr {
		t.Fatalf("SECURE: OT-25: the address's limit held at %d (want %d)", limited, live.TabRequestsPerAddr)
	}
	z := &tabClient{t: t, h: w.h, host: c.host, ip: "203.0.113.31"}
	if r := postNonce(z); r.Status != http.StatusOK {
		t.Fatalf("SECURE: OT-25: another address of the network after one was limited: %d", r.Status)
	}
}

// N7, OT-25 (§5.2): one address at its full rate is refused alone: what it
// sends past its own limit charges nothing, so the rest of its network is
// still served.
func TestTabOneAddressCannotSpendItsNetwork(t *testing.T) {
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	x := &tabClient{t: t, h: w.h, host: c.host, ip: "203.0.113.70"}
	for i := 0; i < live.TabRequestsPerWide; i++ {
		r := postNonce(x)
		if want := i < live.TabRequestsPerAddr; (r.Status == http.StatusOK) != want {
			t.Fatalf("request %d: %d", i, r.Status)
		}
		if r.Status != http.StatusOK && scope(t, r) != "" {
			t.Fatalf("SECURE: OT-25: an address's own excess refused as its network's (request %d)", i)
		}
	}
	y := &tabClient{t: t, h: w.h, host: c.host, key: c.key, ip: "203.0.113.71"}
	if st := y.state(); st != wire.TabLive {
		t.Fatalf("SECURE: OT-25: one address sent %d and its network's other address got %q", live.TabRequestsPerWide, st)
	}
}

// N1, OT-25 (§5.2): the network table filled with networks refuses no new
// network either: those it does not hold share the overflow allowance.
func TestTabFullNetworkTableRefusesNoOne(t *testing.T) {
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	w.h.Core.Hub.FillTabNetworks(live.TabRateKeys)
	x := &tabClient{t: t, h: w.h, host: c.host, key: c.key, ip: "203.0.113.9"}
	if st := x.state(); st != wire.TabLive {
		t.Fatalf("SECURE: OT-25: a new network with the network table full: %q", st)
	}
}

// N2, OT-25 (§5.2): sockets waiting for tab.auth are bounded per address,
// per wider network (429, scope network) and in all (503), so that a few
// addresses cannot hold the whole.
func TestTabPendingSocketsPerNetwork(t *testing.T) {
	w := tabWorld(t)
	host := tabHostFor(t, w.aliceID, w.m.ID, trm)
	var socks []*cptest.Socket
	defer func() {
		for _, s := range socks {
			s.Close()
		}
	}()
	dial := func(ip string) (*cptest.Socket, *http.Response) {
		hdr := http.Header{"Origin": {"https://" + host}, "Sec-Fetch-Site": {"same-origin"}, "X-Real-IP": {ip}}
		s, resp, err := w.h.DialHost(host, "/__lem/tab/signaling", hdr)
		if err != nil {
			return nil, resp
		}
		socks = append(socks, s)
		return s, nil
	}
	refused := func(ip string, status int, wantScope string, what string) {
		t.Helper()
		s, resp := dial(ip)
		if s != nil || resp == nil || resp.StatusCode != status {
			t.Fatalf("SECURE: OT-25: %s: upgraded or %v", what, resp)
		}
		if status == http.StatusTooManyRequests {
			var p struct {
				Scope string `json:"scope"`
			}
			_ = json.NewDecoder(resp.Body).Decode(&p)
			if p.Scope != wantScope {
				t.Fatalf("%s: scope %q", what, p.Scope)
			}
		}
	}
	// Per address.
	for i := 0; i < live.TabHandshakesPerAddr; i++ {
		if s, resp := dial("203.0.113.40"); s == nil {
			t.Fatalf("socket %d: %v", i, resp)
		}
	}
	refused("203.0.113.40", http.StatusTooManyRequests, "", "a socket past the address's")
	// Per wider network: /64s of one /48.
	n := 0
	for a := 0; n < live.TabHandshakesPerWide; a++ {
		for i := 0; i < live.TabHandshakesPerAddr && n < live.TabHandshakesPerWide; i++ {
			if s, resp := dial(fmt.Sprintf("2001:db8:9:%x::1", a)); s == nil {
				t.Fatalf("socket %d: %v", n, resp)
			}
			n++
		}
	}
	refused("2001:db8:9:ff::1", http.StatusTooManyRequests, wire.ScopeNetwork, "a socket past the network's")
	if s, resp := dial("2001:db8:a::1"); s == nil {
		t.Fatalf("another network held up: %v", resp)
	}
	want := int64(live.TabHandshakesPerAddr + live.TabHandshakesPerWide + 1)
	eventually(t, "the sockets waiting", func() bool { return w.h.Core.Hub.TabHandshakes() == want })
	// In all.
	release := w.h.Core.Hub.HoldTabPending(live.TabHandshakes - int(want))
	refused("2001:db8:b::1", http.StatusServiceUnavailable, "", "a socket past the whole")
	release()
	if s, resp := dial("2001:db8:b::1"); s == nil {
		t.Fatalf("after release: %v", resp)
	}
	for _, s := range socks {
		s.Close()
	}
	socks = nil
	eventually(t, "the count back to 0", func() bool { return w.h.Core.Hub.TabHandshakes() == 0 })
}

// N3, OT-25 (§5.2): resending a code, with no fetch headers (a non-browser
// client), counts against the rate and is audited spent once.
func TestTabExchangeResendBounded(t *testing.T) {
	w := tabWorld(t)
	op := mint(t, w.alice, w.aliceID, w.m.ID, trm, "", "")
	c := land(t, w.h, op)
	body := exchangeBody(t, op, op.key, op.origin())
	x := &tabClient{t: t, h: w.h, host: c.host, ip: "203.0.113.50"}
	limited := -1
	for i := 0; i <= live.TabRequestsPerAddr+5; i++ {
		r := x.do(http.MethodPost, "/__lem/tab/session", body, http.Header{"Sec-Fetch-Site": nil, "Origin": nil})
		if r.Status == http.StatusTooManyRequests {
			limited = i
			break
		}
		if r.Error() != "not_found" {
			t.Fatalf("resend %d: %d %s", i, r.Status, r.Body)
		}
	}
	if limited != live.TabRequestsPerAddr {
		t.Fatalf("SECURE: OT-25: a resent code without fetch headers limited at %d (want %d)", limited, live.TabRequestsPerAddr)
	}
	spent := 0
	for _, r := range refusals(t, w) {
		if r == "spent" {
			spent++
		}
	}
	if spent != 1 {
		t.Fatalf("SECURE: OT-25: a code resent %d times audited spent %d times", limited, spent)
	}
}

// N4, OT-25 (§5.2): one network's share of the spent set full refuses that
// network's nonces only.
func TestTabSpentSharePerNetwork(t *testing.T) {
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	network := httpx.Network(c.ip, 24, 48)
	if took := w.h.Core.Hub.SpendTabNonces(c.host, network, live.TabSpentPerNetwork+10); took != live.TabSpentPerNetwork {
		t.Fatalf("SECURE: OT-25: one network holds %d of the spent set (want %d)", took, live.TabSpentPerNetwork)
	}
	if r := c.tokenReq(); r.Error() != "conflict" {
		t.Fatalf("SECURE: OT-25: a nonce past the network's share: %d", r.Status)
	}
	x := &tabClient{t: t, h: w.h, host: c.host, key: c.key, ip: "203.0.113.60"}
	if st := x.state(); st != wire.TabLive {
		t.Fatalf("SECURE: OT-25: another network after one filled its share: %q", st)
	}
}

// N6 (§5.2): reads are limited per read token, so two windows of one tab
// session each read at the shell's rate.
func TestTabReadsPerToken(t *testing.T) {
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	c2 := &tabClient{t: t, h: w.h, host: c.host, key: c.key, ip: c.ip}
	if st := c2.state(); st != wire.TabLive || c2.token == c.token {
		t.Fatalf("second window: %q", st)
	}
	for i := 0; i < live.TabReadsPerToken; i++ {
		if r := c.do(http.MethodGet, "/__lem/tab/presence", nil, nil); r.Status != http.StatusOK {
			t.Fatalf("read %d: %d", i, r.Status)
		}
	}
	if r := c.do(http.MethodGet, "/__lem/tab/me", nil, nil); r.Error() != "rate_limited" {
		t.Fatalf("SECURE: a read past the token's rate: %d", r.Status)
	}
	if r := c2.do(http.MethodGet, "/__lem/tab/presence", nil, nil); r.Status != http.StatusOK {
		t.Fatalf("the second window's read after the first's %d: %d", live.TabReadsPerToken, r.Status)
	}
}

// N8 (§5.2): a tab session reads TabReadsPerSession a minute in all,
// however many tokens it mints.
func TestTabReadsPerSession(t *testing.T) {
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	for tok := 0; tok < live.TabReadsPerSession/live.TabReadsPerToken; tok++ {
		if tok > 0 {
			if st := c.state(); st != wire.TabLive {
				t.Fatalf("token %d: %q", tok, st)
			}
		}
		for i := 0; i < live.TabReadsPerToken; i++ {
			if r := c.do(http.MethodGet, "/__lem/tab/presence", nil, nil); r.Status != http.StatusOK {
				t.Fatalf("token %d read %d: %d", tok, i, r.Status)
			}
		}
	}
	if st := c.state(); st != wire.TabLive {
		t.Fatalf("a new token: %q", st)
	}
	r := c.do(http.MethodGet, "/__lem/tab/me", nil, nil)
	if r.Error() != "rate_limited" {
		t.Fatalf("SECURE: a read past the tab session's %d with a new token: %d", live.TabReadsPerSession, r.Status)
	}
	if r.Header.Get("Retry-After") == "" {
		t.Fatal("no Retry-After on the read limit")
	}
}

// S2-6, OT-06 (§5.2): the socket's upgrade alone may come without
// Sec-Fetch-Site; the exact Origin and tab.auth's signature still gate
// it, and any other value is refused.
func TestTabSocketWithoutFetchMetadata(t *testing.T) {
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	dial := func(hdr http.Header) (*cptest.Socket, int) {
		s, resp, err := w.h.DialHost(c.host, "/__lem/tab/signaling", hdr)
		if err != nil {
			code := 0
			if resp != nil {
				code = resp.StatusCode
			}
			return nil, code
		}
		return s, 0
	}
	// Absent, with the exact Origin and a good tab.auth: a working socket.
	s, code := dial(http.Header{"Origin": {c.origin()}, "X-Real-IP": {c.ip}})
	if s == nil {
		t.Fatalf("an upgrade without Sec-Fetch-Site: %d", code)
	}
	ch := cptest.Expect[wire.TabChallenge](t, s, wait)
	s.Send(&wire.TabAuth{Envelope: cptest.Env(), JKT: c.key.jkt, Sig: c.key.sign(t, signed("socket", c.origin(), ch.Nonce))})
	eventually(t, "the socket registered", func() bool { return w.h.Core.Hub.TabSockets() == 1 })
	tabConnect(t, w, c, s)
	// Present and not same-origin: refused before the upgrade.
	for _, v := range []string{"same-site", "cross-site", "none", ""} {
		if s, code := dial(http.Header{"Origin": {c.origin()}, "Sec-Fetch-Site": {v}, "X-Real-IP": {c.ip}}); s != nil || code != http.StatusForbidden {
			t.Fatalf("SECURE: OT-06: an upgrade with Sec-Fetch-Site %q: %d", v, code)
		}
	}
	// Absent, with another Origin or none: refused before the upgrade.
	for _, o := range [][]string{{"https://evil.test"}, {"https://a" + c.host[1:]}, nil} {
		hdr := http.Header{"X-Real-IP": {c.ip}}
		if o != nil {
			hdr["Origin"] = o
		}
		if s, code := dial(hdr); s != nil || code != http.StatusForbidden {
			t.Fatalf("SECURE: OT-06: an upgrade without Sec-Fetch-Site from Origin %v: %d", o, code)
		}
	}
	// Absent, the exact Origin, and a tab.auth by another key: closed 4002.
	s, _ = dial(http.Header{"Origin": {c.origin()}, "X-Real-IP": {c.ip}})
	if s == nil {
		t.Fatal("upgrade")
	}
	ch = cptest.Expect[wire.TabChallenge](t, s, wait)
	other := newTabKey(t)
	s.Send(&wire.TabAuth{Envelope: cptest.Env(), JKT: c.key.jkt, Sig: other.sign(t, signed("socket", c.origin(), ch.Nonce))})
	if code := s.CloseCode(wait); code != wire.SignalingProtocol {
		t.Fatalf("SECURE: OT-06: a bad tab.auth without Sec-Fetch-Site: close %d", code)
	}
	// A plain GET without it is still refused, and so is an upgrade of any
	// other path (N11).
	if r := c.do(http.MethodGet, "/__lem/tab/me", nil, http.Header{"Sec-Fetch-Site": nil}); r.Error() != "forbidden_origin" {
		t.Fatalf("SECURE: OT-06: me without Sec-Fetch-Site: %d", r.Status)
	}
	if r := c.do(http.MethodGet, "/__lem/tab/me", nil, http.Header{"Sec-Fetch-Site": nil, "Origin": {c.origin()},
		"Upgrade": {"websocket"}, "Connection": {"Upgrade"}}); r.Error() != "forbidden_origin" {
		t.Fatalf("SECURE: OT-06: me as an upgrade without Sec-Fetch-Site: %d %s", r.Status, r.Body)
	}
}

// S3-1 (§4.2 step 4): navigations to a t host query the database once per
// cache period at most, a host with no tab session included, and the cache
// never hides an open's frame.
func TestTabFrameHostCached(t *testing.T) {
	w := tabWorld(t)
	host := tabHostFor(t, w.aliceID, w.m.ID, trm)
	ctx := context.Background()
	q := w.h.Core.Hub.TabFrameQueries()
	for i := 0; i < 20; i++ {
		if f := w.h.Core.Hub.TabFrameHost(ctx, host); f != "" {
			t.Fatalf("a host with no tab frames %q", f)
		}
	}
	if n := q.Load(); n != 1 {
		t.Fatalf("SECURE: 20 navigations to one host made %d queries", n)
	}
	land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	want := w.h.Core.Hub.TabOrigin("r" + host[1:])
	if f := w.h.Core.Hub.TabFrameHost(ctx, host); f != want {
		t.Fatalf("after an open: %q (want %q)", f, want)
	}
	// Past the code's memory, the row: one query again, then cached.
	w.h.Clock.Advance(live.TabCodeTTL + 2*live.TabNonceTTL)
	w.h.Core.Hub.PruneTabs()
	before := q.Load()
	for i := 0; i < 5; i++ {
		if f := w.h.Core.Hub.TabFrameHost(ctx, host); f != want {
			t.Fatalf("from the row: %q", f)
		}
	}
	if n := q.Load() - before; n != 1 {
		t.Fatalf("5 navigations to an open host made %d queries", n)
	}
}
