// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package cptest

import (
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"fmt"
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

// A connection nobody opens is kept, and counts, until a test ages it (Hub.AgeConns), however slow the run is.
var FastTiming = live.Timing{
	Challenge: 2 * time.Second, AckDeadline: 400 * time.Millisecond, Handshake: 3 * time.Hour,
	Idle: 10 * time.Second, SessionMax: time.Hour, DuplicatePing: 400 * time.Millisecond,
	LeaseExtend: 150 * time.Millisecond, Lease: time.Second, Hello: 400 * time.Millisecond,
	AuthTotal: 3 * time.Second, ShareGrant: 1500 * time.Millisecond, ShareSweep: 100 * time.Millisecond,
	GuestOpenGrace: time.Hour, ConfirmHold: 600 * time.Millisecond,
	RestartProbe: 400 * time.Millisecond, LockPlace: 400 * time.Millisecond,
}

func WithFastTiming(s *Setup) {
	t := FastTiming
	s.Server.Timing = &t
}

type Socket struct {
	t          testing.TB
	ws         *websocket.Conn
	channel    string
	in         chan any
	paused     chan struct{}
	wmu        sync.Mutex
	mu         sync.Mutex
	code       int
	closed     chan struct{}
	frozen     atomic.Bool
	pings      atomic.Int32
	otherPongs atomic.Bool
	version    atomic.Int32
	registered chan struct{}
}

// The payload of the ping whose answer closes registered.
const registeredPing = "registered"

func (h *Harness) dial(path string, hdr http.Header, channel string, read bool) (*Socket, *http.Response, error) {
	return h.dialHost(Host, path, hdr, channel, read)
}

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
		closed: make(chan struct{}), registered: make(chan struct{})}
	var once sync.Once
	ws.SetPongHandler(func(data string) error {
		if data == registeredPing {
			once.Do(func() { close(s.registered) })
		}
		return nil
	})
	ws.SetPingHandler(func(data string) error {
		s.pings.Add(1)
		if s.frozen.Load() {
			return nil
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
	negotiated := 0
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
		if s.channel == wire.ChanControl {
			if err := wire.CheckVersion(v, negotiated); err != nil {
				s.t.Errorf("the control plane sent a message an engine refuses, and ends its session on: %v: %s", err, b)
				continue
			}
			if ack, ok := v.(*wire.HelloAck); ok {
				negotiated = ack.Proto
			}
		}
		if _, hb := v.(*wire.Heartbeat); hb {
			continue
		}
		s.in <- v
	}
}

func (s *Socket) Freeze() { s.frozen.Store(true) }

func (s *Socket) OtherPongs() { s.otherPongs.Store(true) }

func (s *Socket) Pings() int { return int(s.pings.Load()) }

func (s *Socket) Resume() { close(s.paused) }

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

func (s *Socket) SendRaw(b []byte) {
	s.wmu.Lock()
	defer s.wmu.Unlock()
	_ = s.ws.WriteMessage(websocket.TextMessage, b)
}

func (s *Socket) Recv(d time.Duration) any {
	select {
	case v := <-s.in:
		return v
	case <-time.After(d):
		return nil
	}
}

// RecvOrClose is the next message, or nil once the socket is closed and every message before that was read.
// A socket that is open and silent for a minute fails the test.
func (s *Socket) RecvOrClose() any {
	s.t.Helper()
	select {
	case v := <-s.in:
		return v
	case <-s.closed:
	case <-time.After(time.Minute):
		s.t.Fatal("the socket is open, and nothing came in a minute")
	}
	select {
	case v := <-s.in:
		return v
	default:
		return nil
	}
}

// onItsOwn is what the control plane may send between any two messages: its rounds do, and an engine's sign-in.
func onItsOwn(v any) bool {
	switch v.(type) {
	case *wire.LeaseExtend, *wire.AgentView, *wire.NetworkRoster:
		return true
	}
	return false
}

// Expect is the next message, which must be a T. What the control plane sends on its own is passed over
// unless it is a T, and so are the permits that a round revokes before it ends the session.
func Expect[T any](t testing.TB, s *Socket, d time.Duration) *T {
	t.Helper()
	return ExpectWhere(t, s, d, func(*T) bool { return true })
}

// ExpectWhere is Expect for a T that match takes: the others are passed over too.
func ExpectWhere[T any](t testing.TB, s *Socket, d time.Duration, match func(*T) bool) *T {
	t.Helper()
	var passed []string
	deadline := time.Now().Add(d)
	_, ending := any((*T)(nil)).(*wire.Disconnect)
	for {
		v := s.Recv(time.Until(deadline))
		m, ok := v.(*T)
		if ok && match(m) {
			return m
		}
		_, revoke := v.(*wire.PolicyRevoke)
		if !ok && !onItsOwn(v) && !(ending && revoke) {
			t.Fatalf("expected %T, got %T %+v, after %v", m, v, v, passed)
		}
		passed = append(passed, fmt.Sprintf("%T %+v", v, v))
	}
}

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

// -1: dropped without a close code; 0: still open.
func (s *Socket) CloseCode(d time.Duration) int {
	select {
	case <-s.closed:
	case <-time.After(d):
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.code
}

func (s *Socket) Drain() {
	for {
		select {
		case <-s.in:
		default:
			return
		}
	}
}

func (s *Socket) Close() { _ = s.ws.Close() }

// A page's answer.
func Answer(cid string) *wire.BrowserConnectionAnswer {
	return &wire.BrowserConnectionAnswer{Envelope: env(), CID: cid, SDP: "v=0\r\n"}
}

func env() wire.Envelope { return wire.Envelope{ID: token.ULID(time.Now())} }

type Machine struct {
	A               *Engine
	ID              string
	KeyVersion      uint32
	ContinuityToken string
	StateID         string
	EngineVersion   string
	// nil means every version; a helper below names an older engine.
	Proto      []int
	Negotiated int
	Degraded   string
}

// An engine that predates everything after the first version.
func (m *Machine) First() *Machine {
	m.Proto = []int{wire.Version}
	return m
}

func (m *Machine) Sharing() *Machine {
	m.Proto = []int{wire.Version, wire.VersionSharing}
	return m
}

func (m *Machine) Discovery() *Machine {
	m.Proto = []int{wire.Version, wire.VersionSharing, wire.VersionDiscovery}
	return m
}

func (m *Machine) AppSharing() *Machine {
	m.Proto = []int{wire.Version, wire.VersionSharing, wire.VersionDiscovery, wire.VersionAppSharing}
	return m
}

func (m *Machine) Restart() *Machine {
	m.Proto = []int{wire.Version, wire.VersionSharing, wire.VersionDiscovery, wire.VersionAppSharing, wire.VersionRestart}
	return m
}

func (m *Machine) Update() *Machine {
	m.Proto = []int{wire.Version, wire.VersionSharing, wire.VersionDiscovery, wire.VersionAppSharing, wire.VersionRestart,
		wire.VersionUpdate}
	return m
}

func (m *Machine) AgentView() *Machine {
	m.Update()
	m.Proto = append(m.Proto, wire.VersionAgentView)
	return m
}

func App(id string, port int) wire.InventoryItem {
	published := false
	return wire.InventoryItem{Ref: wire.Ref{Kind: "app", ID: id}, Label: "vite", CreatedAt: 1, UpdatedAt: 1,
		Upstream: &wire.Upstream{Kind: "loopback", Port: port, Family: "v4"}, Published: &published,
		Reachability: "reachable"}
}

func EnrollMachine(t testing.TB, b *Browser, a *Engine) *Machine {
	c := Enroll(t, b, a)
	return &Machine{A: a, ID: c.MachineID, KeyVersion: c.KeyVersion, ContinuityToken: c.ContinuityToken,
		StateID: token.RandomID16()}
}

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

func (h *Harness) TryControl(ip string) (*Socket, *http.Response, error) {
	hdr := http.Header{}
	if ip != "" {
		hdr.Set("X-Real-IP", ip)
	}
	return h.dial("/v1/engine/control", hdr, wire.ChanControl, false)
}

func (s *Socket) Ping() {
	_ = s.ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(time.Second))
}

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

// The newest version a Machine speaks unless a test gives it others: the last that names things in the
// clear, as Terminal and App do. An engine that seals names sends no such label.
const EngineVersion = wire.VersionLock

func (m *Machine) Hello() *wire.Hello {
	v := m.EngineVersion
	if v == "" {
		v = "test-engine"
	}
	proto := m.Proto
	if proto == nil {
		proto = []int{wire.Version, wire.VersionSealed, EngineVersion}
	}
	return &wire.Hello{Envelope: env(), EngineVersion: v, Proto: proto, MachineID: m.ID,
		StateID: m.StateID, InventorySeq: 0, Degraded: m.Degraded, Capabilities: []wire.Capability{}}
}

// Connect returns once the control plane has registered the session, or closed it. hello_ack
// goes out before that, and until then the machine is offline to a request.
func (m *Machine) Connect(t testing.TB, h *Harness) *Socket {
	t.Helper()
	s := m.Greet(t, h)
	// After hello the control plane reads this socket again, and so answers a ping, only once
	// the session is registered.
	_ = s.ws.WriteControl(websocket.PingMessage, []byte(registeredPing), time.Now().Add(time.Second))
	select {
	case <-s.registered:
	case <-s.closed:
	case <-time.After(10 * time.Second):
		t.Fatal("the control plane never registered the session")
	}
	go s.keepAlive(FastTiming.Idle/3, func() {
		_ = s.ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(time.Second))
	})
	return s
}

