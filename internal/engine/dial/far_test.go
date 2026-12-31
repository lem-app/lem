// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package dial

import (
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/json"
	"errors"
	"math/big"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
	engine "github.com/lem-app/lem/internal/engine/session"
	"github.com/lem-app/lem/internal/engine/streamtype"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	origin   = "https://app.lem.test"
	nearID   = "m_laptop"
	farID    = "m_devbox"
	service  = "svc_01J0000000000000000000000E"
	accessID = "mgr_01J0000000000000000000000F"
	otherID  = "mgr_01J0000000000000000000000G"
	waitLong = 60 * time.Second
)

type fakeClock struct {
	mu     sync.Mutex
	now    time.Duration
	timers []*fakeTimer
}

type fakeTimer struct {
	at time.Duration
	f  func()
}

func (c *fakeClock) Now() time.Duration {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) AfterFunc(d time.Duration, f func()) func() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	t := &fakeTimer{at: c.now + d, f: f}
	c.timers = append(c.timers, t)
	return func() bool { return c.drop(t) }
}

func (c *fakeClock) drop(t *fakeTimer) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	i := slices.Index(c.timers, t)
	if i >= 0 {
		c.timers = slices.Delete(c.timers, i, i+1)
	}
	return i >= 0
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.now += d
	now := c.now
	due := slices.Clone(c.timers)
	c.mu.Unlock()
	for _, t := range due {
		if t.at <= now && c.drop(t) {
			t.f()
		}
	}
}

// waits is whether a timer ends within that time.
func (c *fakeClock) waits(within time.Duration) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.ContainsFunc(c.timers, func(t *fakeTimer) bool { return t.at-c.now <= within })
}

func newKey(t *testing.T) (ed25519.PrivateKey, protocol.KeyID) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	key, err := protocol.ParseMachineKey(protocol.KeyAlgEd25519, pub)
	if err != nil {
		t.Fatal(err)
	}
	return priv, key.ID()
}

func newCertificate() (webrtc.Certificate, protocol.Fingerprint, error) {
	fail := func(err error) (webrtc.Certificate, protocol.Fingerprint, error) {
		return webrtc.Certificate{}, protocol.Fingerprint{}, err
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return fail(err)
	}
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return fail(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		return fail(err)
	}
	return webrtc.CertificateFromX509(key, cert), protocol.CertificateFingerprint(der), nil
}

// near is this machine: a dialler with records of its own.
type near struct {
	t     *testing.T
	d     *Dialer
	clock *fakeClock
	key   ed25519.PrivateKey
	far   *far

	mu      sync.Mutex
	records map[string]Record
	again   time.Duration
	// In place of the making of a certificate.
	certificate func() (webrtc.Certificate, protocol.Fingerprint, error)
	// Without the library's own look at the other certificate.
	trusting bool
}

// far is the control plane and the other machine behind it, as the specification has them. The bends are
// what one of them does otherwise.
type far struct {
	n   *near
	key ed25519.PrivateKey

	in chan any

	// Bends, set before the first request.
	asked  func(m *wire.PeerConnect) (answer any) // in place of the connection
	named  func(m *wire.PeerConnection)
	offers func(m *wire.PeerOffer, restart bool)
	opens  func(c *farConn) (handled bool)
	// The certificate the offer names, where the one shown is another.
	names *protocol.Fingerprint
	label string
	mute  atomic.Bool // takes this machine's answer and does nothing

	mu    sync.Mutex
	sent  []any // by this machine
	conns []*farConn
	got   []swsp.Frame // every frame that came over a channel
}

type farConn struct {
	f      *far
	ask    *wire.PeerConnect
	cid    string
	permit string
	pc     *webrtc.PeerConnection
	dc     *webrtc.DataChannel
	fp     protocol.Fingerprint
	sess   *engine.Session
	early  []string
	set    bool
	open   chan struct{}
	pongs  chan string
}

type plainNet struct{ n *near }

func (p plainNet) Settings() webrtc.SettingEngine {
	se := webrtc.SettingEngine{}
	se.DisableCertificateFingerprintVerification(p.n.trusting)
	return se
}
func (plainNet) Refresh(<-chan struct{}) error                     { return nil }
func (plainNet) UDPAnswers([]wire.ICEServer, <-chan struct{}) bool { return true }

