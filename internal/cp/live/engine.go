// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"slices"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/ratelimit"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// One list whatever the deployment has switched on: a deployment without sharing sends none of
// sharing's messages and mounts none of its routes. 8 and 9 are retired: an engine that offers
// only those is refused, and one that offers 7 too connects at 7 and is asked only to update.
var SupportedProto = []int{wire.Version, wire.VersionSharing, wire.VersionDiscovery, wire.VersionAppSharing, wire.VersionRestart,
	wire.VersionUpdate, wire.VersionAgentView, wire.VersionSealed, wire.VersionLock,
	wire.VersionNames, wire.VersionLockNames, wire.VersionTerminals, wire.VersionSessionsList, wire.VersionLockCopy, wire.VersionMachines}

func negotiate(supported, offered []int) (int, bool) {
	best := 0
	for _, v := range offered {
		if slices.Contains(supported, v) && v > best {
			best = v
		}
	}
	return best, best > 0
}

type engineSession struct {
	p          *peer
	machineID  string
	ownerID    string
	tenantID   string
	keyVersion uint32
	msgs       *ratelimit.Window
	rounds     rounds
	// Taken as hello_ack is queued; set before attach publishes the session, never changed.
	seq uint64

	// Set before attach, never changed.
	proto int
	// Set before attach, never changed. A degraded engine's inventory says nothing of what was deleted.
	degraded bool
	// Set before attach, never changed. A newer engine wrote the machine's state, so this one admits nobody.
	outdated bool
	// Set before attach, never changed.
	engineVersion string
	online        sync.Once
	place         lockPlace

	mu       sync.Mutex
	isRouted bool
	epochV   uint64
	// No guest connection is routed to the machine until its first snapshot is reconciled with the shares.
	reconciled bool
	// From the last snapshot: said by a machine that is online, and kept nowhere else.
	terminalsLack []string
}

func (a *engineSession) sharing() bool { return a.proto >= wire.VersionSharing }

// Below it the engine reads no sealed operation: it is sent machine.update alone, in the clear.
func (a *engineSession) sealed() bool { return a.proto >= wire.VersionSealed }

// What a browser shows for Lock, for an engine that reads it; the machine alone can open it.
func (a *engineSession) lock(shown string) string {
	if a.proto < wire.VersionLock {
		return ""
	}
	return shown
}

// Engines at 2 and 3 accept an app's grant and guest permit without the controls sharing an app needs.
func (a *engineSession) appSharing() bool { return a.proto >= wire.VersionAppSharing }

func (a *engineSession) agentView() bool { return a.proto >= wire.VersionAgentView }

func (a *engineSession) setTerminalsLack(lack []string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.terminalsLack = lack
}

func (a *engineSession) lackOfTerminals() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.terminalsLack
}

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

func (a *engineSession) routed() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.isRouted
}

func (a *engineSession) routable() bool { return a.routed() && !a.p.closed() }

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
	// Engines send no Origin; a browser always does, so refusing any keeps pages out of the control channel.
	CheckOrigin: func(r *http.Request) bool { return r.Header.Get("Origin") == "" },
}

// Handshakes are limited so that sockets which never authenticate cannot pile up.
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
		return
	}
	// Left to itself the kernel lets megabytes gather for an engine on a slow link, and says that there
	// is room again only once a third of them are gone, which can take longer than writeTimeout.
	if c, ok := ws.NetConn().(*net.TCPConn); !ok {
		slog.Error("cp: an engine's send buffer is left to the kernel: its connection is not TCP", "type", fmt.Sprintf("%T", ws.NetConn()))
	} else if err := c.SetWriteBuffer(engineWriteBuffer); err != nil {
		slog.Error("cp: an engine's send buffer", "err", err)
	}
	p := pendingPeer(wire.ChanControl, maxControlBytes, false)
	p.forwards.current = h.inRound
	p.attach(ws)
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
		p.drain()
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

