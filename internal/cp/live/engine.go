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
	"log/slog"
	"net/http"
	"slices"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/ratelimit"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// SupportedProto is the control-channel versions this control plane speaks
// with sharing off; SharingProto with it on (ADR-0010 §6.2: sharing is a
// control version, not a hello capability, so with it off no engine ever
// negotiates it and nothing of it is sent).
//
// App discovery's version (wire.VersionDiscovery, ADR-0004 §4.4) is
// offered with sharing's: versions are cumulative, so a session at 3 has
// sharing's members too, and with sharing off no engine may negotiate
// those. With sharing off, app.discover is answered engine_outdated and
// the dashboard shows Connect an app without the list.
//
// Sharing apps' version (wire.VersionAppSharing, ADR-0013 §10.1) is
// offered with sharing's too, whether or not the deployment can share apps
// (config.Config.AppSharing): the version is what an engine can do, the
// deployment's gate decides the routes. Only a session at 4 is ever sent
// an app's share.grant or a guest permit for an app.
//
// The ICE restart's version (wire.VersionRestart, ADR-0017) is offered
// with sharing's too, and only then: versions are cumulative, and
// offering it without sharing would admit sharing's messages with it
// (ADR-0017 §8). With sharing off a restart is refused and the dashboard
// reconnects as before.
var (
	SupportedProto = []int{wire.Version}
	SharingProto   = []int{wire.Version, wire.VersionSharing, wire.VersionDiscovery, wire.VersionAppSharing, wire.VersionRestart}
)

// supportedProto is the versions this hub offers.
func (h *Hub) supportedProto() []int {
	if h.sharing() {
		return SharingProto
	}
	return SupportedProto
}

// negotiate picks the highest version both ends speak (catalogue,
// "Versions and upgrades"); false means none (close 4003).
func negotiate(supported, offered []int) (int, bool) {
	best := 0
	for _, v := range offered {
		if slices.Contains(supported, v) && v > best {
			best = v
		}
	}
	return best, best > 0
}

// engineSession is one authenticated control connection.
type engineSession struct {
	p          *peer
	machineID  string
	tenantID   string
	keyVersion uint32
	msgs       *ratelimit.Window
	// seq orders the hub's sessions by handshake: it is taken as hello_ack
	// is queued, and of two sessions of a machine the higher is the newer
	// (§7.2). Set before attach publishes the session, never changed.
	seq uint64

	// proto is the version the session negotiated (set before attach,
	// never changed): sharing's messages go only to a session at
	// wire.VersionSharing.
	proto int
	// degraded: the engine's hello said its state was lost or is newer
	// than it reads (set before attach, never changed). Its inventory
	// says nothing of what was deleted.
	degraded bool

	mu       sync.Mutex
	isRouted bool // hello_ack sent: the CP may route to it (engine notes M.1)
	epochV   uint64
	// reconciled: the session's first inventory snapshot was reconciled
	// with the CP's shares (ADR-0010 §6.4). Until then no guest connection
	// is routed to the machine.
	reconciled bool
}

// sharing reports whether the session negotiated sharing's version.
func (a *engineSession) sharing() bool { return a.proto >= wire.VersionSharing }

// discovery reports whether the session negotiated app discovery's
// version: operation.result may carry sealed.
func (a *engineSession) discovery() bool { return a.proto >= wire.VersionDiscovery }

// appSharing reports whether the session negotiated sharing apps' version
// (ADR-0013 §10.1): the only sessions sent an app's share.grant (or its
// repin) and whose engines are asked to admit a guest permit for an app.
// Engines at 2 and 3 accept both without the controls sharing an app
// needs (§3 F1).
func (a *engineSession) appSharing() bool { return a.proto >= wire.VersionAppSharing }

func (a *engineSession) setReconciled() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.reconciled = true
}

func (a *engineSession) isReconciled() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.reconciled
}

func (a *engineSession) setRouted() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.isRouted = true
}

func (a *engineSession) routable() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.isRouted && !a.p.closed()
}

func (a *engineSession) epoch() uint64 {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.epochV
}

func (a *engineSession) setEpoch(e uint64) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if e > a.epochV {
		a.epochV = e
	}
}

