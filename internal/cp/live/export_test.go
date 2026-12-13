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

package live

import (
	"context"
	"fmt"
	"sync/atomic"
	"time"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/authz"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// LiveSockets is how many sockets a handler is still serving.
func (h *Hub) LiveSockets() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.live)
}

// TabSockets is how many authenticated tab sockets the hub holds.
func (h *Hub) TabSockets() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	n := 0
	for b := range h.browsers {
		if b.tab != nil {
			n++
		}
	}
	return n
}

// OwnerMinted is GuestMinted for an owner's connection.
func (h *Hub) OwnerMinted(f func()) { h.ownerMinted.Store(&f) }

// BeforeTabRegister runs f in each tab socket's handler after its tab.auth
// was checked and before the socket is registered.
func (h *Hub) BeforeTabRegister(f func()) { h.beforeTabRegister.Store(&f) }

// LeaseChecked runs f in extendLeases between each connection's lease
// check and its extension's send.
func (h *Hub) LeaseChecked(f func()) { h.leaseChecked.Store(&f) }

// TabSpent is how many nonces the spent set holds.
func (h *Hub) TabSpent() int {
	h.tabs.mu.Lock()
	defer h.tabs.mu.Unlock()
	return len(h.tabs.spent)
}

// TabHandshakes is how many tab sockets wait for their tab.auth.
func (h *Hub) TabHandshakes() int64 {
	h.tabs.mu.Lock()
	defer h.tabs.mu.Unlock()
	return int64(h.tabs.pending)
}

// FillTabAddrs puts n addresses nobody uses in the per-address window, as
// n requests from n /64s would.
func (h *Hub) FillTabAddrs(n int) {
	now := h.now()
	for i := 0; i < n; i++ {
		h.tabs.addr.AllowBounded(fmt.Sprintf("fill-%d", i), now, TabRateKeys)
	}
}

// FillTabNetworks is FillTabAddrs for the per-network window.
func (h *Hub) FillTabNetworks(n int) {
	now := h.now()
	for i := 0; i < n; i++ {
		h.tabs.wide.AllowBounded(fmt.Sprintf("fill-%d", i), now, TabRateKeys)
	}
}

// TabAddrKeys is how many addresses the per-address window holds.
func (h *Hub) TabAddrKeys() int { return len(h.tabs.addr.Keys(h.now())) }

// SpendTabNonces issues n route nonces for host and presents each as from
// network; it returns how many were taken.
func (h *Hub) SpendTabNonces(host, network string, n int) int {
	now, took := h.now(), 0
	for i := 0; i < n; i++ {
		if h.tabs.spendNonce(host, h.tabs.nonce(nonceRoute, host, now), network, now) {
			took++
		}
	}
	return took
}

// HoldTabPending counts n tab sockets waiting for tab.auth from nowhere
// in particular, until the returned func runs.
func (h *Hub) HoldTabPending(n int) func() {
	h.tabs.mu.Lock()
	h.tabs.pending += n
	h.tabs.mu.Unlock()
	return func() {
		h.tabs.mu.Lock()
		h.tabs.pending -= n
		h.tabs.mu.Unlock()
	}
}

// PruneTabs forgets what the own-tab state no longer needs, as the hub's
// sweep does.
func (h *Hub) PruneTabs() { h.tabs.prune(h.now()) }

// TabFrameQueries counts TabFrameHost's database lookups from now on.
func (h *Hub) TabFrameQueries() *atomic.Int64 {
	var n atomic.Int64
	f := func() { n.Add(1) }
	h.frameQueried.Store(&f)
	return &n
}

// FailOpSends makes every later operation.request fail to queue, as when
// the engine's socket is closing.
func (h *Hub) FailOpSends() {
	f := func(a *engineSession) { a.p.close(wire.CloseReauth, "test: closing") }
	h.beforeOpSend.Store(&f)
}

// OpRoutes is how many operation routes the hub holds.
func (h *Hub) OpRoutes() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.ops)
}

// Conns is how many connections the hub holds (created, opened or not).
func (h *Hub) Conns() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.conns)
}

// HoldsConn reports whether the hub still holds connection cid.
func (h *Hub) HoldsConn(cid string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.conns[cid] != nil
}

