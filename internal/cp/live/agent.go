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

// SupportedProto is the control-channel versions this control plane speaks.
var SupportedProto = []int{wire.Version}

// negotiate picks the highest version both ends speak (catalogue,
// "Versions and upgrades"); false means none (close 4003).
func negotiate(offered []int) (int, bool) {
	best := 0
	for _, v := range offered {
		if slices.Contains(SupportedProto, v) && v > best {
			best = v
		}
	}
	return best, best > 0
}

// agentSession is one authenticated control connection.
type agentSession struct {
	p          *peer
	machineID  string
	tenantID   string
	keyVersion uint32
	msgs       *ratelimit.Window

	mu       sync.Mutex
	isRouted bool // hello_ack sent: the CP may route to it (agent notes M.1)
	epochV   uint64
}

func (a *agentSession) routable() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.isRouted && !a.p.closed()
}

func (a *agentSession) epoch() uint64 {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.epochV
}

func (a *agentSession) setEpoch(e uint64) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if e > a.epochV {
		a.epochV = e
	}
}

var agentUpgrader = websocket.Upgrader{
	ReadBufferSize: 4096, WriteBufferSize: 4096,
	// Agents send no Origin; a browser always does. Refusing any Origin
	// keeps pages out of the control channel entirely.
	CheckOrigin: func(r *http.Request) bool { return r.Header.Get("Origin") == "" },
}

