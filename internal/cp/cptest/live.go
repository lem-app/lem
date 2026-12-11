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

package cptest

import (
	"crypto/ed25519"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// FastTiming shortens the live side's timing for tests.
var FastTiming = live.Timing{
	Challenge: 2 * time.Second, AckDeadline: 400 * time.Millisecond, Handshake: 2 * time.Second,
	Idle: 10 * time.Second, SessionMax: time.Hour, DuplicatePing: 400 * time.Millisecond,
	LeaseExtend: 150 * time.Millisecond, Lease: time.Second, Hello: 400 * time.Millisecond,
	AuthTotal: 3 * time.Second, ShareGrant: 1500 * time.Millisecond, ShareSweep: 100 * time.Millisecond,
	GuestOpenGrace: 300 * time.Millisecond, ConfirmHold: 600 * time.Millisecond,
	RestartProbe: 400 * time.Millisecond,
}

// WithFastTiming applies FastTiming.
func WithFastTiming(s *Setup) {
	t := FastTiming
	s.Server.Timing = &t
}

// Socket is a WebSocket speaking one wire channel, read in the background
// so that pings are answered; messages arrive on a channel.
type Socket struct {
	t       testing.TB
	ws      *websocket.Conn
	channel string
	in      chan any
	paused  chan struct{} // closed when reading may proceed
	mu      sync.Mutex
	code    int // the close code received, once closed
	closed  chan struct{}
	frozen  atomic.Bool
	pings   atomic.Int32 // pings received from the control plane
	// otherPongs: pongs carry another payload than the ping's.
	otherPongs atomic.Bool
	// version is the envelope v Send writes: 1 until a hello_ack chose
	// another (Machine.Connect sets it).
	version atomic.Int32
}

func (h *Harness) dial(path string, hdr http.Header, channel string, read bool) (*Socket, *http.Response, error) {
	return h.dialHost(Host, path, hdr, channel, read)
}

// DialHost dials a signaling-channel WebSocket at path with Host host (a
// label host's, say) and exactly the headers hdr: no cookie, no user.
func (h *Harness) DialHost(host, path string, hdr http.Header) (*Socket, *http.Response, error) {
	return h.dialHost(host, path, hdr, wire.ChanSignaling, true)
}

func (h *Harness) dialHost(host, path string, hdr http.Header, channel string, read bool) (*Socket, *http.Response, error) {
	u := "ws" + strings.TrimPrefix(h.CP.URL, "http") + path
	if hdr == nil {
		hdr = http.Header{}
	}
	hdr.Set("Host", host)
	ws, resp, err := websocket.DefaultDialer.Dial(u, hdr)
	if err != nil {
		return nil, resp, err
	}
	s := &Socket{t: h.T, ws: ws, channel: channel, in: make(chan any, 1024), paused: make(chan struct{}),
		closed: make(chan struct{})}
	ws.SetPingHandler(func(data string) error {
		s.pings.Add(1)
		if s.frozen.Load() {
			return nil // a half-open socket: pings go unanswered
		}
		if s.otherPongs.Load() {
			data = "not " + data
		}
		return ws.WriteControl(websocket.PongMessage, []byte(data), time.Now().Add(time.Second))
	})
	if read {
		close(s.paused)
	}
	go s.readLoop()
	return s, resp, nil
}

func (s *Socket) readLoop() {
	<-s.paused
	defer close(s.closed)
	for {
		_, b, err := s.ws.ReadMessage()
		if err != nil {
			var ce *websocket.CloseError
			s.mu.Lock()
			if errors.As(err, &ce) {
				s.code = ce.Code
			} else if s.code == 0 {
				s.code = -1
			}
			s.mu.Unlock()
			return
		}
		v, err := wire.Decode(s.channel, "", b)
		if err != nil {
			s.t.Errorf("the control plane sent a message the contract refuses: %v: %s", err, b)
			continue
		}
		if _, hb := v.(*wire.Heartbeat); hb {
			continue
		}
		s.in <- v
	}
}

// Freeze stops answering pings, as a half-open socket would.
func (s *Socket) Freeze() { s.frozen.Store(true) }

// OtherPongs makes the socket answer every ping with a pong that does not
// echo it.
func (s *Socket) OtherPongs() { s.otherPongs.Store(true) }

// Pings is how many pings the control plane sent the socket so far.
func (s *Socket) Pings() int { return int(s.pings.Load()) }

// Resume starts reading on a socket dialled paused.
func (s *Socket) Resume() { close(s.paused) }

// Send encodes and sends msg (envelope filled, id set).
func (s *Socket) Send(msg any) {
	s.t.Helper()
	v := int(s.version.Load())
	if v == 0 {
		v = wire.Version
	}
	b, err := wire.EncodeV(s.channel, v, msg)
	if err != nil {
		s.t.Fatalf("encode %T: %v", msg, err)
	}
	s.SendRaw(b)
}

// SendRaw sends bytes as one text message.
func (s *Socket) SendRaw(b []byte) {
	_ = s.ws.WriteMessage(websocket.TextMessage, b)
}

// Recv returns the next message within d, or nil.
func (s *Socket) Recv(d time.Duration) any {
	select {
	case v := <-s.in:
		return v
	case <-time.After(d):
		return nil
	}
}

// Expect returns the next message, which must be a T. lease.extend,
// which the hub sends on its own schedule, is skipped unless asked for.
func Expect[T any](t testing.TB, s *Socket, d time.Duration) *T {
	t.Helper()
	deadline := time.Now().Add(d)
	for {
		v := s.Recv(time.Until(deadline))
		if _, le := v.(*wire.LeaseExtend); le {
			var zero T
			if _, want := any(&zero).(*wire.LeaseExtend); !want {
				continue
			}
		}
		m, ok := v.(*T)
		if !ok {
			var zero T
			t.Fatalf("expected %T, got %T %+v", zero, v, v)
		}
		return m
	}
}

// Quiet fails the test if any message other than lease.extend arrives
// within d.
func (s *Socket) Quiet(d time.Duration) {
	s.t.Helper()
	deadline := time.Now().Add(d)
	for {
		left := time.Until(deadline)
		if left <= 0 {
			return
		}
		v := s.Recv(left)
		if v == nil {
			return
		}
		if _, le := v.(*wire.LeaseExtend); le {
			continue
		}
		s.t.Fatalf("unexpected %T %+v", v, v)
	}
}

// CloseCode waits up to d for the control plane to close the socket and
// returns its close code (-1: dropped without one, 0: still open).
func (s *Socket) CloseCode(d time.Duration) int {
	select {
	case <-s.closed:
	case <-time.After(d):
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.code
}

// Drain discards queued messages.
func (s *Socket) Drain() {
	for {
		select {
		case <-s.in:
		default:
			return
		}
	}
}

// Close closes the socket from this end.
func (s *Socket) Close() { _ = s.ws.Close() }

// env is a fresh envelope.
func env() wire.Envelope { return wire.Envelope{ID: token.ULID(time.Now())} }

// Machine is an enrolled machine's engine state, as enrollment.json holds it.
type Machine struct {
	A               *Engine
	ID              string
	KeyVersion      uint32
	ContinuityToken string
	StateID         string
	// EngineVersion is the hello's engine_version; "" means "test-engine".
	EngineVersion string
	// Proto is the hello's proto; nil means [1], an engine that predates
	// sharing (Sharing sets [1, 2]).
	Proto []int
	// Proto chosen by the last Connect's hello_ack.
	Negotiated int
	// Degraded is the hello's degraded ("": none).
	Degraded string
}

// Sharing makes m an engine that speaks sharing's control version.
func (m *Machine) Sharing() *Machine {
	m.Proto = []int{wire.Version, wire.VersionSharing}
	return m
}

// Discovery makes m an engine that speaks app discovery's control version
// (3), and so sharing's.
func (m *Machine) Discovery() *Machine {
	m.Proto = []int{wire.Version, wire.VersionSharing, wire.VersionDiscovery}
	return m
}

// AppSharing makes m an engine that speaks sharing apps' control version
// (4, ADR-0013 §10.1), and so every version before it.
func (m *Machine) AppSharing() *Machine {
	m.Proto = []int{wire.Version, wire.VersionSharing, wire.VersionDiscovery, wire.VersionAppSharing}
	return m
}

// Restart makes m an engine that speaks the ICE restart's control version
// (5, ADR-0017), and so every version before it.
func (m *Machine) Restart() *Machine {
	m.Proto = []int{wire.Version, wire.VersionSharing, wire.VersionDiscovery, wire.VersionAppSharing, wire.VersionRestart}
	return m
}

// App is an inventory item for an app on a loopback port.
func App(id string, port int) wire.InventoryItem {
	published := false
	return wire.InventoryItem{Ref: wire.Ref{Kind: "app", ID: id}, Label: "vite", CreatedAt: 1, UpdatedAt: 1,
		Upstream: &wire.Upstream{Kind: "loopback", Port: port, Family: "v4"}, Published: &published,
		Reachability: "reachable"}
}

// EnrollMachine enrolls a for b's user and returns the engine's state.
func EnrollMachine(t testing.TB, b *Browser, a *Engine) *Machine {
	c := Enroll(t, b, a, nil)
	return &Machine{A: a, ID: c.MachineID, KeyVersion: c.KeyVersion, ContinuityToken: c.ContinuityToken,
		StateID: token.RandomID16()}
}

// DialControl opens the control channel from the engine's address.
func (h *Harness) DialControl(ip string, read bool) *Socket {
	h.T.Helper()
	s, _, err := h.TryControl(ip)
	if err != nil {
		h.T.Fatalf("dial control: %v", err)
	}
	if read {
		s.Resume()
	}
	return s
}

// TryControl dials the control channel from ip, paused (Resume starts
// reading), and returns the refusal's response if the upgrade is refused.
func (h *Harness) TryControl(ip string) (*Socket, *http.Response, error) {
	hdr := http.Header{}
	if ip != "" {
		hdr.Set("X-Real-IP", ip)
	}
	return h.dial("/v1/engine/control", hdr, wire.ChanControl, false)
}

// Ping sends a WebSocket ping, as an engine's keepalive does.
func (s *Socket) Ping() {
	_ = s.ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(time.Second))
}

// AuthResponse builds auth.response for a challenge.
func (m *Machine) AuthResponse(t testing.TB, ch *wire.AuthChallenge, key ed25519.PrivateKey) *wire.AuthResponse {
	t.Helper()
	c, err := protocol.DecodeBase64URL(ch.Challenge)
	if err != nil {
		t.Fatal(err)
	}
	var tok []byte
	if m.ContinuityToken != "" {
		tok, _ = protocol.DecodeBase64URL(m.ContinuityToken)
	}
	msg, err := protocol.EngineAuth{CPOrigin: Origin, MachineID: m.ID, KeyVersion: m.KeyVersion,
		Challenge: [32]byte(c), ContinuityToken: tok}.Encode()
	if err != nil {
		t.Fatal(err)
	}
	return &wire.AuthResponse{Envelope: env(), MachineID: m.ID, KeyVersion: m.KeyVersion,
		ContinuityToken: m.ContinuityToken, EngineTime: time.Now().UnixMilli(),
		Sig: protocol.EncodeBase64URL(ed25519.Sign(key, msg))}
}

// Hello is the engine's hello.
func (m *Machine) Hello() *wire.Hello {
	v := m.EngineVersion
	if v == "" {
		v = "test-engine"
	}
	proto := m.Proto
	if proto == nil {
		proto = []int{wire.Version}
	}
	return &wire.Hello{Envelope: env(), EngineVersion: v, Proto: proto, MachineID: m.ID,
		StateID: m.StateID, InventorySeq: 0, Degraded: m.Degraded, Capabilities: []wire.Capability{}}
}

// Connect runs the whole handshake in the engine's order: auth.response,
// auth.ok (token persisted), continuity.ack, hello, hello_ack.
func (m *Machine) Connect(t testing.TB, h *Harness) *Socket {
	t.Helper()
	s := h.DialControl(m.A.IP, true)
	ch := Expect[wire.AuthChallenge](t, s, 2*time.Second)
	s.Send(m.AuthResponse(t, ch, m.A.Priv))
	ok := Expect[wire.AuthOK](t, s, 2*time.Second)
	m.ContinuityToken = ok.ContinuityNext
	s.Send(&wire.ContinuityAck{Envelope: env()})
	s.Send(m.Hello())
	ack := Expect[wire.HelloAck](t, s, 2*time.Second)
	m.Negotiated = ack.Proto
	s.version.Store(int32(ack.Proto))
	return s
}

// SnapshotV2 is Snapshot from an engine at sharing's version, with its
// grants and who is attached (nil: none). It returns the grants the
// control plane revoked (policy.revoke) before its ack.
func (m *Machine) SnapshotV2(t testing.TB, s *Socket, seq uint64, grants []wire.ShareItem, attached []wire.Attachment,
	items ...wire.InventoryItem) (revoked []string) {
	t.Helper()
	if items == nil {
		items = []wire.InventoryItem{}
	}
	if grants == nil {
		grants = []wire.ShareItem{}
	}
	if attached == nil {
		attached = []wire.Attachment{}
	}
	s.Send(&wire.InventorySnapshot{Envelope: env(), StateID: m.StateID, Seq: seq, Resources: items, Grants: grants,
		AttachedBy: attached})
	deadline := time.Now().Add(2 * time.Second)
	for {
		switch v := s.Recv(time.Until(deadline)).(type) {
		case *wire.PolicyRevoke:
			revoked = append(revoked, v.Grants...)
		case *wire.LeaseExtend:
		case *wire.InventoryAck:
			if v.Seq != seq {
				t.Fatalf("ack seq %d, want %d", v.Seq, seq)
			}
			return revoked
		default:
			t.Fatalf("expected wire.InventoryAck, got %T %+v", v, v)
		}
	}
}

// Snapshot sends an inventory snapshot and waits for its ack.
func (m *Machine) Snapshot(t testing.TB, s *Socket, seq uint64, items ...wire.InventoryItem) {
	t.Helper()
	if items == nil {
		items = []wire.InventoryItem{}
	}
	s.Send(&wire.InventorySnapshot{Envelope: env(), StateID: m.StateID, Seq: seq, Resources: items})
	if a := Expect[wire.InventoryAck](t, s, 2*time.Second); a.Seq != seq {
		t.Fatalf("ack seq %d, want %d", a.Seq, seq)
	}
}

// Terminal is an inventory item for a running terminal.
func Terminal(id string) wire.InventoryItem {
	zero := 0
	return wire.InventoryItem{Ref: wire.Ref{Kind: "terminal", ID: id}, Label: "shell", CreatedAt: 1, UpdatedAt: 1,
		State: "running", Attached: &zero}
}

// Signal opens the browser's signaling socket with its cookie and Origin.
func (b *Browser) Signal() *Socket {
	b.H.T.Helper()
	s, resp, err := b.DialSignal(http.Header{"Origin": {Origin}})
	if err != nil {
		code := 0
		if resp != nil {
			code = resp.StatusCode
		}
		b.H.T.Fatalf("dial signaling: %v (%d)", err, code)
	}
	return s
}

// DialSignal dials /v1/signaling with the jar's cookies and hdr.
func (b *Browser) DialSignal(hdr http.Header) (*Socket, *http.Response, error) {
	return b.DialSignalPath("/v1/signaling", hdr)
}

// DialSignalPath dials any path as the browser would a WebSocket, naming
// the page's user in ?user= (a browser cannot set an upgrade's headers)
// unless the path names one.
func (b *Browser) DialSignalPath(path string, hdr http.Header) (*Socket, *http.Response, error) {
	if u := b.PageUser(); u != "" && !strings.Contains(path, "user=") {
		sep := "?"
		if strings.Contains(path, "?") {
			sep = "&"
		}
		path += sep + "user=" + url.QueryEscape(u)
	}
	var cookies []string
	for name, v := range b.Jar {
		cookies = append(cookies, name+"="+v)
	}
	if len(cookies) > 0 {
		hdr.Set("Cookie", strings.Join(cookies, "; "))
	}
	return b.H.dial(path, hdr, wire.ChanSignaling, true)
}

// Connections returns POST /v1/connections for a resource, from a page
// built for the session's user (GET /v1/me; signed out, a user ID the
// session check refuses before the body is read).
func (b *Browser) Connections(machineID, resource, transport string) *Response {
	b.H.T.Helper()
	user := "u_signed_out"
	if st, _, id := b.Me(); st == http.StatusOK {
		user = id
	}
	return b.ConnectionsFor(user, machineID, resource, transport)
}

// ConnectionsFor is Connections from a page built for userID, whoever
// the session's user is.
func (b *Browser) ConnectionsFor(userID, machineID, resource, transport string) *Response {
	b.H.T.Helper()
	fp := token.Random(32)
	return b.Do(http.MethodPost, "/v1/connections", map[string]string{"user_id": userID, "machine_id": machineID,
		"resource": resource, "fp_b": protocol.EncodeBase64URL(fp), "transport": transport})
}

// GuestConnection is POST /v1/connections under a share, from a page
// built for the session's user.
func (b *Browser) GuestConnection(shareID, machineID, resource, transport string) *Response {
	b.H.T.Helper()
	user := "u_signed_out"
	if st, _, id := b.Me(); st == http.StatusOK {
		user = id
	}
	fp := token.Random(32)
	return b.Do(http.MethodPost, "/v1/connections", map[string]string{"user_id": user, "machine_id": machineID,
		"resource": resource, "fp_b": protocol.EncodeBase64URL(fp), "transport": transport, "share_id": shareID})
}

// Env is a fresh envelope, for tests that build messages.
func Env() wire.Envelope { return env() }