var engineUpgrader = websocket.Upgrader{
	ReadBufferSize: 4096, WriteBufferSize: 4096,
	// Engines send no Origin; a browser always does. Refusing any Origin
	// keeps pages out of the control channel entirely.
	CheckOrigin: func(r *http.Request) bool { return r.Header.Get("Origin") == "" },
}

// engineControl is GET /v1/engine/control: ADR-0002 §7.1, ADR-0004 §9.
// Handshakes are limited per address (/64), per wider network (/24, /48)
// and in all, so that sockets which never authenticate cannot pile up
// (review control-live 1, S2).
func (h *Hub) engineControl(w http.ResponseWriter, r *http.Request) {
	ip, netKey := httpx.ClientAddr(r, h.cfg.TrustProxyHeaders)
	now := time.Now()
	if !h.authsNet.Allow(netKey, now) || !h.authsWide.Allow(httpx.Network(ip, 24, 48), now) {
		httpx.Problem(w, "rate_limited")
		return
	}
	if h.handshakes.Add(1) > MaxHandshakes {
		h.handshakes.Add(-1)
		httpx.Problem(w, "unavailable")
		return
	}
	ws, err := engineUpgrader.Upgrade(w, r, nil)
	if err != nil {
		h.handshakes.Add(-1)
		return // the upgrader answered
	}
	p := newPeer(ws, wire.ChanControl, maxControlBytes, false)
	if !h.enter(p) {
		h.handshakes.Add(-1)
		p.close(wire.CloseReauth, "control plane restarting")
		p.drain()
		return
	}
	defer h.leave(p)
	a, err := h.authenticate(r.Context(), p, ip)
	h.handshakes.Add(-1)
	if err != nil {
		p.drain() // authenticate closed it with the right code
		return
	}
	defer h.detach(a)
	h.serveEngine(r.Context(), a)
}

type closeErr struct {
	code   int
	reason string
}

func (e *closeErr) Error() string { return e.reason }

// fail closes p with the code an error calls for: oversize or refused
// messages are protocol errors (4002), anything else in the handshake is
// an authentication failure (4001).
func fail(p *peer, err error, authCode int) error {
	var ce *closeErr
	switch {
	case errors.As(err, &ce):
		p.close(ce.code, ce.reason)
	case errors.Is(err, errOversize), errors.Is(err, errRefused):
		p.close(wire.CloseProtocol, "message refused")
	default:
		p.close(authCode, "authentication failed")
	}
	return err
}

