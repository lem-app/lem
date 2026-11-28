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

// Package live is the control plane's live side: the agent control channel
// (ADR-0002 §7, ADR-0004 §9), the browser signaling channel and the HTTP
// calls that feed them (ADR-0002 §9), lease extension and revocation
// (§10). Every message is a wire-contract message (internal/protocol/wire),
// decoded strictly and encoded through wire.Encode.
//
// The hub holds only in-memory routing state: which machine's agent is
// connected, which signaling socket opened which connection (cid), which
// session asked for which operation. A restart loses it, which ends every
// connection within its lease (300 s) and nothing else.
package live

import (
	"context"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/authz"
	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/ratelimit"
	"github.com/lem-app/lem/internal/cp/signing"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Timing is every duration the live side uses. DefaultTiming has the ADRs'
// numbers; tests shorten them.
type Timing struct {
	Challenge     time.Duration // an auth.challenge is valid this long (§7.1: 30 s)
	AckDeadline   time.Duration // continuity.ack must arrive within (§7.1: 10 s)
	Handshake     time.Duration // hello must follow the ack within; also an unopened cid's life
	Idle          time.Duration // a socket silent this long (no message, no ping) is closed
	SessionMax    time.Duration // control sessions end with 4000 after (§7.1: 24 h)
	DuplicatePing time.Duration // the superseded session must answer a ping within (§7.2: 5 s)
	LeaseExtend   time.Duration // lease.extend period (§10: 120 s)
	OpRetention   time.Duration // an operation's routing is kept this long
}

// DefaultTiming is the ADRs' timing.
var DefaultTiming = Timing{
	Challenge:     30 * time.Second,
	AckDeadline:   10 * time.Second,
	Handshake:     protocol.HandshakeDeadline,
	Idle:          90 * time.Second,
	SessionMax:    24 * time.Hour,
	DuplicatePing: 5 * time.Second,
	LeaseExtend:   protocol.LeaseExtendInterval,
	OpRetention:   2 * time.Minute,
}

// Limits (this implementation's numbers; the ADRs name only the ICE cap
// and the reconnect cap).
const (
	MaxICEPerCID          = 100 // ADR-0003 §5, catalogue
	ReconnectsPerResource = 3   // ADR-0002 N-30: 3 reconnects per resource per 5 min ...
	ReconnectWindow       = 5 * time.Minute
	connectsPerResource   = 1 + ReconnectsPerResource // ... so 4 permits per window
	connectsPerUserPerMin = 30
	connectsPerMachine    = 60 // per minute
	opsPerUserPerMin      = 60
	authsPerNetPerMin     = 30 // control-channel authentication attempts
	messagesPerMinute     = 1200
	socketsPerSession     = 8
)

// Router is where the hub registers its routes (server.Core implements it).
type Router interface {
	HandleCookie(pattern string, h func(http.ResponseWriter, *http.Request, auth.Principal))
	HandleAgent(pattern string, h http.HandlerFunc)
	OriginAllowed(r *http.Request) bool
}

// Options are New's inputs.
type Options struct {
	Config *config.Config
	DB     *store.DB
	Authz  authz.Authorizer
	Signer signing.Service
	TURN   *turn.Minter
	Now    func() time.Time // wall clock for the database; nil = time.Now
	Timing *Timing          // nil = DefaultTiming
}

// Hub is the live side.
type Hub struct {
	cfg    *config.Config
	db     *store.DB
	az     authz.Authorizer
	signer signing.Service
	turn   *turn.Minter
	now    func() time.Time
	t      Timing

	connectsUser     *ratelimit.Window
	connectsMachine  *ratelimit.Window
	connectsResource *ratelimit.Window
	opsUser          *ratelimit.Window
	authsNet         *ratelimit.Window

	mu       sync.Mutex
	agents   map[string]*agentSession // machine ID → its live session
	browsers map[*browserSession]bool
	conns    map[string]*conn // cid
	ops      map[string]*op   // machine ID + "/" + request id
}

// conn is one connection's routing record (ADR-0002 §9).
type conn struct {
	cid, jti, machineID, userID, sid string
	permit                           string
	transport                        string
	ice                              []wire.ICEServer
	browser                          *browserSession // nil until connection.open
	created                          time.Time
	established                      bool
	agentICE, browserICE             int
}

// op is one relayed operation's routing record.
type op struct {
	requestID, machineID, key, jti, sid string
	created                             time.Time
}

// New returns a hub.
func New(o Options) *Hub {
	t := DefaultTiming
	if o.Timing != nil {
		t = *o.Timing
	}
	now := o.Now
	if now == nil {
		now = time.Now
	}
	return &Hub{
		cfg: o.Config, db: o.DB, az: o.Authz, signer: o.Signer, turn: o.TURN, now: now, t: t,
		connectsUser:     ratelimit.New(connectsPerUserPerMin, time.Minute),
		connectsMachine:  ratelimit.New(connectsPerMachine, time.Minute),
		connectsResource: ratelimit.New(connectsPerResource, ReconnectWindow),
		opsUser:          ratelimit.New(opsPerUserPerMin, time.Minute),
		authsNet:         ratelimit.New(authsPerNetPerMin, time.Minute),
		agents:           map[string]*agentSession{},
		browsers:         map[*browserSession]bool{},
		conns:            map[string]*conn{},
		ops:              map[string]*op{},
	}
}

// Mount registers the live routes.
func (h *Hub) Mount(r Router) {
	r.HandleAgent("GET /v1/agent/control", h.agentControl)
	r.HandleCookie("GET /v1/signaling", h.signaling(r.OriginAllowed))
	r.HandleCookie("POST /v1/connections", h.createConnection)
	r.HandleCookie("POST /v1/operations", h.createOperation)
	r.HandleCookie("GET /v1/machines", h.listMachines)
	r.HandleCookie("GET /v1/machines/{machine_id}/resources", h.listResources)
}

func ulidNow() string { return token.ULID(time.Now()) }

func env() wire.Envelope { return wire.Envelope{ID: ulidNow()} }

func (h *Hub) audit(ctx context.Context, e audit.Event) {
	if err := h.db.RecordAt(ctx, h.now(), e); err != nil {
		slog.Error("cp: audit", "err", err)
	}
}

// Run extends leases, ends what may no longer run, and forgets stale
// routing, until ctx ends.
func (h *Hub) Run(ctx context.Context) {
	t := time.NewTicker(h.t.LeaseExtend)
	defer t.Stop()
	sweep := time.NewTicker(time.Second)
	defer sweep.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			h.extendLeases(ctx)
		case <-sweep.C:
			h.sweep()
		}
	}
}