// keepAlive says that the other end is there, as an engine and a page do: one that is silent for
// Timing.Idle is dropped as gone.
func (s *Socket) keepAlive(every time.Duration, say func()) {
	tick := time.NewTicker(every)
	defer tick.Stop()
	for {
		select {
		case <-s.closed:
			return
		case <-tick.C:
			if !s.frozen.Load() {
				say()
			}
		}
	}
}

// Beat sends the heartbeat of an open page, as often for Timing.Idle as the dashboard's 25 s are for the product's.
func (s *Socket) Beat() {
	go s.keepAlive(FastTiming.Idle*25/90, func() {
		if b, err := wire.Encode(s.channel, &wire.Heartbeat{Envelope: Env(), TS: time.Now().UnixMilli()}); err == nil {
			s.SendRaw(b)
		}
	})
}

// Greet returns at hello_ack, for a test that holds the registration.
func (m *Machine) Greet(t testing.TB, h *Harness) *Socket {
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
		case *wire.LeaseExtend, *wire.AgentView:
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

func Terminal(id string) wire.InventoryItem {
	zero := 0
	return wire.InventoryItem{Ref: wire.Ref{Kind: "terminal", ID: id}, Label: "shell", CreatedAt: 1, UpdatedAt: 1,
		State: "running", Attached: &zero}
}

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

func (b *Browser) DialSignal(hdr http.Header) (*Socket, *http.Response, error) {
	return b.DialSignalPath("/v1/signaling", hdr)
}

// The user goes in ?user=: a browser cannot set an upgrade's headers.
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
	s, resp, err := b.H.dial(path, hdr, wire.ChanSignaling, true)
	if err == nil {
		s.Beat()
	}
	return s, resp, err
}

