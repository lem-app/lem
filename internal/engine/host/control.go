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

package host

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/tlstrust"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	controlPath      = "/v1/engine/control"
	maxControlBytes  = protocol.MaxEnvelopeBytes // 256 KiB (ADR-0004 §9)
	handshakeTimeout = 30 * time.Second
	writeTimeout     = 10 * time.Second
)

// supportedProto is hello.proto: the control versions this engine speaks.
// 2 is sharing between Lem users (ADR-0010 §6.2): a control plane that
// chooses 1 sends no share.grant, no policy.revoke grants and no guest
// permit, and this engine then holds and admits no one but the owner
// (the verifier refuses pv 2 without a share in the engine's own list).
// 3 is app discovery (ADR-0004 §4.4): app.discover, whose answer goes back
// sealed in operation.result; on a session below it the verifier refuses
// app.discover.
// 4 is sharing apps (ADR-0013): app grants, held and repin, presence on
// apps; on a session below it no guest reaches an app and the snapshot
// carries neither held nor an app's attached_by entries.
// 5 is the ICE restart (ADR-0017): connection.restart and
// connection.disconnected; on a session below it neither is sent, and a
// browser whose path dies reconnects as before.
var supportedProto = []int{wire.Version, wire.VersionSharing, wire.VersionDiscovery, wire.VersionAppSharing, wire.VersionRestart}

// healthySession is how long a session must stay up after hello_ack before
// its end resets the reconnect backoff. Shorter sessions, and sessions
// ended by 4009 (superseded: a clone and its original would otherwise take
// turns at the minimum delay), 4002 or 4003, back off like any failure.
const healthySession = 60 * time.Second

// sessionResult tells Run how a session ended.
type sessionResult struct {
	established bool // hello_ack was accepted
	healthy     bool // reset the backoff (see healthySession)
	revoked     bool // 4010: stop retrying
	version     bool // 4003
}

// protoError is a protocol violation by the CP: the engine sends
// disconnect{code} and closes with the same code.
type protoError struct {
	code   int
	reason string
}

func (e *protoError) Error() string { return fmt.Sprintf("control: close %d: %s", e.code, e.reason) }

func violation(format string, args ...any) *protoError {
	return &protoError{code: wire.CloseProtocol, reason: fmt.Sprintf(format, args...)}
}

// ctrl is one control session.
type ctrl struct {
	a    *Engine
	ws   *websocket.Conn
	wmu  sync.Mutex
	done chan struct{}

	mu         sync.Mutex
	disconnect int // the code of a disconnect message the CP sent, if any
	proto      int // hello_ack.proto once accepted; 0 before

	session protocol.Session // from hello_ack; the verifier's once this session serves
}

// version is the session's control version: 0 before hello_ack.
func (c *ctrl) version() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.proto
}

// runSession dials, authenticates and serves one control session.
func (a *Engine) runSession(ctx context.Context) (res sessionResult, err error) {
	tc, err := tlstrust.ClientConfig()
	if err != nil {
		return res, err
	}
	dialer := websocket.Dialer{
		TLSClientConfig:  tc, // full verification: system roots plus LEM_CA_FILE (§7.1)
		HandshakeTimeout: 10 * time.Second,
		Proxy:            http.ProxyFromEnvironment,
	}
	a.mu.Lock()
	origin := a.enr.CPOrigin
	a.mu.Unlock()
	if a.cfg.hooks.onDial != nil {
		a.cfg.hooks.onDial()
	}
	ws, _, err := dialer.DialContext(ctx, "wss://"+strings.TrimPrefix(origin, "https://")+controlPath, nil)
	if err != nil {
		return res, fmt.Errorf("control: dial: %w", err)
	}
	ws.SetReadLimit(maxControlBytes + 1) // read() refuses anything over the cap itself
	c := &ctrl{a: a, ws: ws, done: make(chan struct{})}
	stop := context.AfterFunc(ctx, func() { _ = ws.Close() })
	defer func() {
		stop()
		close(c.done)
		_ = ws.Close()
	}()

	err = c.handshake()
	var lived time.Duration
	if err == nil {
		res.established = true
		start := a.cfg.Clock.Now()
		err = c.serve()
		lived = a.cfg.Clock.Now() - start
	}
	code := 0 // how the session ended, by either side
	var pe *protoError
	if errors.As(err, &pe) {
		c.fail(pe.code, pe.reason)
		code = pe.code
	}
	var ce *websocket.CloseError
	if errors.As(err, &ce) {
		code = ce.Code
	}
	c.mu.Lock()
	disc := c.disconnect
	c.mu.Unlock()
	res.revoked = code == wire.CloseRevoked || disc == wire.CloseRevoked
	res.version = code == wire.CloseVersion || disc == wire.CloseVersion
	switch {
	case !res.established, lived < healthySession:
	case code == wire.CloseSuperseded, code == wire.CloseProtocol, code == wire.CloseVersion,
		disc == wire.CloseSuperseded, disc == wire.CloseProtocol, disc == wire.CloseVersion:
	default:
		res.healthy = true
	}
	return res, err
}

