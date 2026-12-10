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
	"time"

	"github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// restartable reports whether the session negotiated the ICE restart's
// version (ADR-0017): the only sessions sent connection.restart.
func (a *engineSession) restartable() bool { return a.proto >= wire.VersionRestart }

// restart is signaling connection.restart (ADR-0017 §2, §4): the
// dashboard asks for an ICE restart of an established connection, on the
// socket it has now. The connection is taken back on b only for the same
// user, sign-in session and tab session and key (R4), and only after
// every check of the lease's extension passes again, against the engine
// session the restart goes to (R5); the asker gets fresh ICE servers for
// the connection's own pool and transport, charged as a new connection's
// (R7), and the host is sent connection.restart. Everything else is the
// uniform connection.error, the same for an unknown cid; a connection no
// longer allowed is revoked on its host too.
func (h *Hub) restart(ctx context.Context, b *browserSession, cid string) {
	refuse := func() { b.p.send(&wire.BrowserConnectionError{Envelope: env(), CID: cid, Code: "rejected"}) }
	tabID, jkt := b.tabOf()
	now := time.Now()
	h.mu.Lock()
	c := h.conns[cid]
	// R4: the same user, session, tab session and key, as open's
	// predicate. A socket takes a connection only from itself or from a
	// socket that is gone: another live page of the same session keeps
	// its own. Established and within its lease, with no restart in flight
	// and none in the last RestartEvery (R9).
	ok := c != nil && c.browser != nil && c.established &&
		c.sid == b.p0.Session.SID && c.userID == b.p0.User.ID && c.tabID == tabID && c.jkt == jkt &&
		(c.browser == b || c.orphan || c.browser.p.closed()) &&
		now.Sub(c.extended) < h.t.Lease &&
		!(c.restarting && now.Sub(c.restartAt) < RestartInFlight) &&
		now.Sub(c.restartAt) >= RestartEvery
	// A guest's connection taken back from a gone socket holds a place
	// again: only within the limits open checks (orphans hold none).
	ok = ok && (c.browser == b || !h.guestOpenRefused(c))
	if ok {
		c.restarting, c.restartAt = true, now // held while it is decided
	}
	h.mu.Unlock()
	if !ok {
		refuse()
		return
	}
	a := h.engine(c.machineID)
	if a == nil || !a.restartable() {
		h.restartRefused(c)
		refuse()
		return
	}
	// R5: what the lease's extension checks, now, against a.
	if !h.stillAllowed(ctx, c, a) {
		if h.forgetIf(c) {
			h.revokePermits(c.machineID, []string{c.jti})
		}
		refuse()
		return
	}
	ice, ok := h.restartICE(ctx, c)
	if !ok {
		h.restartRefused(c)
		refuse()
		return
	}
	h.mu.Lock()
	if h.conns[cid] != c {
		// Ended meanwhile (a revocation found it): nothing to take back.
		h.mu.Unlock()
		refuse()
		return
	}
	c.browser, c.orphan, c.ice = b, false, ice
	c.offers, c.answers, c.engineICE, c.browserICE = 0, 0, 0, 0
	c.extended = time.Now()
	transport := c.transport
	h.mu.Unlock()
	b.p.send(&wire.ConnectionRestarting{Envelope: env(), CID: cid, ICEServers: ice})
	a.p.send(&wire.LeaseExtend{Envelope: env(), CID: cid})
	a.p.send(&wire.ConnectionRestart{Envelope: env(), CID: cid, ICEServers: hostICE(ice, transport)})
}

// restartRefused ends a restart held while it was decided; restartAt
// stays, so the next is still RestartEvery away.
func (h *Hub) restartRefused(c *conn) {
	h.mu.Lock()
	c.restarting = false
	h.mu.Unlock()
}

// forgetIf forgets c if it is still the record of its cid, and says so.
func (h *Hub) forgetIf(c *conn) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.conns[c.cid] != c {
		return false
	}
	delete(h.conns, c.cid)
	return true
}

// restartICE mints a restart's ICE servers as a new connection's are
// (ADR-0017 §8, R7): the relay allowance of the connection's own pool (the
// guest's shared pool for a connection under a share, the user's own
// otherwise) decides, and the credentials are charged to it. A relay-only
// connection with no relay to give is refused; any other gets STUN alone
// then. false: refused.
func (h *Hub) restartICE(ctx context.Context, c *conn) ([]wire.ICEServer, bool) {
	pool := turn.Own
	if c.shareID != "" {
		pool = turn.Shared
	}
	state, problem, err := h.relayDecision(ctx, c.userID, pool, c.transport)
	if err != nil || problem != "" {
		return nil, false
	}
	ice, _, problem, err := h.mintICE(ctx, c.userID, pool, c.machineID, c.transport, state)
	if err != nil || problem != "" {
		return nil, false
	}
	return ice, true
}

// disconnected relays the host's connection.disconnected to the socket
// that holds the connection, an established one, at most once in
// DisconnectedEvery (R9); an orphan's goes nowhere.
func (h *Hub) disconnected(a *engineSession, cid string) {
	now := time.Now()
	h.mu.Lock()
	c := h.conns[cid]
	ok := c != nil && c.machineID == a.machineID && c.browser != nil && !c.orphan && c.established &&
		!(c.restarting && now.Sub(c.restartAt) < RestartInFlight) && now.Sub(c.disconnected) >= DisconnectedEvery
	var b *browserSession
	if ok {
		c.disconnected, b = now, c.browser
	}
	h.mu.Unlock()
	if ok {
		b.p.send(&wire.ConnectionDisconnected{Envelope: env(), CID: cid})
	}
}