// authenticate runs §7.1 steps 2-6 and the hello exchange. Each wait has
// its own absolute deadline that pings do not extend, and the whole
// handshake has one more (AuthTotal). On success the session is attached:
// registered, superseding any older one of the machine, and routable; or,
// if a newer one is attached already, superseded itself (attach). Nothing
// before hello_ack registers it, so a session that never acks cannot
// evict the live one (review control-live 1, S3).
func (h *Hub) authenticate(ctx context.Context, p *peer, ip string) (*engineSession, error) {
	total := time.AfterFunc(h.t.AuthTotal, func() { p.close(wire.CloseAuthFailed, "handshake took too long") })
	defer total.Stop()
	challenge := token.Random32()
	sent := time.Now()
	if !p.send(&wire.AuthChallenge{Envelope: env(), Challenge: protocol.EncodeBase64URL(challenge[:])}) {
		p.close(wire.CloseAuthFailed, "authentication failed")
		return nil, errRefused
	}
	v, err := p.read(h.t.Challenge)
	if err != nil {
		return nil, fail(p, err, wire.CloseAuthFailed)
	}
	resp, ok := v.(*wire.AuthResponse)
	if !ok {
		return nil, fail(p, &closeErr{wire.CloseProtocol, "expected auth.response"}, 0)
	}
	// 1. The challenge is this socket's, single use and still valid: it
	//    is spent by being read once, here.
	if time.Since(sent) > h.t.Challenge {
		h.audit(ctx, audit.Event{Type: audit.MachineAuthFailed, ClientIP: ip, Reason: "stale_challenge"})
		return nil, fail(p, &closeErr{wire.CloseAuthFailed, "authentication failed"}, 0)
	}
	// 2. The machine exists and the signature verifies with its current
	//    key. No status is revealed before this point.
	m, err := h.db.MachineByID(ctx, resp.MachineID)
	var tok []byte
	if err == nil && resp.ContinuityToken != "" {
		tok, err = protocol.DecodeBase64URL(resp.ContinuityToken)
	}
	var sig []byte
	if err == nil {
		sig, err = protocol.DecodeBase64URL(resp.Sig)
	}
	var msg []byte
	if err == nil {
		msg, err = protocol.EngineAuth{CPOrigin: h.cfg.PublicOrigin, MachineID: m.ID, KeyVersion: resp.KeyVersion,
			Challenge: challenge, ContinuityToken: tok}.Encode()
	}
	if err != nil || resp.KeyVersion != m.KeyVersion || !protocol.VerifyEd25519(m.PublicKey, msg, sig) {
		e := audit.Event{Type: audit.MachineAuthFailed, ClientIP: ip, Reason: "signature"}
		if err == nil {
			e.MachineID = m.ID
		}
		h.audit(ctx, e)
		return nil, fail(p, &closeErr{wire.CloseAuthFailed, "authentication failed"}, 0)
	}
	// 3. Status.
	if m.Status != "active" {
		return nil, fail(p, &closeErr{wire.CloseRevoked, "machine revoked"}, 0)
	}
	// 4. Continuity (§7.2): a mismatch is accepted and alerted, never
	//    suspended. The next token is persisted before it is sent.
	next := token.Random(32)
	outcome, err := h.db.RotateContinuity(ctx, m.ID, token.Hash(tok), token.Hash(next))
	if err != nil {
		return nil, fail(p, err, wire.CloseAuthFailed)
	}
	if outcome == store.ContinuityMismatch {
		h.audit(ctx, audit.Event{Type: audit.MachineCloneAlert, MachineID: m.ID, TenantID: m.TenantID,
			ClientIP: ip, Reason: "continuity"})
	}
	a := &engineSession{p: p, machineID: m.ID, tenantID: m.TenantID, keyVersion: m.KeyVersion, epochV: m.PolicyEpoch,
		msgs: ratelimit.New(MessagesPerMinute, time.Minute)}
	var anchors []wire.Anchor
	for kid, pub := range h.signer.Anchors() {
		anchors = append(anchors, wire.Anchor{Kid: kid, Pub: protocol.EncodeBase64URL(pub)})
	}
	p.send(&wire.AuthOK{Envelope: env(), ContinuityNext: protocol.EncodeBase64URL(next), PermitAnchors: anchors})

	// 5-6. Until continuity.ack, every other engine message is dropped
	//      (App. B R2-7); a session that does not ack in time is closed.
	deadline := time.Now().Add(h.t.AckDeadline)
	for {
		left := time.Until(deadline)
		if left <= 0 {
			return nil, fail(p, &closeErr{wire.CloseReauth, "no continuity.ack"}, 0)
		}
		v, err := p.read(left)
		if err != nil {
			var ne interface{ Timeout() bool }
			if errors.As(err, &ne) && ne.Timeout() {
				err = &closeErr{wire.CloseReauth, "no continuity.ack"}
			}
			return nil, fail(p, err, wire.CloseReauth)
		}
		if _, ok := v.(*wire.ContinuityAck); ok {
			break
		}
	}
	if err := h.db.AckContinuity(ctx, m.ID, token.Hash(next)); err != nil {
		return nil, fail(p, err, wire.CloseReauth)
	}

	// hello, then hello_ack; nothing is routed before hello_ack.
	v, err = p.read(h.t.Hello)
	if err != nil {
		return nil, fail(p, err, wire.CloseProtocol)
	}
	hello, ok := v.(*wire.Hello)
	if !ok || hello.MachineID != m.ID {
		return nil, fail(p, &closeErr{wire.CloseProtocol, "expected hello for this machine"}, 0)
	}
	proto, ok := negotiate(h.supportedProto(), hello.Proto)
	if !ok {
		return nil, fail(p, &closeErr{wire.CloseVersion, "no common version"}, 0)
	}
	if p.closed() {
		return nil, errRefused // AuthTotal ran out
	}
	// The resource-origin configuration rides here, on the authenticated
	// channel: the engine needs it for the Origin rule (ADR-0003 §6.2), and
	// enrollment does not carry it (ADR-0002 implementation notes, N1).
	// The session's place in the order is taken here, with its hello_ack,
	// so that the newer of two sessions is the one whose handshake
	// completed later, however long each then takes to reach attach.
	a.seq = h.acks.Add(1)
	p.send(&wire.HelloAck{Envelope: env(), Proto: proto, ServerTime: h.now().UnixMilli(), PolicyEpoch: a.epoch(),
		OriginSuffix: h.cfg.OriginSuffix, OriginPort: h.cfg.OriginPort})
	p.proto.Store(int32(proto)) // from here on, both ends speak proto
	a.proto = proto
	a.degraded = hello.Degraded != ""
	p.keepalive = true // authenticated: its pings keep it open from now on
	if f := h.beforeAttach.Load(); f != nil {
		(*f)()
	}
	// The shares revoked while the machine was away go first, ahead of
	// anything attach routes or extends (ADR-0010 §6.4, S-13): the session
	// is not routable yet, so nothing else can be queued on it before them.
	h.sendPendingGrantRevocations(ctx, a)
	// The engine's version, display text only (the dashboard shows it).
	// Written after attach, so a slow write does not hold the session
	// unroutable after its hello_ack, and only by a session attach
	// registered: a superseded, older engine must not overwrite it.
	if h.attach(ctx, a) {
		if err := h.db.RecordHello(ctx, m.ID, hello.EngineVersion, h.now()); err != nil {
			slog.Warn("cp: presence", "err", err)
		}
	}
	return a, nil
}