// Orphan reports whether the hub holds connection cid as an orphan: its
// socket gone, kept for a restart.
func (h *Hub) Orphan(cid string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	c := h.conns[cid]
	return c != nil && c.orphan
}

// Restarting reports whether connection cid has a restart in flight:
// accepted, its connection.established not yet come.
func (h *Hub) Restarting(cid string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	c := h.conns[cid]
	return c != nil && c.restarting
}

// RestartedAgo moves connection cid's last restart back by d, as if it
// were accepted that long before (RestartEvery, RestartInFlight).
func (h *Hub) RestartedAgo(cid string, d time.Duration) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if c := h.conns[cid]; c != nil {
		c.restartAt = c.restartAt.Add(-d)
	}
}

// ReplaceWindowPassed ends connection cid's replaces window, as if
// RestartInFlight + RestartEvery had passed since its restart was
// accepted.
func (h *Hub) ReplaceWindowPassed(cid string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if c := h.conns[cid]; c != nil && !c.replaceUntil.IsZero() {
		c.replaceUntil = time.Now()
	}
}

// RestartProbed runs f in restart after each probe of a holder is
// decided, with whether that restart ran it.
func (h *Hub) RestartProbed(f func(start bool)) { h.restartProbed.Store(&f) }

// RestartChecked runs f in restart after its checks and the servers'
// minting, before the take-back.
func (h *Hub) RestartChecked(f func()) { h.restartChecked.Store(&f) }

// Extended is when connection cid was last extended (or made); zero if
// the hub does not hold it.
func (h *Hub) Extended(cid string) time.Time {
	h.mu.Lock()
	defer h.mu.Unlock()
	if c := h.conns[cid]; c != nil {
		return c.extended
	}
	return time.Time{}
}

// AsOrphanOnly makes connection cid an orphan and nothing else: its
// socket still open, as a probe leaves a silent holder until its close
// runs.
func (h *Hub) AsOrphanOnly(cid string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if c := h.conns[cid]; c != nil {
		c.orphan = true
	}
}

// AsSocketClosedOnly moves connection cid to a socket that is closed and
// not yet gone from the hub, and makes it no orphan: browserGone between
// its close and its lock.
func (h *Hub) AsSocketClosedOnly(cid string) {
	p := pendingPeer(wire.ChanSignaling, maxSignalingBytes, true)
	p.close(wire.SignalingReconnect, "closed")
	h.mu.Lock()
	defer h.mu.Unlock()
	if c := h.conns[cid]; c != nil {
		c.browser = &browserSession{p: p, p0: c.browser.p0}
	}
}

// AsProbedOnly records a probe of the socket holding cid as under way,
// with nothing else of a restart.
func (h *Hub) AsProbedOnly(cid string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if c := h.conns[cid]; c != nil {
		c.browser.probe = &holderProbe{done: make(chan struct{})}
	}
}

// BrowserSockets is how many signaling sockets the hub holds (a socket
// leaves them in browserGone).
func (h *Hub) BrowserSockets() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.browsers)
}

// Forget forgets connection cid, as every revocation and lapse does.
func (h *Hub) Forget(cid string) { h.forget(cid) }

// Sweep runs the hub's sweep now.
func (h *Hub) Sweep() { h.sweep() }

// RestartBudgets is how many connections the restart budget holds.
func (h *Hub) RestartBudgets() int {
	n := 0
	h.restartsConn.Retain(func(string) bool { n++; return true })
	return n
}

// ClearRestart ends connection cid's restart and its pacing, as if
// RestartInFlight had passed since a restart that never completed.
func (h *Hub) ClearRestart(cid string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if c := h.conns[cid]; c != nil {
		c.restarting, c.restartAt = false, time.Time{}
	}
}

// Probing reports whether a restart's probe of the socket holding cid is
// under way.
func (h *Hub) Probing(cid string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	c := h.conns[cid]
	return c != nil && c.browser != nil && c.browser.probe != nil
}

// AsMadeUnderKey records connection cid as made under another key jkt of
// its tab session: the moment before a re-key's teardown ends it, which no
// request can otherwise hold still.
func (h *Hub) AsMadeUnderKey(cid, jkt string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if c := h.conns[cid]; c != nil {
		c.jkt = jkt
	}
}