func (b *Browser) Connections(machineID, resource, transport string) *Response {
	b.H.T.Helper()
	user := "u_signed_out"
	if st, _, id := b.Me(); st == http.StatusOK {
		user = id
	}
	return b.ConnectionsFor(user, machineID, resource, transport)
}

func (b *Browser) ConnectionsFor(userID, machineID, resource, transport string) *Response {
	b.H.T.Helper()
	fp := token.Random(32)
	return b.Do(http.MethodPost, "/v1/connections", map[string]string{"user_id": userID, "machine_id": machineID,
		"resource": resource, "fp_b": protocol.EncodeBase64URL(fp), "transport": transport})
}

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

func Env() wire.Envelope { return env() }

func randomB64(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return protocol.EncodeBase64URL(b)
}

// A browser's operation as the control plane receives it: bytes sealed for the machine, which
// say nothing of what the operation is.
func OpBody(machineID, key string) map[string]any {
	return map[string]any{"machine_id": machineID, "key": key, "request": randomB64(protocol.OpRequestLen)}
}

func RandomB64(n int) string { return randomB64(n) }

// A browser's request for the machine's secret: its one-time key.
func SecretBody(machineID, key string) map[string]any {
	epk := append([]byte{4}, token.Random(64)...)
	return map[string]any{"machine_id": machineID, "key": key, "epk": protocol.EncodeBase64URL(epk)}
}

// The engine's one answer to request: sealed for the browser, signed by the machine.
func SealedReply(requestID string) *wire.OperationResult {
	return &wire.OperationResult{Envelope: env(), RequestID: requestID, Sealed: randomB64(protocol.OpReplyLen), Sig: randomB64(64)}
}