// handshake is ADR-0002 §7.1 steps 2-6 and the ADR-0004 §9 hello.
func (c *ctrl) handshake() error {
	a := c.a
	v, err := c.read(handshakeTimeout)
	if err != nil {
		return err
	}
	ch, ok := v.(*wire.AuthChallenge)
	if !ok {
		return violation("expected auth.challenge")
	}
	challenge, err := protocol.DecodeBase64URL(ch.Challenge)
	if err != nil || len(challenge) != 32 {
		return violation("bad challenge")
	}
	a.mu.Lock()
	enr := a.enr
	a.mu.Unlock()
	m, err := protocol.EngineAuth{
		CPOrigin:        enr.CPOrigin,
		MachineID:       enr.MachineID,
		KeyVersion:      enr.KeyVersion,
		Challenge:       [32]byte(challenge),
		ContinuityToken: enr.ContinuityTokenBytes(),
	}.Encode()
	if err != nil {
		return err
	}
	if err := c.send(&wire.AuthResponse{
		Envelope:        env(),
		MachineID:       enr.MachineID,
		KeyVersion:      enr.KeyVersion,
		ContinuityToken: enr.ContinuityToken,
		EngineTime:      a.cfg.WallClock().UnixMilli(),
		Sig:             protocol.EncodeBase64URL(a.cfg.Key.Sign(m)),
	}); err != nil {
		return err
	}

	if v, err = c.read(handshakeTimeout); err != nil {
		return err
	}
	ok2, isOK := v.(*wire.AuthOK)
	if !isOK {
		return violation("expected auth.ok")
	}
	anchors := make([]devstate.Anchor, 0, len(ok2.PermitAnchors))
	for _, x := range ok2.PermitAnchors {
		anchors = append(anchors, devstate.Anchor{Kid: x.Kid, Pub: x.Pub})
	}
	set, err := devstate.AnchorSet(anchors)
	if err != nil {
		return violation("permit anchors refused")
	}

	// Continuity (§7.1 step 6): the new token is on disk, file and
	// directory fsynced, before the ack leaves. If the write fails there
	// is no ack, and the CP closes the session at 10 s.
	next := enr
	next.ContinuityToken = ok2.ContinuityNext
	next.PermitAnchors = anchors
	if err := a.cfg.Dir.SaveEnrollment(&next); err != nil {
		return fmt.Errorf("control: persist continuity token: %w", err)
	}
	a.mu.Lock()
	a.enr = next
	a.mu.Unlock()
	if err := c.send(&wire.ContinuityAck{Envelope: env()}); err != nil {
		return err
	}

	hctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	hi := a.cfg.Resources.Hello(hctx)
	cancel()
	caps := hi.Capabilities
	if caps == nil {
		caps = []wire.Capability{}
	}
	if err := c.send(&wire.Hello{
		Envelope:      env(),
		EngineVersion: a.cfg.EngineVersion,
		Proto:         supportedProto,
		MachineID:     enr.MachineID,
		StateID:       hi.StateID,
		InventorySeq:  hi.InventorySeq,
		Degraded:      hi.Degraded,
		Capabilities:  caps,
	}); err != nil {
		return err
	}

	if v, err = c.read(handshakeTimeout); err != nil {
		return err
	}
	mono := a.cfg.Clock.Now() // mono_at_receipt (§7.3)
	ack, isAck := v.(*wire.HelloAck)
	if !isAck {
		return violation("expected hello_ack")
	}
	if !slices.Contains(supportedProto, ack.Proto) {
		return &protoError{code: wire.CloseVersion, reason: "hello_ack.proto was not offered"}
	}
	// From here on both ends send only this version's types and members,
	// with v equal to it (read and send check it).
	c.mu.Lock()
	c.proto = ack.Proto
	c.mu.Unlock()
	// The resource-origin configuration comes before anything can be
	// routed to this session, so every app stream it opens has it.
	if err := a.cfg.Resources.SetOrigins(ack.OriginSuffix, ack.OriginPort); err != nil {
		return violation("hello_ack origin configuration refused")
	}
	a.applyEpoch(ack.PolicyEpoch)
	// Each session re-anchors CP time, in either direction (§7.3).
	// Sharing is admitted only on a session that negotiated its version
	// (ADR-0010 §6.2): on any other, no guest permit, share.grant or view
	// SYN, and the guest leases end (Session.Sharing). The verifier takes
	// the session when it serves (serve).
	c.session = protocol.Session{
		Anchors: set,
		CPTime:  protocol.NewCPTime(time.UnixMilli(ack.ServerTime), mono),
		Sharing: ack.Proto >= wire.VersionSharing,
		// app.discover only where operation.result may carry sealed.
		Discovery: ack.Proto >= wire.VersionDiscovery,
		// Guests of apps, and share.grant on one, only at version 4.
		AppSharing: ack.Proto >= wire.VersionAppSharing,
	}
	return nil
}