// Each wait has its own absolute deadline that pings do not extend. Nothing before hello_ack
// registers the session, so one that never acks cannot evict the live one.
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
	// The challenge is single use: it is spent by being read once, here.
	if time.Since(sent) > h.t.Challenge {
		h.audit(ctx, audit.Event{Type: audit.MachineAuthFailed, ClientIP: ip, Reason: "stale_challenge"})
		return nil, fail(p, &closeErr{wire.CloseAuthFailed, "authentication failed"}, 0)
	}
	// No status is revealed before the signature verifies.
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
	if m.Status != "active" {
		return nil, fail(p, &closeErr{wire.CloseRevoked, "machine revoked"}, 0)
	}
	// A continuity mismatch suspends nothing but what the machine asks of the others (HeldAsCopy). The
	// next token is persisted before it is sent.
	next := token.Random(32)
	if err := h.db.RotateContinuity(ctx, m.ID, token.Hash(tok), token.Hash(next), h.now(), audit.Event{Type: audit.MachineCloneAlert,
		MachineID: m.ID, TenantID: m.TenantID, ClientIP: ip, Reason: "continuity"}); err != nil {
		return nil, fail(p, err, wire.CloseAuthFailed)
	}
	a := &engineSession{p: p, machineID: m.ID, ownerID: m.OwnerUserID, tenantID: m.TenantID, keyVersion: m.KeyVersion, epochV: m.PolicyEpoch,
		msgs: ratelimit.New(MessagesPerMinute, time.Minute)}
	var anchors []wire.Anchor
	for kid, pub := range h.signer.Anchors() {
		anchors = append(anchors, wire.Anchor{Kid: kid, Pub: protocol.EncodeBase64URL(pub)})
	}
	p.send(&wire.AuthOK{Envelope: env(), ContinuityNext: protocol.EncodeBase64URL(next), PermitAnchors: anchors})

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

	v, err = p.read(h.t.Hello)
	if err != nil {
		return nil, fail(p, err, wire.CloseProtocol)
	}
	hello, ok := v.(*wire.Hello)
	if !ok || hello.MachineID != m.ID {
		return nil, fail(p, &closeErr{wire.CloseProtocol, "expected hello for this machine"}, 0)
	}
	proto, ok := negotiate(SupportedProto, hello.Proto)
	if !ok {
		return nil, fail(p, &closeErr{wire.CloseVersion, "no common version"}, 0)
	}
	// The resource-origin configuration rides the authenticated channel: enrollment does not carry it.
	// seq is taken with hello_ack, so the newer session is the one whose handshake completed later.
	a.seq = h.acks.Add(1)
	if err := p.acknowledge(&wire.HelloAck{Envelope: env(), Proto: proto, ServerTime: h.now().UnixMilli(), PolicyEpoch: a.epoch(),
		OriginSuffix: h.cfg.OriginSuffix, OriginPort: h.cfg.OriginPort}); err != nil {
		return nil, fail(p, err, wire.CloseReauth)
	}
	a.proto = proto
	a.degraded = hello.Degraded != ""
	a.outdated = hello.Degraded == "newer_schema"
	p.keepalive = true
	a.engineVersion = hello.EngineVersion
	h.mu.Lock()
	h.signedIn[a] = true
	h.mu.Unlock()
	if !h.awaitsPlace(a) {
		h.goOnline(ctx, a)
	}
	return a, nil
}

// goOnline makes the session routable, once.
func (h *Hub) goOnline(ctx context.Context, a *engineSession) {
	a.online.Do(func() {
		if f := h.beforeAttach.Load(); f != nil {
			(*f)()
		}
		// A removal that ran before the session was in signedIn did not see it: check again.
		m, err := h.db.MachineByID(ctx, a.machineID)
		if err != nil {
			_ = fail(a.p, err, wire.CloseReauth)
			return
		}
		if m.Status != "active" {
			a.p.close(wire.CloseRevoked, "machine revoked")
			return
		}
		// Revocations go first: the session is not routable yet, so nothing can be asked of the machine ahead of them.
		h.sendPendingGrantRevocations(ctx, a)
		h.sendPendingMachineGrantRevocations(ctx, a)
		if a.agentView() {
			a.p.send(&wire.AgentView{Envelope: env(), On: h.ents.AgentView(ctx, a.ownerID)})
		}
		// Written after attach, so a slow write does not hold the session unroutable, and only by a
		// registered session: a superseded, older engine must not overwrite it.
		if h.attach(ctx, a) {
			if err := h.db.RecordHello(ctx, a.machineID, a.engineVersion, h.now()); err != nil {
				slog.Warn("cp: presence", "err", err)
			}
		}
	})
}

