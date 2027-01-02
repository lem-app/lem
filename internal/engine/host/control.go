// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/tlstrust"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	controlPath      = "/v1/engine/control"
	maxControlBytes  = protocol.MaxEnvelopeBytes
	handshakeTimeout = 30 * time.Second
	writeTimeout     = 10 * time.Second
	pingInterval     = 30 * time.Second
	silenceTimeout   = 3 * pingInterval
)

// Only the versions this engine serves: it runs no operation that is not sealed but the control
// plane's share.grant, which every version from 2 carries, and below 10 no sealed one can come.
// 1 is listed because hello must hold it; the frozen hello also takes at most 8 entries.
var supportedProto = []int{wire.Version, wire.VersionSealed, wire.VersionLock, wire.VersionNames, wire.VersionLockNames, wire.VersionTerminals, wire.VersionSessionsList, wire.VersionLockCopy}

// 4009 (superseded) backs off like a failure, or a clone and its original would take turns at
// the minimum delay.
const healthySession = 60 * time.Second

type sessionResult struct {
	established bool
	healthy     bool
	revoked     bool
	version     bool
}

type protoError struct {
	code   int
	reason string
}

func (e *protoError) Error() string { return fmt.Sprintf("control: close %d: %s", e.code, e.reason) }

func violation(format string, args ...any) *protoError {
	return &protoError{code: wire.CloseProtocol, reason: fmt.Sprintf(format, args...)}
}

type ctrl struct {
	a    *Engine
	ws   *websocket.Conn
	wmu  sync.Mutex
	done chan struct{}

	mu         sync.Mutex
	disconnect int
	proto      int

	session protocol.Session

	// One snapshot at a time, and what follows is the last one's.
	snapMu sync.Mutex
	// The names it went without.
	unnamed int
	// What its names were sealed with. Not the secret's epoch: a machine that lost its secret makes another
	// of the same one.
	named *protocol.Names

	// One at a time, so that no older place follows a newer one.
	placeMu sync.Mutex
	placed  wire.LockPlace

	dialMu sync.Mutex
	dialed bool // the asking for other machines over this session is over
}

// Offered is the control versions that this build names in its hello.
func Offered() []int { return slices.Clone(supportedProto) }

func (a *Engine) offered() []int {
	if o := a.cfg.hooks.offers; o != nil {
		return o
	}
	return supportedProto
}

func (c *ctrl) version() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.proto
}