// agentControl is GET /v1/agent/control: ADR-0002 §7.1, ADR-0004 §9.
func (h *Hub) agentControl(w http.ResponseWriter, r *http.Request) {
	_, netKey := httpx.ClientAddr(r, h.cfg.TrustProxyHeaders)
	if !h.authsNet.Allow(netKey, time.Now()) {
		httpx.Problem(w, "rate_limited")
		return
	}
	ws, err := agentUpgrader.Upgrade(w, r, nil)
	if err != nil {
		return // the upgrader answered
	}
	p := newPeer(ws, wire.ChanControl, maxControlBytes)
	ip, _ := httpx.ClientAddr(r, h.cfg.TrustProxyHeaders)
	a, err := h.authenticate(r.Context(), p, ip)
	if err != nil {
		p.drain() // authenticate closed it with the right code
		return
	}
	defer h.detach(a)
	h.serveAgent(r.Context(), a)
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

// authenticate runs §7.1 steps 2-6 and the hello exchange. On success the
// session is registered (superseding any other of the machine) and
// routable.
func (h *Hub) authenticate(ctx context.Context, p *peer, ip string) (*agentSession, error) {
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
		msg, err = protocol.AgentAuth{CPOrigin: h.cfg.PublicOrigin, MachineID: m.ID, KeyVersion: resp.KeyVersion,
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
	a := &agentSession{p: p, machineID: m.ID, tenantID: m.TenantID, keyVersion: m.KeyVersion, epochV: m.PolicyEpoch,
		msgs: ratelimit.New(messagesPerMinute, time.Minute)}
	h.supersede(ctx, a)
	var anchors []wire.Anchor
	for kid, pub := range h.signer.Anchors() {
		anchors = append(anchors, wire.Anchor{Kid: kid, Pub: protocol.EncodeBase64URL(pub)})
	}
	p.send(&wire.AuthOK{Envelope: env(), ContinuityNext: protocol.EncodeBase64URL(next), PermitAnchors: anchors})

	// 5-6. Until continuity.ack, every other agent message is dropped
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
	v, err = p.read(h.t.Handshake)
	if err != nil {
		return nil, fail(p, err, wire.CloseProtocol)
	}
	hello, ok := v.(*wire.Hello)
	if !ok || hello.MachineID != m.ID {
		return nil, fail(p, &closeErr{wire.CloseProtocol, "expected hello for this machine"}, 0)
	}
	proto, ok := negotiate(hello.Proto)
	if !ok {
		return nil, fail(p, &closeErr{wire.CloseVersion, "no common version"}, 0)
	}
	p.send(&wire.HelloAck{Envelope: env(), Proto: proto, ServerTime: h.now().UnixMilli(), PolicyEpoch: a.epoch()})
	a.mu.Lock()
	a.isRouted = true
	a.mu.Unlock()
	if err := h.db.TouchMachine(ctx, m.ID, h.now()); err != nil {
		slog.Warn("cp: presence", "err", err)
	}
	return a, nil
}

// supersede registers a and, if another session of the machine was live,
// pings it: an answer within the window means two live agents share the
// key (machine.duplicate_session); either way the older one is closed
// with 4009 and the newer kept (§7.2).
func (h *Hub) supersede(ctx context.Context, a *agentSession) {
	h.mu.Lock()
	old := h.agents[a.machineID]
	h.agents[a.machineID] = a
	h.mu.Unlock()
	if old == nil || old.p.closed() {
		return
	}
	go func() {
		if old.p.ping(h.t.DuplicatePing) {
			h.audit(context.WithoutCancel(ctx), audit.Event{Type: audit.MachineDuplicate, MachineID: a.machineID,
				TenantID: a.tenantID, Reason: "both_answered"})
		}
		old.p.close(wire.CloseSuperseded, "superseded by a newer session")
	}()
}

// detach forgets a closed session and the connections routed through it.
func (h *Hub) detach(a *agentSession) {
	a.p.close(wire.CloseReauth, "session ended")
	a.p.drain()
	h.mu.Lock()
	if h.agents[a.machineID] == a {
		delete(h.agents, a.machineID)
	}
	var cs []*conn
	if h.agents[a.machineID] == nil {
		for _, c := range h.conns {
			if c.machineID == a.machineID {
				cs = append(cs, c)
			}
		}
	}
	h.mu.Unlock()
	for _, c := range cs {
		h.forget(c.cid)
		if c.browser != nil {
			if c.established {
				c.browser.p.send(&wire.ConnectionClosed{Envelope: env(), CID: c.cid, Reason: "failed"})
			} else {
				c.browser.p.send(&wire.BrowserConnectionError{Envelope: env(), CID: c.cid, Code: "rejected"})
			}
		}
	}
	if err := h.db.TouchMachine(context.Background(), a.machineID, h.now()); err != nil {
		slog.Warn("cp: presence", "err", err)
	}
}

func (h *Hub) serveAgent(ctx context.Context, a *agentSession) {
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
		if !h.agentMessage(ctx, a, v) {
			a.p.close(wire.CloseProtocol, "unexpected message")
			return
		}
	}
}

// ownConn returns the connection cid if it was assigned to a's machine
// (ADR-0002 §9, N-24); anything else is dropped by the caller.
func (h *Hub) ownConn(a *agentSession, cid string) *conn {
	h.mu.Lock()
	defer h.mu.Unlock()
	c := h.conns[cid]
	if c == nil || c.machineID != a.machineID || c.browser == nil {
		return nil
	}
	return c
}

// agentMessage handles one message; false closes the session (4002).
func (h *Hub) agentMessage(ctx context.Context, a *agentSession, v any) bool {
	switch m := v.(type) {
	case *wire.Heartbeat, *wire.ContinuityAck:
	case *wire.Disconnect:
		a.p.close(m.Code, "agent disconnected")
	case *wire.AgentNotice:
		slog.Warn("cp: agent notice", "machine", a.machineID, "code", m.Code, "value", m.Value)
	case *wire.InventorySnapshot:
		h.intake(ctx, a, m)
	case *wire.OperationResult:
		h.operationResult(ctx, a, m)
	case *wire.ConnectionOffer:
		if c := h.ownConn(a, m.CID); c != nil {
			c.browser.p.send(&wire.ConnectionOffer{Envelope: env(), CID: m.CID, SDP: m.SDP, HP: m.HP})
		}
	case *wire.ConnectionICE:
		if c := h.ownConn(a, m.CID); c != nil && h.countICE(c, true) {
			c.browser.p.send(&wire.ConnectionICE{Envelope: env(), CID: m.CID, Candidate: m.Candidate})
		}
	case *wire.AgentConnectionError:
		if c := h.ownConn(a, m.CID); c != nil {
			h.forget(c.cid)
			// The reason stays in the audit; the browser gets the uniform code.
			h.audit(ctx, audit.Event{Type: audit.PermitRejectedByHost, MachineID: a.machineID, ActorID: c.userID,
				SessionSID: c.sid, Reason: m.Reason})
			c.browser.p.send(&wire.BrowserConnectionError{Envelope: env(), CID: m.CID, Code: "rejected"})
		}
	case *wire.ConnectionEstablished:
		if c := h.ownConn(a, m.CID); c != nil {
			h.mu.Lock()
			c.established = true
			h.mu.Unlock()
			c.browser.p.send(&wire.ConnectionEstablished{Envelope: env(), CID: m.CID})
		}
	case *wire.ConnectionClosed:
		if c := h.ownConn(a, m.CID); c != nil {
			h.forget(c.cid)
			c.browser.p.send(&wire.ConnectionClosed{Envelope: env(), CID: m.CID, Reason: m.Reason})
		}
	default:
		return false // a CP→agent type, or auth/hello again
	}
	return true
}

// countICE counts one candidate in a direction and reports whether it is
// within the cap.
func (h *Hub) countICE(c *conn, fromAgent bool) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	n := &c.browserICE
	if fromAgent {
		n = &c.agentICE
	}
	if *n >= MaxICEPerCID {
		return false
	}
	*n++
	return true
}