func newNear(t *testing.T, bend func(*near)) *near {
	t.Helper()
	n := &near{t: t, clock: &fakeClock{}, records: map[string]Record{}, again: time.Hour, certificate: newCertificate}
	n.key, _ = newKey(t)
	n.far = &far{n: n, in: make(chan any, 1024), label: "http"}
	var id protocol.KeyID
	n.far.key, id = newKey(t)
	for _, grant := range []string{accessID, otherID} {
		n.records[grant] = Record{ID: grant, Machine: farID, KeyVersion: 3, KeyID: id, Resource: service}
	}
	if bend != nil {
		bend(n)
	}
	d, err := New(Config{Origin: origin, Machine: nearID, KeyVersion: 2, Key: [32]byte(n.key.Public().(ed25519.PublicKey)),
		Sign: func(m []byte) []byte { return ed25519.Sign(n.key, m) },
		Record: func(id string) (Record, time.Duration, bool) {
			n.mu.Lock()
			defer n.mu.Unlock()
			r, ok := n.records[id]
			return r, n.again, ok
		},
		Send: func(m any) { n.far.in <- m }, Envelope: func() wire.Envelope { return wire.Envelope{} },
		Certificate: n.certificate, Network: func(bool) Network { return plainNet{n} }, Clock: n.clock, Logf: t.Logf})
	if err != nil {
		t.Fatal(err)
	}
	n.d = d
	d.Online(true)
	stop := make(chan struct{})
	gone := make(chan struct{})
	go func() {
		defer close(gone)
		for {
			select {
			case m := <-n.far.in:
				n.far.take(m)
			case <-stop:
				return
			}
		}
	}()
	t.Cleanup(func() {
		n.closes()
		close(stop)
		<-gone
		for _, c := range n.far.connections() {
			if c.pc != nil {
				_ = c.pc.Close()
			}
		}
	})
	return n
}

func (n *near) closes() {
	n.t.Helper()
	closed := make(chan struct{})
	go func() { n.d.Close(); close(closed) }()
	soon(n.t, "the dialler's close", closed)
}

func (n *near) forget(id string) {
	n.mu.Lock()
	defer n.mu.Unlock()
	delete(n.records, id)
}

func (n *near) open(id string) (*Stream, error) {
	ctx, stop := context.WithTimeout(context.Background(), waitLong)
	defer stop()
	st, err := n.d.Open(ctx, id)
	if err == nil {
		// A read or a write that would wait for good fails, and does not hang the test.
		limit := time.AfterFunc(waitLong, func() { _ = st.Close() })
		n.t.Cleanup(func() { limit.Stop() })
	}
	return st, err
}

func (n *near) opened(id string) *Stream {
	n.t.Helper()
	st, err := n.open(id)
	if err != nil {
		n.t.Fatalf("no stream: %v", err)
	}
	return st
}

func (n *near) opening(id string) <-chan error {
	done := make(chan error, 1)
	go func() {
		_, err := n.open(id)
		done <- err
	}()
	return done
}

func soon[T any](t *testing.T, what string, c <-chan T) T {
	t.Helper()
	select {
	case v := <-c:
		return v
	case <-time.After(waitLong):
		t.Fatalf("timed out waiting for %s", what)
		panic("unreachable")
	}
}

func (n *near) until(what string, is func() bool) {
	n.t.Helper()
	for end := time.Now().Add(waitLong); !is(); {
		if time.Now().After(end) {
			n.t.Fatalf("timed out waiting for %s; this machine sent %s", what, n.far.said())
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func (f *far) connections() []*farConn {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.conns)
}

func (f *far) frames() []swsp.Frame {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.got)
}

func sentOf[T any](f *far) []T {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []T
	for _, m := range f.sent {
		if v, ok := m.(T); ok {
			out = append(out, v)
		}
	}
	return out
}

func (f *far) said() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []any
	for _, m := range f.sent {
		if _, ok := m.(*wire.PeerICE); !ok {
			out = append(out, m)
		}
	}
	b, _ := json.Marshal(out)
	return string(b)
}