// Close ends every socket (on shutdown): agents get 4000 and reconnect.
func (h *Hub) Close() {
	h.mu.Lock()
	var peers []*peer
	for _, a := range h.agents {
		peers = append(peers, a.p)
	}
	for b := range h.browsers {
		peers = append(peers, b.p)
	}
	h.mu.Unlock()
	for _, p := range peers {
		p.close(wire.CloseReauth, "control plane restarting")
	}
}

// sweep forgets connections never opened within the handshake deadline
// and operations past their retention.
func (h *Hub) sweep() {
	now := time.Now()
	h.mu.Lock()
	defer h.mu.Unlock()
	for cid, c := range h.conns {
		if c.browser == nil && now.Sub(c.created) > h.t.Handshake {
			delete(h.conns, cid)
		}
	}
	for k, o := range h.ops {
		if now.Sub(o.created) > h.t.OpRetention {
			delete(h.ops, k)
		}
	}
}

// extendLeases sends lease.extend for every opened connection whose own
// user is still active and owns the machine, whose own session is live,
// and whose opening signaling socket is still connected (ADR-0002 §10).
// Anything else is revoked.
func (h *Hub) extendLeases(ctx context.Context) {
	h.mu.Lock()
	var live []*conn
	for _, c := range h.conns {
		if c.browser != nil {
			live = append(live, c)
		}
	}
	h.mu.Unlock()
	for _, c := range live {
		if c.browser.p.closed() {
			// The opening socket is gone: no extension, so the host ends
			// the connection at its lease end (N-28). Forget it.
			h.forget(c.cid)
			continue
		}
		if !h.stillAllowed(ctx, c) {
			h.revokeConns(ctx, []*conn{c}, "revoked")
			continue
		}
		if a := h.agent(c.machineID); a != nil {
			a.p.send(&wire.LeaseExtend{Envelope: env(), CID: c.cid})
		}
	}
}

func (h *Hub) stillAllowed(ctx context.Context, c *conn) bool {
	now := h.now()
	sess, err := h.db.LiveSessionBySID(ctx, c.sid, now)
	if err != nil || sess.UserID != c.userID {
		return false
	}
	u, err := h.db.UserByID(ctx, c.userID)
	if err != nil || !u.Active() {
		return false
	}
	m, err := h.db.MachineByID(ctx, c.machineID)
	if err != nil || m.Status != "active" {
		return false
	}
	role, err := h.db.Role(ctx, m.TenantID, c.userID)
	return err == nil && role == "owner"
}