// The newer session is the one whose hello_ack came later (seq), not the one reaching attach later.
// Leases are extended at once: the gap may have used most of a lease.
func (h *Hub) attach(ctx context.Context, a *engineSession) bool {
	h.mu.Lock()
	old := h.engines[a.machineID]
	if old != nil && old.seq > a.seq {
		h.mu.Unlock()
		h.supersede(ctx, a)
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

// An answer within the window means two live engines share the key; a half-open socket answers
// nothing. The caller, a handler, holds a serving count itself.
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

// Connections stay: the host keeps them across control sessions. Only those still in their
// handshake end, since it needs the signaling path that just closed.
func (h *Hub) detach(a *engineSession) {
	a.p.close(wire.CloseReauth, "session ended")
	// Waits for a goOnline that has begun, and lets none begin.
	a.online.Do(func() {})
	a.p.drain()
	h.mu.Lock()
	delete(h.placed, a)
	delete(h.signedIn, a)
	if h.engines[a.machineID] == a {
		delete(h.engines, a.machineID)
		delete(h.presence, a.machineID)
	}
	var cut []*conn
	if h.engines[a.machineID] == nil {
		for cid, c := range h.conns {
			if (c.machineID == a.machineID || c.holder.askedBy(a.machineID)) && c.holder.opened() && !c.established {
				delete(h.conns, cid)
				cut = append(cut, c)
			}
		}
	}
	h.mu.Unlock()
	for _, c := range cut {
		if tell := c.holder.to(); tell != nil {
			tell(&wire.BrowserConnectionError{Envelope: env(), CID: c.cid, Code: "rejected"})
		}
	}
	h.revokeAtMachines(cut)
	if !a.routed() {
		return
	}
	if err := h.db.TouchMachine(context.Background(), a.machineID, h.now()); err != nil {
		slog.Warn("cp: presence", "err", err)
	}
}

func (h *Hub) serveEngine(ctx context.Context, a *engineSession) {
	// Not time.AfterFunc: the runtime may keep a stopped timer until it was due, and the session with its function.
	limit := time.NewTimer(h.t.SessionMax)
	defer limit.Stop()
	go func(p *peer) {
		select {
		case <-limit.C:
			p.close(wire.CloseReauth, "session limit")
		case <-p.done:
		}
	}(a.p)
	if h.awaitsPlace(a) {
		late := time.AfterFunc(h.t.LockPlace, func() { h.goOnline(ctx, a) })
		defer late.Stop()
	}
	for {
		v, err := a.p.read(h.t.Idle)
		if err != nil {
			if errors.Is(err, errOversize) || errors.Is(err, errRefused) {
				a.p.close(wire.CloseProtocol, "message refused")
			}
			return
		}
		if now := time.Now(); !a.rounds.take(v, a.p.size, now) && !a.msgs.Allow("", now) {
			a.p.close(wire.CloseProtocol, "message rate")
			return
		}
		if _, place := v.(*wire.LockPlace); !place {
			h.goOnline(ctx, a)
		}
		if !h.engineMessage(ctx, a, v) {
			a.p.close(wire.CloseProtocol, "unexpected message")
			return
		}
		h.goOnline(ctx, a)
	}
}

// Read under the lock a restart re-homes the connection under.
func (h *Hub) ownConn(a *engineSession, cid string) (c *conn, tell func(msg any) bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	c = h.conns[cid]
	if c == nil || c.machineID != a.machineID || !c.holder.opened() {
		return nil, nil
	}
	return c, c.holder.to()
}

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
	case *wire.SecretResult:
		h.secretResult(ctx, a, m)
	case *wire.LockResult:
		h.lockResult(ctx, a, m)
	case *wire.LockPlace:
		h.lockPlaced(ctx, a, m)
	case *wire.LockChanges:
		h.lockHanded(ctx, a, m)
	case *wire.LockRoster:
		h.rosterHanded(ctx, a, m)
	case *wire.ConnectionOffer:
		if c, tell := h.ownConn(a, m.CID); tell != nil && h.take(&c.offers, MaxSDPPerCID) {
			tell(&wire.ConnectionOffer{Envelope: env(), CID: m.CID, SDP: m.SDP, HP: m.HP})
		}
	case *wire.ConnectionICE:
		if c, tell := h.ownConn(a, m.CID); tell != nil && h.take(&c.engineICE, MaxICEPerCID) {
			tell(&wire.ConnectionICE{Envelope: env(), CID: m.CID, Candidate: m.Candidate})
		}
	case *wire.EngineConnectionError:
		if c, tell := h.ownConn(a, m.CID); c != nil {
			h.forget(c.cid)
			// The reason stays in the audit; the browser gets the uniform code.
			h.audit(ctx, c.holder.actor(audit.Event{Type: audit.PermitRejectedByHost, MachineID: a.machineID, Reason: m.Reason}))
			if tell != nil {
				tell(&wire.BrowserConnectionError{Envelope: env(), CID: m.CID, Code: "rejected", Lock: c.lockCode(m.Lock)})
			}
		}
	case *wire.ConnectionEstablished:
		if c, tell := h.ownConn(a, m.CID); c != nil {
			h.mu.Lock()
			restarted := c.established && c.restarting
			if restarted && !c.restartAnswered() {
				// Of the restart that this one took the place of.
				h.mu.Unlock()
				return true
			}
			if restarted {
				h.restartsConn.GiveBack(c.cid)
			}
			c.established = true
			// A restart's round trip is done: replaces no longer ends the connection.
			c.restarting, c.replaceUntil = false, time.Time{}
			h.mu.Unlock()
			if restarted {
				logRestart(m.CID, "established", "")
			}
			if tell != nil {
				tell(&wire.ConnectionEstablished{Envelope: env(), CID: m.CID})
			}
		}
	case *wire.ConnectionClosed:
		if c, tell := h.ownConn(a, m.CID); c != nil {
			h.forget(c.cid)
			if tell != nil {
				tell(&wire.ConnectionClosed{Envelope: env(), CID: m.CID, Reason: m.Reason, Lock: c.lockCode(m.Lock)})
			}
		}
	case *wire.ConnectionDisconnected:
		h.disconnected(a, m.CID)
	case *wire.PeerConnect:
		return h.peerConnect(ctx, a, m)
	case *wire.PeerAnswer:
		h.peerAnswer(a, m)
	case *wire.PeerICE:
		h.peerICE(a, m)
	case *wire.PeerClosed:
		h.peerClosed(a, m)
	case *wire.PeerRestart:
		h.peerRestart(ctx, a, m.CID)
	// The connection stands once the other machine says so, as a browser's does.
	case *wire.PeerEstablished:
	default:
		return false
	}
	return true
}