func (f *far) conn(cid string) *farConn {
	for _, c := range f.connections() {
		if c.cid == cid {
			return c
		}
	}
	return nil
}

func (f *far) take(m any) {
	f.mu.Lock()
	f.sent = append(f.sent, m)
	f.mu.Unlock()
	switch m := m.(type) {
	case *wire.PeerConnect:
		f.connect(m)
	case *wire.PeerAnswer:
		if c := f.conn(m.CID); c != nil && !f.mute.Load() {
			c.answered(m)
		}
	case *wire.PeerICE:
		if c := f.conn(m.CID); c != nil && !f.mute.Load() && m.Candidate != "" {
			c.candidate(m.Candidate)
		}
	case *wire.PeerRestart:
		if c := f.conn(m.CID); c != nil && f.asked == nil {
			f.n.d.Handle(&wire.PeerRestart{CID: m.CID, ICEServers: []wire.ICEServer{}})
			c.set = false
			c.offer(true)
		}
	}
}

func (f *far) connect(m *wire.PeerConnect) {
	if f.asked != nil {
		if answer := f.asked(m); answer != nil {
			f.n.d.Handle(answer)
			return
		}
	}
	t := f.n.t
	c := &farConn{f: f, ask: m, cid: newID(), permit: "h." + newID() + ".s", open: make(chan struct{}), pongs: make(chan string, 8)}
	cert, fp, err := newCertificate()
	if err != nil {
		t.Error(err)
		return
	}
	if c.fp = fp; f.names != nil {
		c.fp = *f.names
	}
	se := webrtc.SettingEngine{}
	c.pc, err = webrtc.NewAPI(webrtc.WithSettingEngine(se)).NewPeerConnection(webrtc.Configuration{Certificates: []webrtc.Certificate{cert}})
	if err != nil {
		t.Error(err)
		return
	}
	c.pc.OnICECandidate(func(i *webrtc.ICECandidate) {
		cand := ""
		if i != nil {
			cand = i.ToJSON().Candidate
		}
		f.n.d.Handle(&wire.PeerICE{CID: c.cid, Candidate: cand})
	})
	if c.dc, err = c.pc.CreateDataChannel(f.label, nil); err != nil {
		t.Error(err)
		return
	}
	c.sess = engine.New(c.dc, false, echo{})
	c.dc.OnOpen(func() {
		if f.opens != nil && f.opens(c) {
			return
		}
		c.control(map[string]any{"type": "session.hello", "cid": c.cid})
		close(c.open)
	})
	c.dc.OnMessage(func(m webrtc.DataChannelMessage) {
		fr, err := swsp.ParseFrame(m.Data)
		if err != nil {
			t.Errorf("this machine sent what is no frame: %v", err)
			return
		}
		f.mu.Lock()
		f.got = append(f.got, fr)
		f.mu.Unlock()
		var pong struct{ Type, N string }
		if fr.StreamID == 0 && json.Unmarshal(fr.Payload, &pong) == nil && pong.Type == "session.pong" {
			c.pongs <- pong.N
			return
		}
		c.sess.HandleMessage(m.Data)
	})
	f.mu.Lock()
	f.conns = append(f.conns, c)
	f.mu.Unlock()
	pc := &wire.PeerConnection{RID: m.RID, CID: c.cid, Permit: c.permit, Transport: m.Transport, ICEServers: []wire.ICEServer{},
		HostKey: wire.PeerHostKey{Alg: protocol.KeyAlgEd25519, Key: protocol.EncodeBase64URL(f.key.Public().(ed25519.PublicKey)), KeyVersion: 3}}
	if f.named != nil {
		f.named(pc)
	}
	f.n.d.Handle(pc)
	c.offer(false)
}

func (f *far) proves(c *farConn, fp protocol.Fingerprint) string {
	b, err := protocol.HostProof{CPOrigin: origin, CID: c.cid, MachineID: farID, KeyVersion: 3,
		PermitHash: protocol.PermitHash([]byte(c.permit)), HostFingerprint: fp}.Encode()
	if err != nil {
		f.n.t.Error(err)
	}
	return protocol.EncodeBase64URL(ed25519.Sign(f.key, b))
}