// serve is the authenticated session: the routed messages of ADR-0002 §9,
// §10 and ADR-0004 §9.
func (c *ctrl) serve() error {
	a := c.a
	if a.cfg.hooks.beforeServe != nil {
		a.cfg.hooks.beforeServe()
	}
	a.mu.Lock()
	a.ctrl = c
	kept := a.closedKept
	a.closedKept = nil
	a.mu.Unlock()
	defer func() {
		a.mu.Lock()
		if a.ctrl == c {
			a.ctrl = nil
		}
		a.mu.Unlock()
	}()
	// The verifier takes the session, and its leases are re-checked and
	// re-armed at once: the anchor moved CP time, and a session without
	// sharing ends every guest lease (a guest's expiry timer is set from
	// CP time, ADR-0010 §6.3). Together, with nothing between them, so
	// that a guest's open connection is never usable under a session that
	// no longer admits it (review of #198, L2: the cp_clock_regression
	// send, up to writeTimeout, was between them). Only once a.ctrl is
	// this session: a connection that ends is reported on it (Engine.send;
	// at hello_ack there was no session to send on).
	reg := a.verifier.SetSession(c.session)
	a.verifier.PolicyChanged()
	for _, m := range kept {
		a.sendClosed(m)
	}
	if reg > 0 {
		a.logf("control: control-plane clock regression of %v; reported", reg)
		if err := c.send(&wire.EngineNotice{Envelope: env(), Code: "cp_clock_regression", Value: uint64(reg.Milliseconds())}); err != nil {
			return err
		}
	}
	a.status(devstate.ControlConnected, "")
	c.sendSnapshot()
	go c.keepalive()
	go c.inventory()
	for {
		v, err := c.read(0)
		if err != nil {
			return err
		}
		if err := c.dispatch(v); err != nil {
			return err
		}
	}
}

func (c *ctrl) dispatch(v any) error {
	a := c.a
	switch m := v.(type) {
	case *wire.InventoryAck:
		// One-way inventory: an ack changes nothing (ADR-0004 §6.3).
	case *wire.PolicyRevoke:
		a.onRevoke(m)
	case *wire.LeaseExtend:
		if !a.verifier.ExtendLease(m.CID) {
			a.logf("lease.extend for %s: no live lease", m.CID)
		}
	case *wire.ConnectionRequest:
		a.onConnectionRequest(m)
	case *wire.ConnectionAnswer:
		a.onAnswer(m)
	case *wire.ConnectionICE:
		a.onRemoteICE(m)
	case *wire.ConnectionRestart:
		a.onRestart(m)
	case *wire.OperationRequestMsg:
		// At most maxOperations run at once (ADR-0004 allows one active
		// operation per resource; a resource side refuses a second with
		// busy). Beyond that the request is refused busy, retryably.
		select {
		case a.opSlots <- struct{}{}:
			version := c.version()
			go func() {
				defer func() { <-a.opSlots }()
				a.onOperation(m, version)
			}()
		default:
			a.send(&wire.OperationResult{Envelope: env(), RequestID: m.ID, State: "failed",
				Error: &wire.OpError{Code: "busy", Message: "busy", Retryable: true}})
		}
	default:
		// A valid control message, but not one the CP sends here.
		return violation("unexpected %T", v)
	}
	return nil
}