func (a *Engine) runSession(ctx context.Context) (res sessionResult, err error) {
	tc, err := tlstrust.ClientConfig()
	if err != nil {
		return res, err
	}
	dialer := websocket.Dialer{
		TLSClientConfig:  tc,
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
	ws.SetReadLimit(maxControlBytes + 1)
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
	code := 0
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

	// The new continuity token is on disk, fsynced, before the ack leaves; if the write fails there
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
		Proto:         a.offered(),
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
	mono := a.cfg.Clock.Now()
	ack, isAck := v.(*wire.HelloAck)
	if !isAck {
		return violation("expected hello_ack")
	}
	if !slices.Contains(a.offered(), ack.Proto) {
		return &protoError{code: wire.CloseVersion, reason: "hello_ack.proto was not offered"}
	}
	c.mu.Lock()
	c.proto = ack.Proto
	c.mu.Unlock()
	// Before anything can be routed to this session, so every app stream it opens has it.
	if err := a.cfg.Resources.SetOrigins(ack.OriginSuffix, ack.OriginPort); err != nil {
		return violation("hello_ack origin configuration refused")
	}
	a.applyEpoch(ack.PolicyEpoch)
	// Sharing only on a session that negotiated its version.
	c.session = protocol.Session{
		Anchors:    set,
		CPTime:     protocol.NewCPTime(time.UnixMilli(ack.ServerTime), mono),
		Sharing:    ack.Proto >= wire.VersionSharing,
		AppSharing: ack.Proto >= wire.VersionAppSharing,
		Machines:   ack.Proto >= wire.VersionMachines,
	}
	return nil
}

func (c *ctrl) serve() error {
	a := c.a
	if a.cfg.hooks.beforeServe != nil {
		a.cfg.hooks.beforeServe()
	}
	// Before anything else is sent: the control plane sends what this machine missed of its lock before it
	// lets anybody reach it, and another first message ends that wait.
	c.sendPlace()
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
	// Together, with nothing between: a guest's connection must never be usable under a session
	// that no longer admits it.
	reg := a.verifier.SetSession(c.session)
	a.verifier.PolicyChanged()
	a.accessMoved() // by the time the control plane says it is
	defer c.dials(false)
	if c.version() < wire.VersionAgentView {
		a.agentView.Store(false) // this control plane will never say
	}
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
	case *wire.PolicyRevoke:
		a.onRevoke(m)
	case *wire.AgentView:
		a.agentView.Store(m.On)
	case *wire.LeaseExtend:
		if !a.verifier.ExtendLease(m.CID) {
			a.logf("lease.extend for %s: no live lease", m.CID)
		}
	case *wire.ConnectionRequest:
		a.onConnectionRequest(m)
	case *wire.ConnectionAnswer:
		var peer *protocol.PeerSignature
		if m.Peer != nil {
			peer = &protocol.PeerSignature{Alg: m.Peer.Alg, Key: m.Peer.Key, Sig: m.Peer.Sig}
		}
		a.onAnswer(m, peer)
	case *wire.ConnectionICE:
		a.onRemoteICE(m)
	case *wire.ConnectionRestart:
		a.onRestart(m)
	case *wire.SecretRequestMsg:
		select {
		case a.opSlots <- struct{}{}:
			go func() {
				defer func() { <-a.opSlots }()
				a.onSecretRequest(m)
			}()
		default:
			// Unanswered: the browser asks again.
			a.logf("secret request %s: busy", m.ID)
		}
	case *wire.LockRequestMsg:
		select {
		case a.opSlots <- struct{}{}:
			version := c.version()
			go func() {
				defer func() { <-a.opSlots }()
				a.onLockRequest(m, version)
			}()
		default:
			// Unanswered: the browser asks again.
			a.logf("lock request %s: busy", m.ID)
		}
	case *wire.LockAsk:
		if part := a.gate.CopyAfter(m); part != nil {
			part.Envelope = env()
			a.sendOn(c, part)
		}
		if r := a.gate.RosterAfter(m); r != nil {
			r.Envelope = env()
			a.sendOn(c, r)
		}
	case *wire.LockChanges:
		// Here and not beside the reader: a removal is then in force for every connection arranged after it.
		a.lockTaken("lock.changes "+m.ID, a.gate.TakeCopy(m))
	case *wire.LockRoster:
		refused := a.gate.TakeRoster(m.Roster)
		a.lockMoved()
		a.rosterTaken("lock.roster "+m.ID, refused)
	case *wire.NetworkRoster:
		return c.takeNetwork(m)
	case *wire.OperationRequestMsg:
		select {
		case a.opSlots <- struct{}{}:
			version := c.version()
			go func() {
				defer func() { <-a.opSlots }()
				a.onOperation(m, version)
			}()
		default:
			// Nothing was taken: the browser sends the request again while it waits.
			a.refuseClear(m, "")
		}
	default:
		if !a.dialer.Handle(v) {
			return violation("unexpected %T", v)
		}
	}
	return nil
}