// attach makes a the machine's routable session, right after its
// hello_ack: the revocations queued while the machine had none are sent
// first (S5), then its connections' leases are extended at once, since
// the gap may have used most of a lease (S1). Of two sessions of the
// machine, the newer is the one whose hello_ack came later (seq), not
// the one that reaches attach later: if a newer session is already
// attached, a is the superseded one and never becomes routable. The
// superseded session is pinged and closed with 4009 (supersede). It
// reports whether a was registered.
func (h *Hub) attach(ctx context.Context, a *engineSession) bool {
	h.mu.Lock()
	old := h.engines[a.machineID]
	if old != nil && old.seq > a.seq {
		h.mu.Unlock()
		h.supersede(ctx, a) // it takes none of the queued revocations
		return false
	}
	h.engines[a.machineID] = a
	a.setRouted()
	var ids []string
	for _, r := range h.pending[a.machineID] {
		ids = append(ids, r.jti)
	}
	delete(h.pending, a.machineID)
	h.mu.Unlock()
	h.revokePermits(a.machineID, ids)
	h.extendLeases(ctx, a.machineID)
	h.supersede(ctx, old)
	return true
}

// supersede pings the older of a machine's two sessions and closes it with
// 4009. An answer within the window means two live engines share the key
// (machine.duplicate_session); a dead half-open socket answers nothing and
// raises nothing (§7.2). It is called from a handler, which holds a
// serving count itself.
func (h *Hub) supersede(ctx context.Context, older *engineSession) {
	if older == nil || older.p.closed() {
		return
	}
	h.serving.Add(1)
	go func() {
		defer h.serving.Done()
		if older.p.ping(h.t.DuplicatePing) {
			h.audit(context.WithoutCancel(ctx), audit.Event{Type: audit.MachineDuplicate, MachineID: older.machineID,
				TenantID: older.tenantID, Reason: "both_answered"})
		}
		older.p.close(wire.CloseSuperseded, "superseded by a newer session")
	}()
}

// detach forgets a closed session. The machine's connections stay: the
// host keeps them across control sessions, and the next session extends
// them (S1). Only those still in their handshake end, since the handshake
// needs the signaling path that just closed: their browsers get
// connection.error and their permits are revoked when the machine is back.
func (h *Hub) detach(a *engineSession) {
	a.p.close(wire.CloseReauth, "session ended")
	a.p.drain()
	h.mu.Lock()
	if h.engines[a.machineID] == a {
		delete(h.engines, a.machineID)
		delete(h.presence, a.machineID)
	}
	var cut []*conn
	if h.engines[a.machineID] == nil {
		for cid, c := range h.conns {
			if c.machineID == a.machineID && c.browser != nil && !c.established {
				delete(h.conns, cid)
				cut = append(cut, c)
			}
		}
	}
	h.mu.Unlock()
	var ids []string
	for _, c := range cut {
		ids = append(ids, c.jti)
		c.browser.p.send(&wire.BrowserConnectionError{Envelope: env(), CID: c.cid, Code: "rejected"})
	}
	h.revokePermits(a.machineID, ids)
	if err := h.db.TouchMachine(context.Background(), a.machineID, h.now()); err != nil {
		slog.Warn("cp: presence", "err", err)
	}
}