func (h *Hub) agent(machineID string) *agentSession {
	h.mu.Lock()
	defer h.mu.Unlock()
	a := h.agents[machineID]
	if a == nil || !a.routable() {
		return nil
	}
	return a
}

func (h *Hub) forget(cid string) *conn {
	h.mu.Lock()
	defer h.mu.Unlock()
	c := h.conns[cid]
	delete(h.conns, cid)
	return c
}

// revokeConns ends connections now: the host is told to revoke their
// permits (policy.revoke{permit_ids}) and each browser sees
// connection.closed. Nothing here blocks on a socket.
func (h *Hub) revokeConns(ctx context.Context, cs []*conn, reason string) {
	byMachine := map[string][]string{}
	for _, c := range cs {
		h.forget(c.cid)
		byMachine[c.machineID] = append(byMachine[c.machineID], c.jti)
		if c.browser != nil {
			c.browser.p.send(&wire.ConnectionClosed{Envelope: env(), CID: c.cid, Reason: reason})
		}
	}
	for m, ids := range byMachine {
		h.revokePermits(ctx, m, ids)
	}
}

// revokePermits sends policy.revoke with the machine's current epoch.
func (h *Hub) revokePermits(ctx context.Context, machineID string, ids []string) {
	a := h.agent(machineID)
	if a == nil {
		return // offline: its leases end on their own; its epoch comes in hello_ack
	}
	for len(ids) > 0 {
		n := min(len(ids), 1000)
		a.p.send(&wire.PolicyRevoke{Envelope: env(), Epoch: a.epoch(), PermitIDs: ids[:n]})
		ids = ids[n:]
	}
}

// SessionRevoked is auth's revocation listener (sign-out, expiry, a
// disabled user): the session's connections and operations are revoked on
// their hosts, and its signaling sockets are closed. It never blocks on a
// socket (review 2, I6).
func (h *Hub) SessionRevoked(ctx context.Context, s store.Session) {
	h.mu.Lock()
	var cs []*conn
	for _, c := range h.conns {
		if c.sid == s.SID {
			cs = append(cs, c)
		}
	}
	opIDs := map[string][]string{}
	for k, o := range h.ops {
		if o.sid == s.SID {
			opIDs[o.machineID] = append(opIDs[o.machineID], o.jti)
			delete(h.ops, k)
		}
	}
	var socks []*browserSession
	for b := range h.browsers {
		if b.p0.Session.SID == s.SID {
			socks = append(socks, b)
		}
	}
	h.mu.Unlock()
	h.revokeConns(ctx, cs, "revoked")
	for m, ids := range opIDs {
		h.revokePermits(ctx, m, ids)
	}
	for _, b := range socks {
		b.p.close(wire.SignalingSessionEnded, "session ended")
	}
}

// MachineChanged applies a change to a machine's record (re-enrollment
// with a new key, a raised epoch, revocation): a session holding a key the
// machine no longer has ends (4000; it will fail to authenticate), a
// revoked machine's ends with 4010, and otherwise the new epoch is pushed.
// Connections to the machine end either way.
func (h *Hub) MachineChanged(ctx context.Context, machineID string) {
	m, err := h.db.MachineByID(ctx, machineID)
	if err != nil {
		return
	}
	h.mu.Lock()
	a := h.agents[machineID]
	var cs []*conn
	for _, c := range h.conns {
		if c.machineID == machineID {
			cs = append(cs, c)
		}
	}
	h.mu.Unlock()
	for _, c := range cs {
		h.forget(c.cid)
		if c.browser != nil {
			c.browser.p.send(&wire.ConnectionClosed{Envelope: env(), CID: c.cid, Reason: "revoked"})
		}
	}
	if a == nil {
		return
	}
	switch {
	case m.Status != "active":
		a.p.close(wire.CloseRevoked, "machine revoked")
	case m.KeyVersion != a.keyVersion:
		a.p.close(wire.CloseReauth, "machine key replaced")
	default:
		a.setEpoch(m.PolicyEpoch)
		a.p.send(&wire.PolicyRevoke{Envelope: env(), Epoch: m.PolicyEpoch, PermitIDs: []string{}})
	}
}

// Online reports whether a machine's agent has a routable session.
func (h *Hub) Online(machineID string) bool { return h.agent(machineID) != nil }