// read returns the next message, decoded only through wire.Decode. A
// binary frame, a message over 256 KiB, or anything the contract refuses
// (malformed, unknown type or member, another v) is a protocol violation:
// 4002. heartbeat is consumed here, and disconnect is recorded and the
// read continues to the close that follows it. timeout 0 means the idle
// deadline that keepalive maintains.
func (c *ctrl) read(timeout time.Duration) (any, error) {
	for {
		if timeout > 0 {
			_ = c.ws.SetReadDeadline(time.Now().Add(timeout))
		} else {
			_ = c.ws.SetReadDeadline(time.Now().Add(3 * c.a.cfg.hooks.pingInterval))
		}
		typ, r, err := c.ws.NextReader()
		if err != nil {
			return nil, err
		}
		if typ != websocket.TextMessage {
			return nil, violation("binary message")
		}
		b, err := io.ReadAll(io.LimitReader(r, maxControlBytes+1))
		if err != nil {
			if errors.Is(err, websocket.ErrReadLimit) {
				return nil, violation("message over %d bytes", maxControlBytes)
			}
			return nil, err
		}
		if len(b) > maxControlBytes {
			return nil, violation("message over %d bytes", maxControlBytes)
		}
		v, err := wire.Decode(wire.ChanControl, "", b)
		if err != nil {
			return nil, violation("refused message")
		}
		if err := wire.CheckVersion(v, c.version()); err != nil {
			return nil, violation("message of another version")
		}
		switch m := v.(type) {
		case *wire.Heartbeat:
			continue
		case *wire.Disconnect:
			c.mu.Lock()
			c.disconnect = m.Code
			c.mu.Unlock()
			continue
		}
		return v, nil
	}
}

// send encodes msg through the contract (a sender cannot emit what a
// receiver would refuse) and writes it.
func (c *ctrl) send(msg any) error {
	v := c.version()
	if v == 0 {
		v = wire.Version
	}
	b, err := wire.EncodeV(wire.ChanControl, v, msg)
	if err != nil {
		return err
	}
	c.wmu.Lock()
	defer c.wmu.Unlock()
	_ = c.ws.SetWriteDeadline(time.Now().Add(writeTimeout))
	return c.ws.WriteMessage(websocket.TextMessage, b)
}

// fail sends disconnect{code} and closes with the same code.
func (c *ctrl) fail(code int, reason string) {
	if len(reason) > 123 {
		reason = reason[:123]
	}
	_ = c.send(&wire.Disconnect{Envelope: env(), Code: code, Reason: reason})
	c.wmu.Lock()
	defer c.wmu.Unlock()
	_ = c.ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(writeTimeout))
}

// keepalive pings the CP and keeps the idle deadline; a CP that stops
// answering ends the session, and Run redials.
func (c *ctrl) keepalive() {
	ival := c.a.cfg.hooks.pingInterval
	c.ws.SetPongHandler(func(string) error {
		return c.ws.SetReadDeadline(time.Now().Add(3 * ival))
	})
	t := time.NewTicker(ival)
	defer t.Stop()
	for {
		select {
		case <-c.done:
			return
		case <-t.C:
			c.wmu.Lock()
			err := c.ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(writeTimeout))
			c.wmu.Unlock()
			if err != nil {
				return
			}
		}
	}
}

// inventory sends a snapshot after each change. Changed is already
// debounced (the resources manager's 1 s): a second delay here held every
// attach and detach back another second, past the owner's presence bound
// (ADR-0010 S-18, 2 s).
func (c *ctrl) inventory() {
	changed := c.a.cfg.Resources.Changed()
	for {
		select {
		case <-c.done:
			return
		case <-changed:
		}
		c.sendSnapshot()
	}
}

