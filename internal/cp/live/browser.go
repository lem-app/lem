// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/ratelimit"
	"github.com/lem-app/lem/internal/cp/roster"
	"github.com/lem-app/lem/internal/protocol/wire"
)

type browserSession struct {
	p    *peer
	p0   auth.Principal
	msgs *ratelimit.Window
	tab  *tabSocket
	// Under the hub's lock.
	probe *holderProbe
	// Under the hub's lock.
	answered    time.Time
	restartOnce sync.Once
	restarts    chan string
}

func (b *browserSession) tabOf() (id, jkt string) {
	if b.tab == nil {
		return "", ""
	}
	return b.tab.id, b.tab.jkt
}

// The upgrader checks Origin again rather than trusting every Origin.
func (h *Hub) signaling(originAllowed func(*http.Request) bool) func(http.ResponseWriter, *http.Request, auth.Principal) {
	up := websocket.Upgrader{ReadBufferSize: 4096, WriteBufferSize: 4096, CheckOrigin: originAllowed}
	return func(w http.ResponseWriter, r *http.Request, p auth.Principal) {
		// Registered before the upgrade answers: the page sends its operations as soon as the socket
		// opens, so the hub must route to it from the moment the 101 can reach the page.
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
		// A sign-out that ran before this socket was registered did not see it: check again.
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

func (h *Hub) dropBrowser(b *browserSession) {
	h.mu.Lock()
	delete(h.browsers, b)
	h.mu.Unlock()
	h.leave(b.p)
}

// Handshaking connections are forgotten and their permits revoked: a sent answer may still
// complete without signaling, where no revocation would find it. Established ones stay as
// orphans, which every revocation finds.
func (h *Hub) browserGone(b *browserSession) {
	b.p.close(wire.SignalingReconnect, "signaling closed")
	b.p.drain()
	revoke := map[string][]string{}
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

func (h *Hub) mine(b *browserSession, cid string) *conn {
	h.mu.Lock()
	defer h.mu.Unlock()
	c := h.conns[cid]
	if c == nil || c.holder() != b {
		return nil
	}
	return c
}

func (h *Hub) browserMessage(ctx context.Context, b *browserSession, v any) bool {
	switch m := v.(type) {
	case *wire.Heartbeat:
	case *wire.ConnectionOpen:
		h.open(ctx, b, m.CID)
	case *wire.BrowserConnectionAnswer:
		if c := h.mine(b, m.CID); c != nil && h.take(&c.answers, MaxSDPPerCID) {
			if a := h.engine(c.machineID); a != nil {
				// The browser's proof goes to the machine as it came: the machine checks it, and
				// nothing here could make one.
				a.p.send(&wire.ConnectionAnswer{Envelope: env(), CID: m.CID, SDP: m.SDP, DK: m.DK, DP: m.DP, RS: &m.RS, RH: m.RH, RC: m.RC, DG: m.DG})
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
	case *wire.BrowserRosterDeliver:
		h.deliverRoster(ctx, b, m.MachineID)
	default:
		return false
	}
	return true
}

func (h *Hub) open(ctx context.Context, b *browserSession, cid string) {
	h.mu.Lock()
	c := h.conns[cid]
	// A tab's connection opens only on a socket of its tab session under the key that made it.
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
		c.extended = time.Now()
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
	req := &wire.ConnectionRequest{Envelope: env(), CID: cid, Permit: c.permit,
		Transport: c.transport, ICEServers: hostICE(c.ice, c.transport)}
	// The account's roster goes with the request, so the machine has a removal before it judges a
	// removed browser's proof. A read that fails sends none: the machine keeps what it holds.
	if a != nil && c.shareID == "" && int(a.p.proto.Load()) >= wire.VersionRoster {
		if entries, _, err := roster.Entries(ctx, h.db, c.userID); err == nil && len(entries) > 0 {
			req.RC = entries
		} else if err != nil {
			slog.Warn("cp: roster for a connection request", "machine", c.machineID, "err", err)
		}
	}
	if a == nil || !a.p.send(req) {
		h.forget(cid)
		b.p.send(&wire.BrowserConnectionError{Envelope: env(), CID: cid, Code: "rejected"})
		return
	}
	h.mu.Lock()
	c.permit = ""
	h.mu.Unlock()
}

// A session that replaced the one the permit was minted for gets nothing: a downgraded engine
// would admit an app guest permit without sharing apps' controls.
func (h *Hub) guestRoutable(c *conn) bool {
	if c.shareID == "" {
		return true
	}
	a := h.engines[c.machineID]
	return a != nil && a == c.engine && a.routable() && a.sharing() && a.isReconciled() &&
		(!appID(c.resource) || a.appSharing())
}

// STUN only, unless relay-only: coturn's user-quota counts every allocation and a direct
// connection would hold the host's for its life; the browser's relay reaches a host behind any NAT.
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