func (c *farConn) offer(restart bool) {
	t := c.f.n.t
	offer, err := c.pc.CreateOffer(&webrtc.OfferOptions{ICERestart: restart})
	if err != nil {
		t.Error(err)
		return
	}
	sdp := offer.SDP
	if c.f.names != nil {
		sdp = withFingerprint(sdp, *c.f.names)
	}
	m := &wire.PeerOffer{CID: c.cid, SDP: sdp, HP: c.f.proves(c, c.fp)}
	if c.f.offers != nil {
		c.f.offers(m, restart)
	}
	c.f.n.d.Handle(m)
	if err := c.pc.SetLocalDescription(offer); err != nil {
		t.Error(err)
	}
}

// answered is what the other machine does with an answer: a first one brings a proof, checked here against
// what that machine and its owner's grant say, and a restart's brings none.
func (c *farConn) answered(m *wire.PeerAnswer) {
	t := c.f.n.t
	first := c.pc.CurrentRemoteDescription() == nil
	if first != (m.Peer != nil) {
		t.Errorf("an answer's proof: %+v, the first %t", m.Peer, first)
		return
	}
	fp, err := protocol.ParseSDPFingerprint(m.SDP)
	if err != nil || fp.X5tS256() != c.ask.CNF {
		t.Errorf("the answer's certificate is not the one asked with: %v", err)
	}
	if first {
		_, id := publicKey(t, c.f.n.key)
		err := protocol.VerifyPeerProof(protocol.PeerProof{CPOrigin: origin, CID: c.cid, MachineID: farID, KeyVersion: 3,
			RequesterMachine: nearID, RequesterKeyVersion: 2, RequesterKeyAlg: protocol.KeyAlgEd25519, RequesterKeyID: id,
			PermitHash: protocol.PermitHash([]byte(c.permit)), Grant: c.ask.Grant, Resource: service, Action: protocol.ActServiceConnect,
			HostFingerprint: c.fp, RequesterFingerprint: fp}, protocol.PeerSignature(*m.Peer))
		if err != nil {
			t.Errorf("this machine's proof: %v", err)
			return
		}
	}
	if err := c.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: m.SDP}); err != nil {
		t.Error(err)
		return
	}
	c.set = true
	for _, cand := range c.early {
		c.candidate(cand)
	}
	c.early = nil
	if !first {
		// Sent on the lost path, and repeated ahead of the question.
		c.control(map[string]any{"type": "session.ping"})
		c.control(map[string]any{"type": "session.ping", "n": "AAAAAAAAAAAAAAAAAAAAAA"})
	}
}

func (c *farConn) candidate(cand string) {
	if !c.set {
		c.early = append(c.early, cand)
		return
	}
	mid, line := wire.ICEMid, uint16(wire.ICEMLineIndex)
	if err := c.pc.AddICECandidate(webrtc.ICECandidateInit{Candidate: cand, SDPMid: &mid, SDPMLineIndex: &line}); err != nil {
		c.f.n.t.Error(err)
	}
}

func (c *farConn) control(m any) {
	b, _ := json.Marshal(m)
	_ = c.dc.Send(swsp.BuildFrame(0, swsp.FlagSYN|swsp.FlagFIN, b))
}

func publicKey(t *testing.T, k ed25519.PrivateKey) (string, protocol.KeyID) {
	t.Helper()
	pub := k.Public().(ed25519.PublicKey)
	key, err := protocol.ParseMachineKey(protocol.KeyAlgEd25519, pub)
	if err != nil {
		t.Fatal(err)
	}
	return protocol.EncodeBase64URL(pub), key.ID()
}

// echo is a service behind the other machine that gives back what it is given.
type echo struct{}

func (echo) Type() string           { return "tcp" }
func (echo) OnConnect(string) error { return nil }
func (echo) OnSYN(s streamtype.Stream, syn []byte, _ bool) error {
	if string(syn) != `{"type":"tcp","resource":"`+service+`"}` {
		return errors.New("not the opening of a service: " + string(syn))
	}
	return s.WriteSYN([]byte("{}"))
}
func (echo) OnDAT(s streamtype.Stream, b []byte) error { return s.WriteDAT(b) }
func (echo) OnFIN(s streamtype.Stream, _ []byte) error { return s.WriteFIN(nil) }