func (h *Hub) serveEngine(ctx context.Context, a *engineSession) {
	end := time.AfterFunc(h.t.SessionMax, func() { a.p.close(wire.CloseReauth, "session limit") })
	defer end.Stop()
	for {
		v, err := a.p.read(h.t.Idle)
		if err != nil {
			if errors.Is(err, errOversize) || errors.Is(err, errRefused) {
				a.p.close(wire.CloseProtocol, "message refused")
			}
			return
		}
		if !a.msgs.Allow("", time.Now()) {
			a.p.close(wire.CloseProtocol, "message rate")
			return
		}
		if !h.engineMessage(ctx, a, v) {
			a.p.close(wire.CloseProtocol, "unexpected message")
			return
		}
	}
}

// ownConn returns the connection cid if it was assigned to a's machine
// (ADR-0002 §9, N-24), and the socket that holds it, read under the lock
// a restart re-homes it under (ADR-0017); anything else is dropped by the
// caller. An orphan's socket is gone: what is sent to it goes nowhere.
func (h *Hub) ownConn(a *engineSession, cid string) (*conn, *browserSession) {
	h.mu.Lock()
	defer h.mu.Unlock()
	c := h.conns[cid]
	if c == nil || c.machineID != a.machineID || c.browser == nil {
		return nil, nil
	}
	return c, c.browser
}

// engineMessage handles one message; false closes the session (4002).
func (h *Hub) engineMessage(ctx context.Context, a *engineSession, v any) bool {
	switch m := v.(type) {
	case *wire.Heartbeat, *wire.ContinuityAck:
	case *wire.Disconnect:
		a.p.close(m.Code, "engine disconnected")
	case *wire.EngineNotice:
		slog.Warn("cp: engine notice", "machine", a.machineID, "code", m.Code, "value", m.Value)
	case *wire.InventorySnapshot:
		h.intake(ctx, a, m)
	case *wire.OperationResult:
		h.operationResult(ctx, a, m)
	case *wire.ConnectionOffer:
		if c, b := h.ownConn(a, m.CID); c != nil && h.take(&c.offers, MaxSDPPerCID) {
			b.p.send(&wire.ConnectionOffer{Envelope: env(), CID: m.CID, SDP: m.SDP, HP: m.HP})
		}
	case *wire.ConnectionICE:
		if c, b := h.ownConn(a, m.CID); c != nil && h.take(&c.engineICE, MaxICEPerCID) {
			b.p.send(&wire.ConnectionICE{Envelope: env(), CID: m.CID, Candidate: m.Candidate})
		}
	case *wire.EngineConnectionError:
		if c, b := h.ownConn(a, m.CID); c != nil {
			h.forget(c.cid)
			// The reason stays in the audit; the browser gets the uniform code.
			h.audit(ctx, audit.Event{Type: audit.PermitRejectedByHost, MachineID: a.machineID, ActorID: c.userID,
				SessionSID: c.sid, Reason: m.Reason})
			b.p.send(&wire.BrowserConnectionError{Envelope: env(), CID: m.CID, Code: "rejected"})
		}
	case *wire.ConnectionEstablished:
		if c, b := h.ownConn(a, m.CID); c != nil {
			h.mu.Lock()
			restarted := c.established && c.restarting
			c.established = true
			// A restart's round trip is done (ADR-0017): replaces no longer
			// ends it.
			c.restarting, c.replaceUntil = false, time.Time{}
			h.mu.Unlock()
			if restarted {
				logRestart(m.CID, "established", "")
			}
			b.p.send(&wire.ConnectionEstablished{Envelope: env(), CID: m.CID})
		}
	case *wire.ConnectionClosed:
		if c, b := h.ownConn(a, m.CID); c != nil {
			h.forget(c.cid)
			b.p.send(&wire.ConnectionClosed{Envelope: env(), CID: m.CID, Reason: m.Reason})
		}
	case *wire.ConnectionDisconnected:
		h.disconnected(a, m.CID)
	default:
		return false // a CP→engine type, or auth/hello again
	}
	return true
}
