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
	p0   auth.Principal // the session that opened it
	msgs *ratelimit.Window
}

// signaling is GET /v1/signaling, registered through HandleCookie, so the
// exact-Origin rule for upgrades already applied; the upgrader checks
// Origin again rather than trusting every Origin (review 2, I5).
func (h *Hub) signaling(originAllowed func(*http.Request) bool) func(http.ResponseWriter, *http.Request, auth.Principal) {
	up := websocket.Upgrader{ReadBufferSize: 4096, WriteBufferSize: 4096, CheckOrigin: originAllowed}
	return func(w http.ResponseWriter, r *http.Request, p auth.Principal) {
		h.mu.Lock()
		n := 0
		for b := range h.browsers {
			if b.p0.Session.SID == p.Session.SID {
				n++
			}
		}
		h.mu.Unlock()
		if n >= SocketsPerSession {
			httpx.Problem(w, "rate_limited")
			return
		}
		ws, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		b := &browserSession{p: newPeer(ws, wire.ChanSignaling, maxSignalingBytes, true), p0: p,
			msgs: ratelimit.New(MessagesPerMinute, time.Minute)}
		if !h.enter(b.p) {
			b.p.close(wire.SignalingReconnect, "control plane restarting")
			b.p.drain()
			return
		}
		defer h.leave(b.p)
		h.mu.Lock()
		h.browsers[b] = true
		h.mu.Unlock()
		defer h.browserGone(b)
		ctx := context.WithoutCancel(r.Context())
		// A sign-out that ran while this socket was being upgraded did not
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

// browserGone forgets a closed socket. Its connections are not extended
// again, so their hosts end them within the lease (ADR-0002 §10, N-28).
func (h *Hub) browserGone(b *browserSession) {
	b.p.close(wire.SignalingReconnect, "signaling closed")
	b.p.drain()
	h.mu.Lock()
	delete(h.browsers, b)
	for cid, c := range h.conns {
		if c.browser == b {
			delete(h.conns, cid)
		}
	}
	h.mu.Unlock()
}

// mine returns the connection cid if this socket opened it.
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
			if a := h.agent(c.machineID); a != nil {
				a.p.send(&wire.ConnectionAnswer{Envelope: env(), CID: m.CID, SDP: m.SDP})
			}
		}
	case *wire.ConnectionICE:
		if c := h.mine(b, m.CID); c != nil && h.take(&c.browserICE, MaxICEPerCID) {
			if a := h.agent(c.machineID); a != nil {
				a.p.send(&wire.ConnectionICE{Envelope: env(), CID: m.CID, Candidate: m.Candidate})
			}
		}
	case *wire.ConnectionClientError:
		if c := h.mine(b, m.CID); c != nil {
			h.audit(ctx, audit.Event{Type: audit.ConnectionClientErr, MachineID: c.machineID, ActorID: c.userID,
				SessionSID: c.sid, Reason: m.Code})
		}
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
	ok := c != nil && c.browser == nil && c.sid == b.p0.Session.SID && c.userID == b.p0.User.ID
	if ok {
		c.browser = b
		c.extended = time.Now() // the host's lease starts with the request
	}
	h.mu.Unlock()
	if !ok {
		b.p.send(&wire.BrowserConnectionError{Envelope: env(), CID: cid, Code: "rejected"})
		return
	}
	a := h.agent(c.machineID)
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