func (c *ctrl) read(timeout time.Duration) (any, error) {
	for {
		if timeout > 0 {
			_ = c.ws.SetReadDeadline(time.Now().Add(timeout))
		} else {
			_ = c.ws.SetReadDeadline(time.Now().Add(silenceTimeout))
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

func (c *ctrl) send(msg any) error {
	v := c.version()
	if v == 0 {
		v = wire.Version
	}
	if v < wire.VersionLock {
		belowLock(msg)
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

func (c *ctrl) fail(code int, reason string) {
	if len(reason) > 123 {
		reason = reason[:123]
	}
	_ = c.send(&wire.Disconnect{Envelope: env(), Code: code, Reason: reason})
	c.wmu.Lock()
	defer c.wmu.Unlock()
	_ = c.ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(writeTimeout))
}

func (c *ctrl) keepalive() {
	c.ws.SetPongHandler(func(string) error {
		return c.ws.SetReadDeadline(time.Now().Add(silenceTimeout))
	})
	t := time.NewTicker(c.a.cfg.hooks.pingInterval)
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
			// lem lock off is another process, and tells this one nothing.
			if c.sendPlace() {
				c.a.networkMoved()
			}
		}
	}
}

// sendPlace says how far this machine has got with its lock, if that is not what it said last.
func (c *ctrl) sendPlace() (moved bool) {
	if c.version() < wire.VersionLockCopy {
		return false
	}
	c.placeMu.Lock()
	defer c.placeMu.Unlock()
	at := c.a.gate.Place()
	if c.version() < wire.VersionMachines {
		at.Roster = nil
	}
	if reflect.DeepEqual(at, c.placed) {
		return false
	}
	m := at
	m.Envelope = env()
	if err := c.send(&m); err != nil {
		c.a.logf("control: lock.place: %v", err)
		return true
	}
	c.placed = at
	return true
}

// takeNetwork takes the list of the account's machines. One that came while it counts for nothing is
// sent again once this machine says that its Lock is off, so what it said last is forgotten.
func (c *ctrl) takeNetwork(m *wire.NetworkRoster) error {
	ms := make([]lock.RosterMachine, 0, len(m.Machines))
	for _, p := range m.Machines {
		id, err := protocol.DecodeBase64URL(p.KeyID)
		if err != nil {
			return violation("network.roster: a key ID")
		}
		ms = append(ms, lock.RosterMachine{ID: p.Machine, KeyVersion: p.KeyVersion, KeyAlg: p.Alg, KeyID: protocol.KeyID(id)})
	}
	taken := c.a.gate.TakeNetwork(ms)
	if taken {
		c.a.networkMoved()
	} else {
		c.placeMu.Lock()
		c.placed = wire.LockPlace{}
		c.placeMu.Unlock()
	}
	c.a.logf("network.roster %s: list %d of %d machines taken: %t", m.ID, m.Seq, len(ms), taken)
	return nil
}

// No delay here: Changed is already debounced, and a second delay pushed presence past its 2 s bound.
func (c *ctrl) inventory() {
	changed := c.a.cfg.Resources.Changed()
	for {
		select {
		case <-c.done:
			return
		case <-changed:
		case <-c.a.names.replaced:
		case <-c.a.linked:
		}
		c.sendSnapshot()
	}
}

// dials has the machine ask for others over this session, from the first list of what it holds itself, which the
// control plane has to have before, until the session ends.
func (c *ctrl) dials(on bool) {
	c.dialMu.Lock()
	defer c.dialMu.Unlock()
	if c.dialed || c.version() < wire.VersionMachines {
		return
	}
	c.dialed = !on
	c.a.dialer.Online(on)
}

func (c *ctrl) sendSnapshot() {
	c.snapMu.Lock()
	defer c.snapMu.Unlock()
	c.snapshot()
}

// sendNames has the names sealed under the secret now on their way before anything sent after it. The control
// plane takes this machine's messages in turn, so whoever is given the secret then finds names it opens.
func (c *ctrl) sendNames() {
	c.snapMu.Lock()
	defer c.snapMu.Unlock()
	if c.version() >= wire.VersionNames && c.named != c.a.names.current() {
		c.snapshot()
	}
}

func (c *ctrl) snapshot() {
	inv, ok := c.a.cfg.Resources.Snapshot()
	if !ok {
		return
	}
	items := inv.Items
	if items == nil {
		items = []wire.InventoryItem{}
	}
	if c.version() < wire.VersionMachines {
		items = slices.DeleteFunc(items, func(it wire.InventoryItem) bool { return it.Ref.Kind == string(protocol.KindService) })
		inv.AttachedBy = slices.DeleteFunc(inv.AttachedBy, func(at wire.Attachment) bool { return at.Machine != "" })
	}
	snap := &wire.InventorySnapshot{Envelope: env(), StateID: inv.StateID, Seq: inv.Seq, Resources: items}
	if c.version() >= wire.VersionSharing {
		snap.Grants, snap.AttachedBy = inv.Grants, inv.AttachedBy
	}
	if c.version() >= wire.VersionSharing && c.version() < wire.VersionAppSharing {
		snap.Grants, snap.AttachedBy = belowAppSharing(inv.Grants, inv.AttachedBy)
	}
	if c.version() >= wire.VersionTerminals {
		snap.TerminalsLack = inv.TerminalsLack
	}
	var named *protocol.Names
	if c.version() >= wire.VersionNames {
		named = c.a.names.seal(items)
	}
	// At every version: a control plane that wanted the names would choose one without sealed ones.
	for i := range items {
		items[i].Label = wire.ConstantLabel(items[i].Ref.Kind)
	}
	if c.version() >= wire.VersionMachines {
		snap.AccessRev, snap.MachineGrants, snap.Links = inv.AccessRev, inv.MachineGrants, c.a.names.sealLinks(inv.Links)
		c.a.linkStates(snap.Links)
	}
	c.fitNames(snap)
	if err := c.send(snap); err != nil {
		c.a.logf("control: inventory.snapshot: %v", err)
		return
	}
	c.named = named
	c.dials(true)
	// Not "control:": the probe reads that prefix as the control session ending.
	c.a.logf("inventory: snapshot seq %d sent (%d resources)", inv.Seq, len(items))
}

// More names than one message holds are left off, and the machine's journal says how many.
func (c *ctrl) fitNames(snap *wire.InventorySnapshot) {
	// As it is sent, for its size.
	sized := *snap
	sized.V, sized.Type = c.version(), "inventory.snapshot"
	b, err := json.Marshal(sized)
	if err != nil {
		return
	}
	over, left := len(b)-maxControlBytes, 0
	// First those of other machines' services, which the signed report has as well.
	for i := range snap.Links {
		if l := &snap.Links[i]; over > 0 && l.Name != "" {
			over -= len(`"name":"",`) + len(l.Name)
			l.Name = ""
			left++
		}
	}
	left += wire.LeaveOffNames(snap.Resources, over)
	if left != c.unnamed {
		c.a.logf("inventory: %d of %d names left off, to fit in one message", left, len(snap.Resources)+len(snap.Links))
	}
	c.unnamed = left
}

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

func (a *Engine) onRevoke(m *wire.PolicyRevoke) {
	now, ok := a.verifier.CPNow()
	if !ok {
		now = a.cfg.WallClock()
	}
	// Persisted before the verifier re-reads.
	if err := a.cfg.Resources.PolicyRevoke(m.Epoch, m.PermitIDs, now); err != nil {
		// Not durable: fail closed on every connection rather than keep one that should have ended.
		a.logf("policy.revoke: persist: %v; closing every connection", err)
		a.closeAll(closeReason{wire: "revoked", audit: protocol.ReasonRevoked})
		return
	}
	// Each list, whether or not the other could be written.
	var err error
	if sh, ok := a.cfg.Resources.(Sharer); ok && len(m.Grants) > 0 {
		err = errors.Join(a.gate.Revoke(m.Grants), sh.RevokeShares(m.Grants, now))
	}
	if mk, ok := a.cfg.Resources.(MachineKeeper); ok && len(m.MachineGrants) > 0 {
		err = errors.Join(err, mk.RevokeMachineGrants(m.MachineGrants))
		a.accessWithdrawn()
	}
	if err != nil {
		a.logf("policy.revoke: persist grants: %v; closing every connection", err)
		a.closeAll(closeReason{wire: "revoked", audit: protocol.ReasonRevoked})
		return
	}
	a.policyGen.Add(1)
	a.verifier.PolicyChanged()
}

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
