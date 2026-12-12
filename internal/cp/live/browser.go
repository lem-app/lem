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
	"errors"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/ratelimit"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// browserSession is one dashboard tab's signaling socket.
type browserSession struct {
	p    *peer
	p0   auth.Principal // the session that opened it (a tab's: its parent)
	msgs *ratelimit.Window
	// tab is a tab's socket's tab session and key (ADR-0014 §5.2); nil on
	// the dashboard's.
	tab *tabSocket
	// probe is the restart's probe of this socket under way (restart.go,
	// ADR-0017 §2), nil when none; under the hub's lock.
	probe *holderProbe
	// answered is when this socket last answered a restart's probe: it is
	// not probed again for RestartProbeCooldown (under the hub's lock).
	answered time.Time
	// restarts feeds the socket's restart worker (queueRestart), started
	// once.
	restartOnce sync.Once
	restarts    chan string
}

// tabOf is the tab session and key a socket belongs to, "" for the
// dashboard's.
func (b *browserSession) tabOf() (id, jkt string) {
	if b.tab == nil {
		return "", ""
	}
	return b.tab.id, b.tab.jkt
}

// signaling is GET /v1/signaling, registered through HandleCookie, so the
// exact-Origin rule for upgrades already applied; the upgrader checks
// Origin again rather than trusting every Origin (review 2, I5).
func (h *Hub) signaling(originAllowed func(*http.Request) bool) func(http.ResponseWriter, *http.Request, auth.Principal) {
	up := websocket.Upgrader{ReadBufferSize: 4096, WriteBufferSize: 4096, CheckOrigin: originAllowed}
	return func(w http.ResponseWriter, r *http.Request, p auth.Principal) {
		// The socket is registered before the upgrade answers: the page
		// takes an open socket as one that hears what is routed to its
		// session, and sends its operations then (web/dashboard
		// api/signaling.ts ready()), so the hub routes to it from the
		// moment the 101 can reach the page. What is routed meanwhile
		// queues on the peer.
		b := &browserSession{p: pendingPeer(wire.ChanSignaling, maxSignalingBytes, true), p0: p,
			msgs: ratelimit.New(MessagesPerMinute, time.Minute)}
		switch h.addBrowser(b) {
		case browserTooMany:
			httpx.Problem(w, "rate_limited")
			return
		case browserClosing:
			ws, err := up.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			b.p.attach(ws)
			b.p.close(wire.SignalingReconnect, "control plane restarting")
			b.p.drain()
			return
		}
		ws, err := up.Upgrade(w, r, nil)
		if err != nil {
			h.dropBrowser(b)
			return
		}
		if f := h.afterUpgrade.Load(); f != nil {
			(*f)()
		}
		b.p.attach(ws)
		defer h.leave(b.p)
		defer h.browserGone(b)
		ctx := context.WithoutCancel(r.Context())
		// A sign-out that ran before this socket was registered did not
		// see it: check again now that SessionRevoked would (review
		// control-live 1, N5).
		if _, err := h.db.LiveSessionBySID(ctx, p.Session.SID, h.now()); err != nil {
			b.p.close(wire.SignalingSessionEnded, "session ended")
			return
		}
		for {
			v, err := b.p.read(h.t.Idle)
			if err != nil {
				if errors.Is(err, errOversize) || errors.Is(err, errRefused) {
					b.p.close(wire.SignalingProtocol, "message refused")
				}
				return
			}
			if !b.msgs.Allow("", time.Now()) {
				b.p.close(wire.SignalingProtocol, "message rate")
				return
			}
			if !h.browserMessage(ctx, b, v) {
				b.p.close(wire.SignalingProtocol, "unexpected message")
				return
			}
		}
	}
}

type browserEntry int

const (
	browserAdded browserEntry = iota
	browserTooMany
	browserClosing
)

// addBrowser registers b, a socket about to be upgraded, unless its session
// already has SocketsPerSession or the hub is closing (then b is not
// registered, and the caller upgrades it only to close it).
func (h *Hub) addBrowser(b *browserSession) browserEntry {
	h.mu.Lock()
	defer h.mu.Unlock()
	n := 0
	for x := range h.browsers {
		if x.tab == nil && x.p0.Session.SID == b.p0.Session.SID {
			n++
		}
	}
	if n >= SocketsPerSession {
		return browserTooMany
	}
	if !h.enterLocked(b.p) {
		return browserClosing
	}
	h.browsers[b] = true
	return browserAdded
}

// dropBrowser unregisters b, whose upgrade failed: it has no socket and
// opened no connection.
func (h *Hub) dropBrowser(b *browserSession) {
	h.mu.Lock()
	delete(h.browsers, b)
	h.mu.Unlock()
	h.leave(b.p)
}

// browserGone forgets a closed socket. Its connections are not extended
// again, so their hosts end them within the lease (ADR-0002 §10, N-28).
// Those in their handshake are forgotten, and their permits revoked on
// their engines: one whose answer was sent may still complete without
// signaling, and a connection the hub no longer holds is one no
// revocation (sign-out, a disabled user, a tab session's end) would find,
// nor any guest limit count. Established ones are kept as orphans, which
// only a restart takes back (ADR-0017 §2, R10), and every revocation
// finds.
func (h *Hub) browserGone(b *browserSession) {
	b.p.close(wire.SignalingReconnect, "signaling closed")
	b.p.drain()
	revoke := map[string][]string{} // machine ID → the forgotten handshakes' permit IDs
	h.mu.Lock()
	delete(h.browsers, b)
	for cid, c := range h.conns {
		if c.browser == b {
			if c.established {
				c.orphan = true
			} else {
				delete(h.conns, cid)
				revoke[c.machineID] = append(revoke[c.machineID], c.jti)
			}
		}
	}
	h.mu.Unlock()
	for m, ids := range revoke {
		h.revokePermits(m, ids)
	}
}