// Routable reports whether machineID has a session revocations are sent to.
func (h *Hub) Routable(machineID string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	a := h.engines[machineID]
	return a != nil && a.routable()
}

// BeforeReplace runs f before each request's replaces is decided.
func (h *Hub) BeforeReplace(f func(cid string)) { h.beforeReplace.Store(&f) }

// BeforeAttach runs f in each engine handshake between its hello_ack and
// its attach, where a slow database write or a descheduled handler would
// hold it.
func (h *Hub) BeforeAttach(f func()) { h.beforeAttach.Store(&f) }

// SlowUpgrades holds each signaling socket for d between its upgrade and
// its handler serving it, as a busy control plane might.
func (h *Hub) SlowUpgrades(d time.Duration) {
	f := func() { time.Sleep(d) }
	h.afterUpgrade.Store(&f)
}

// BeforeConfirm runs f in each confirm after the share was read and
// checked and before the confirm is marked in flight, where another
// confirm could run to its end.
func (h *Hub) BeforeConfirm(f func(shareID string)) { h.beforeConfirm.Store(&f) }

// BeforeEnd runs f in each owner's end of a share (POST .../revoke) after
// the share was read and before the store ends it, where a confirm could
// activate it.
func (h *Hub) BeforeEnd(f func(shareID string)) { h.beforeEnd.Store(&f) }

// BeforeActivate runs f in each confirm after the engine granted and
// before the share is activated, where another confirm's activation could
// land; the activation runs with the context f returns.
func (h *Hub) BeforeActivate(f func(ctx context.Context, shareID string) context.Context) {
	h.beforeActivate.Store(&f)
}

// SessionAsSeen calls f with what each email acceptance's lookup of the
// inviting session (auth.SessionPrincipal) answered, so that a test can
// tell that check's refusal from the signer's or authz's later one. Set it
// before the acceptance.
func (h *Hub) SessionAsSeen(f func(error)) {
	next := h.sessionAs
	h.sessionAs = func(ctx context.Context, sid, user string) (auth.Principal, error) {
		p, err := next(ctx, sid, user)
		f(err)
		return p, err
	}
}

// GuestMinted runs f in each guest connection's creation after its permit
// is minted and before the connection is recorded, where a revocation of
// the share could land.
func (h *Hub) GuestMinted(f func()) { h.guestMinted.Store(&f) }

// SendGrantSkippingChecks sends s's share.grant to its machine's engine
// session as a confirm does (the owner p's operation permit), with none of
// grantShare's checks of the session: what is left to keep an app's grant
// from a session below 4 is sendGrant's encoding.
func (h *Hub) SendGrantSkippingChecks(ctx context.Context, p auth.Principal, s store.Share) error {
	a := h.engine(s.MachineID)
	if a == nil {
		return errOffline
	}
	t, err := h.az.Authorize(ctx, p, authz.MachineOperate, authz.Machine(s.MachineID))
	if err != nil {
		return err
	}
	grantee, err := h.db.UserByID(ctx, s.GranteeUserID)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	_, err = h.sendGrant(ctx, a, p, t, s, grantDocument(s, grantee, h.now().Add(time.Hour), false), nil)
	return err
}

// GuestStillAllowed is guestStillAllowed for a guest connection of user
// under shareID to resource, by a session last authenticated at lastAuth:
// what a lease extension asks.
func (h *Hub) GuestStillAllowed(ctx context.Context, shareID, user, owner, machineID, resource string, lastAuth time.Time) bool {
	c := &conn{shareID: shareID, userID: user, ownerID: owner, machineID: machineID, resource: resource}
	return h.guestStillAllowed(ctx, c, store.Session{LastAuthAt: lastAuth}, h.now(), h.engine(machineID))
}

// EncodeGrantAt is the share.grant the control plane builds for a share of
// kind on resource in role (repin or not), encoded for a session at proto
// as sendGrant encodes it.
func EncodeGrantAt(proto int, kind, resource string, role protocol.Role, repin bool) ([]byte, error) {
	s := store.Share{ID: "shr_01JDX5Q0Z8K3M4N5P6R7S8T9Z1", ResourceKind: kind, ResourceID: resource, Role: role}
	return encodeGrant(proto, grantDocument(s, store.User{ID: "u_bob"}, time.Unix(1_900_000_000, 0), repin))
}