func (c *ctrl) sendSnapshot() {
	inv, ok := c.a.cfg.Resources.Snapshot()
	if !ok {
		return // degraded: the CP keeps its last view (ADR-0004 §8)
	}
	items := inv.Items
	if items == nil {
		items = []wire.InventoryItem{}
	}
	snap := &wire.InventorySnapshot{Envelope: env(), StateID: inv.StateID, Seq: inv.Seq, Resources: items}
	if c.version() >= wire.VersionSharing {
		// v2: the engine's shares (an empty list is sent as none) and
		// who is attached to each terminal.
		snap.Grants, snap.AttachedBy = inv.Grants, inv.AttachedBy
	}
	if c.version() >= wire.VersionSharing && c.version() < wire.VersionAppSharing {
		// Below v4 held and an app's presence are not the contract: a
		// grant's held is dropped, and the attached_by entries of apps.
		snap.Grants, snap.AttachedBy = belowAppSharing(inv.Grants, inv.AttachedBy)
	}
	if err := c.send(snap); err != nil {
		c.a.logf("control: inventory.snapshot: %v", err)
		return
	}
	// Not "control:": that prefix marks a control-session event, which the
	// probe reads as a session ending (TestControlChannelCannotBeTakenOver).
	c.a.logf("inventory: snapshot seq %d sent (%d resources)", inv.Seq, len(items))
}

// belowAppSharing is a snapshot's grants and attached_by for a session
// below v4: copies, without held and without the entries of mode use.
func belowAppSharing(grants []wire.ShareItem, att []wire.Attachment) ([]wire.ShareItem, []wire.Attachment) {
	var g []wire.ShareItem
	if grants != nil {
		g = make([]wire.ShareItem, len(grants))
		for i, it := range grants {
			it.Held = ""
			g[i] = it
		}
	}
	var a []wire.Attachment
	if att != nil {
		a = make([]wire.Attachment, 0, len(att))
		for _, x := range att {
			if x.Mode != wire.ModeUse {
				a = append(a, x)
			}
		}
	}
	return g, a
}

// onRevoke persists policy.revoke and then applies it to live leases,
// pending handshakes included (ADR-0002 §10). Each ID is kept for 180 s of
// CP time from receipt.
func (a *Engine) onRevoke(m *wire.PolicyRevoke) {
	now, ok := a.verifier.CPNow()
	if !ok {
		now = a.cfg.WallClock()
	}
	// The resource side persists it (state.json; entries past their
	// retention are pruned on the same write) before the verifier re-reads.
	if err := a.cfg.Resources.PolicyRevoke(m.Epoch, m.PermitIDs, now); err != nil {
		// The revocation could not be made durable: fail closed on every
		// connection rather than keep one that should have ended.
		a.logf("policy.revoke: persist: %v; closing every connection", err)
		a.closeAll(closeReason{wire: "revoked", audit: protocol.ReasonRevoked})
		return
	}
	if len(m.Grants) > 0 {
		// v2 (the session's version was checked on read): delete the
		// shares and tombstone their IDs (ADR-0010 §6.2). A failure fails
		// closed as above.
		sh, ok := a.cfg.Resources.(Sharer)
		if ok {
			if err := sh.RevokeShares(m.Grants, now); err != nil {
				a.logf("policy.revoke: persist grants: %v; closing every connection", err)
				a.closeAll(closeReason{wire: "revoked", audit: protocol.ReasonRevoked})
				return
			}
		}
	}
	a.policyGen.Add(1)
	a.verifier.PolicyChanged()
}

// applyEpoch raises policy_epoch_max from hello_ack (never lowers it).
func (a *Engine) applyEpoch(epoch uint64) {
	before := a.cfg.Policy.PolicyEpochMax()
	if err := a.cfg.Resources.HelloAck(epoch); err != nil {
		a.logf("policy: persist epoch %d: %v; closing every connection", epoch, err)
		a.closeAll(closeReason{wire: "revoked", audit: protocol.ReasonEpoch})
		return
	}
	if a.cfg.Policy.PolicyEpochMax() != before {
		a.policyGen.Add(1)
	}
	a.verifier.PolicyChanged()
}