// mine returns the connection cid if this socket holds it: it opened it,
// or a restart took it back on it.
func (h *Hub) mine(b *browserSession, cid string) *conn {
	h.mu.Lock()
	defer h.mu.Unlock()
	c := h.conns[cid]
	if c == nil || c.browser != b {
		return nil
	}
	return c
}

// browserMessage handles one message; false closes the socket.
func (h *Hub) browserMessage(ctx context.Context, b *browserSession, v any) bool {
	switch m := v.(type) {
	case *wire.Heartbeat:
	case *wire.ConnectionOpen:
		h.open(b, m.CID)
	case *wire.ConnectionAnswer:
		if c := h.mine(b, m.CID); c != nil && h.take(&c.answers, MaxSDPPerCID) {
			if a := h.engine(c.machineID); a != nil {
				a.p.send(&wire.ConnectionAnswer{Envelope: env(), CID: m.CID, SDP: m.SDP})
			}
		}
	case *wire.ConnectionICE:
		if c := h.mine(b, m.CID); c != nil && h.take(&c.browserICE, MaxICEPerCID) {
			if a := h.engine(c.machineID); a != nil {
				a.p.send(&wire.ConnectionICE{Envelope: env(), CID: m.CID, Candidate: m.Candidate})
			}
		}
	case *wire.ConnectionClientError:
		if c := h.mine(b, m.CID); c != nil {
			h.audit(ctx, audit.Event{Type: audit.ConnectionClientErr, MachineID: c.machineID, ActorID: c.userID,
				SessionSID: c.sid, Reason: m.Code})
		}
	case *wire.BrowserConnectionRestart:
		h.queueRestart(ctx, b, m.CID)
	default:
		return false
	}
	return true
}

// open binds a connection to the socket that opens it, and sends its one
// connection.request (ADR-0002 §9). The cid must have been created by the
// same session, not yet opened, and its machine must be online; anything
// else gets the uniform refusal.
func (h *Hub) open(b *browserSession, cid string) {
	h.mu.Lock()
	c := h.conns[cid]
	// A tab's connection opens only on a socket of its tab session under
	// the key that made it, and the dashboard's only on the dashboard's
	// (ADR-0014 §5.2).
	tabID, jkt := b.tabOf()
	ok := c != nil && c.browser == nil && c.sid == b.p0.Session.SID && c.userID == b.p0.User.ID &&
		c.tabID == tabID && c.jkt == jkt
	limited := ok && (h.guestOpenRefused(c) || !h.guestRoutable(c))
	if limited {
		ok = false
		delete(h.conns, cid)
	}
	if ok {
		c.browser = b
		c.extended = time.Now() // the host's lease starts with the request
	}
	h.mu.Unlock()
	if limited {
		h.revokePermits(c.machineID, []string{c.jti})
	}
	if !ok {
		b.p.send(&wire.BrowserConnectionError{Envelope: env(), CID: cid, Code: "rejected"})
		return
	}
	a := h.engine(c.machineID)
	if a == nil || !a.p.send(&wire.ConnectionRequest{Envelope: env(), CID: cid, Permit: c.permit,
		Transport: c.transport, ICEServers: hostICE(c.ice, c.transport)}) {
		h.forget(cid)
		b.p.send(&wire.BrowserConnectionError{Envelope: env(), CID: cid, Code: "rejected"})
		return
	}
	h.mu.Lock()
	c.permit = "" // sent exactly once
	h.mu.Unlock()
}

// guestRoutable reports whether c, a guest connection (any other is), may
// still be sent to its machine: only to the engine session its permit was
// minted for, still routable and reconciled, at sharing's version and, for
// an app, at sharing apps' (ADR-0013 §3 F1). A session that replaced it,
// at any version, gets no permit minted for another: an engine downgraded
// between the mint and the open would be handed an app guest permit it
// admits without sharing apps' controls, before its first snapshot's
// reconciliation revokes the grant. h.mu is held.
func (h *Hub) guestRoutable(c *conn) bool {
	if c.shareID == "" {
		return true
	}
	a := h.engines[c.machineID]
	return a != nil && a == c.engine && a.routable() && a.sharing() && a.isReconciled() &&
		(!appID(c.resource) || a.appSharing())
}

// hostICE is what the host gets of a connection's ICE servers (ADR-0006
// §3.6): all of them for a relay-only connection, the STUN entries alone
// otherwise. coturn's user-quota counts every allocation, and an auto
// connection that goes direct would hold the host's for its whole life;
// without them the browser's relay still reaches a host behind any NAT
// (TURN permissions are per IP). Only a host whose UDP is blocked needs
// its own relay, and its user chooses relay only.
func hostICE(ice []wire.ICEServer, transport string) []wire.ICEServer {
	if transport == "relay" {
		return ice
	}
	out := []wire.ICEServer{}
	for _, s := range ice {
		if s.Username != "" || s.Credential != "" {
			continue
		}
		var urls []string
		for _, u := range s.URLs {
			if strings.HasPrefix(u, "stun:") || strings.HasPrefix(u, "stuns:") {
				urls = append(urls, u)
			}
		}
		if len(urls) > 0 {
			out = append(out, wire.ICEServer{URLs: urls})
		}
	}
	return out
}
