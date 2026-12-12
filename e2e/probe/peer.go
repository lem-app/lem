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

package probe

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"github.com/pion/webrtc/v4"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Signal is one signaling socket (wss://<cp>/v1/signaling) of a Browser.
type Signal struct {
	b  *Browser
	ws *websocket.Conn
	wm sync.Mutex

	mu     sync.Mutex
	conns  map[string]*Conn
	ops    map[string]chan *wire.BrowserOperationResult
	closed chan struct{}
	code   int // the close code, once closed
	// raw is the socket's TCP connection, which Cut kills.
	raw *cutConn
}

// cutConn is a TCP connection that Cut turns into a dead path, as a
// network change leaves it: from then on no byte crosses either way, and
// neither end hears a close frame or a FIN. Writes vanish, reads wait
// until the connection is closed here.
type cutConn struct {
	net.Conn
	cut  atomic.Bool
	gone chan struct{}
	once sync.Once
}

func (c *cutConn) Read(p []byte) (int, error) {
	if !c.cut.Load() {
		n, err := c.Conn.Read(p)
		if !c.cut.Load() {
			return n, err
		}
	}
	<-c.gone
	return 0, net.ErrClosed
}

func (c *cutConn) Write(p []byte) (int, error) {
	if c.cut.Load() {
		return len(p), nil
	}
	return c.Conn.Write(p)
}

func (c *cutConn) Close() error {
	c.once.Do(func() { close(c.gone) })
	return c.Conn.Close()
}

// DialSignal opens the signaling socket with the page's Origin, the
// session cookie and the page's user (?user=, b.UserID); hdr overrides or
// adds headers (attacks).
func (b *Browser) DialSignal(hdr http.Header) (*Signal, *http.Response, error) {
	return b.DialSignalAs(b.UserID, hdr)
}

// DialSignalAs is DialSignal from a page built for user.
func (b *Browser) DialSignalAs(user string, hdr http.Header) (*Signal, *http.Response, error) {
	h := http.Header{"Origin": {b.Top.CP}}
	for k, v := range hdr {
		h[k] = v
	}
	var raw *cutConn
	d := websocket.Dialer{TLSClientConfig: b.Top.TLSConfig(b.T), Jar: b.Jar, HandshakeTimeout: 10 * time.Second,
		NetDialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			c, err := (&net.Dialer{}).DialContext(ctx, network, addr)
			if err != nil {
				return nil, err
			}
			raw = &cutConn{Conn: c, gone: make(chan struct{})}
			return raw, nil
		}}
	ws, resp, err := d.Dial("wss"+strings.TrimPrefix(b.Top.CP, "https")+"/v1/signaling?user="+url.QueryEscape(user), h)
	if err != nil {
		return nil, resp, err
	}
	s := &Signal{b: b, ws: ws, conns: map[string]*Conn{}, ops: map[string]chan *wire.BrowserOperationResult{}, closed: make(chan struct{}), raw: raw}
	go s.read()
	go s.heartbeat()
	return s, resp, nil
}

// heartbeat keeps the socket inside the CP's 90 s idle deadline, as the
// dashboard does: a browser cannot send WebSocket pings, so it sends the
// contract's heartbeat. Without it the socket closes, and with it the
// leases of the connections it opened stop being extended.
func (s *Signal) heartbeat() {
	t := time.NewTicker(30 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-s.closed:
			return
		case <-t.C:
			_ = s.Send(&wire.Heartbeat{Envelope: env(), TS: time.Now().UnixMilli()})
		}
	}
}

// Signal is DialSignal that must succeed.
func (b *Browser) Signal() *Signal {
	b.T.Helper()
	s, resp, err := b.DialSignal(nil)
	if err != nil {
		st := 0
		if resp != nil {
			st = resp.StatusCode
		}
		b.T.Fatalf("signaling: %v (%d)", err, st)
	}
	b.T.Cleanup(s.Close)
	return s
}

// Close closes the socket.
func (s *Signal) Close() { _ = s.ws.Close() }

// Cut kills the socket's path without closing it, as a network change
// does: no close frame, no FIN, and from now on nothing either way (no
// pong, no heartbeat). The control plane still sees it open; Closed never
// fires, as the page never hears the control plane again.
func (s *Signal) Cut() { s.raw.cut.Store(true) }

// Closed is closed when the CP closed the socket; CloseCode is its code.
func (s *Signal) Closed() <-chan struct{} { return s.closed }

func (s *Signal) CloseCode() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.code
}

// Send writes one signaling message through the contract.
func (s *Signal) Send(msg any) error {
	b, err := wire.Encode(wire.ChanSignaling, msg)
	if err != nil {
		return err
	}
	s.wm.Lock()
	defer s.wm.Unlock()
	return s.ws.WriteMessage(websocket.TextMessage, b)
}

func (s *Signal) read() {
	defer close(s.closed)
	for {
		_, raw, err := s.ws.ReadMessage()
		if err != nil {
			var ce *websocket.CloseError
			s.mu.Lock()
			if errors.As(err, &ce) {
				s.code = ce.Code
			}
			s.mu.Unlock()
			return
		}
		v, err := wire.Decode(wire.ChanSignaling, "", raw)
		if err != nil {
			s.b.T.Errorf("signaling: a message outside the contract: %v: %s", err, raw)
			continue
		}
		s.dispatch(v)
	}
}

func (s *Signal) conn(cid string) *Conn {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.conns[cid]
}

func (s *Signal) dispatch(v any) {
	switch m := v.(type) {
	case *wire.ConnectionOffer:
		if c := s.conn(m.CID); c != nil {
			c.events <- m
		}
	case *wire.ConnectionICE:
		if c := s.conn(m.CID); c != nil {
			c.addRemote(m.Candidate)
		}
	case *wire.BrowserConnectionError:
		if c := s.conn(m.CID); c != nil {
			c.events <- m
		}
	case *wire.ConnectionEstablished:
		if c := s.conn(m.CID); c != nil {
			c.events <- m
		}
	case *wire.ConnectionClosed:
		if c := s.conn(m.CID); c != nil {
			c.setHostClosed(m.Reason)
		}
	case *wire.ConnectionRestarting:
		if c := s.conn(m.CID); c != nil {
			c.events <- m
		}
	case *wire.ConnectionDisconnected:
		// The host's word that ICE went disconnected (ADR-0017): a
		// trigger for the dashboard, nothing the probe waits on.
	case *wire.BrowserOperationResult:
		// A fast operation's results can arrive before the POST that
		// started it has returned its key: keep them by key.
		s.mu.Lock()
		ch := s.ops[m.Key]
		if ch == nil {
			ch = make(chan *wire.BrowserOperationResult, 8)
			s.ops[m.Key] = ch
		}
		s.mu.Unlock()
		select {
		case ch <- m:
		default:
		}
	}
}

// Operation sends one operation document (POST /v1/operations) and waits
// for its final result on this socket.
func (s *Signal) Operation(machineID string, doc any) (*wire.BrowserOperationResult, int, string) {
	t := s.b.T
	t.Helper()
	raw, err := wire.Encode(wire.ChanOperation, doc)
	if err != nil {
		t.Fatalf("operation document: %v", err)
	}
	var created wire.OperationCreateResponse
	st, code := s.b.API(http.MethodPost, "/v1/operations", &wire.OperationCreateRequest{MachineID: machineID, Request: protocol.EncodeBase64URL(raw)},
		"operation.create.response", &created)
	if st != http.StatusAccepted {
		return nil, st, code
	}
	s.mu.Lock()
	ch := s.ops[created.Key]
	if ch == nil {
		ch = make(chan *wire.BrowserOperationResult, 8)
		s.ops[created.Key] = ch
	}
	s.mu.Unlock()
	for {
		select {
		case r := <-ch:
			if r.State == "succeeded" || r.State == "failed" {
				return r, st, ""
			}
		case <-time.After(60 * time.Second):
			t.Fatalf("operation %s: no final result", created.Key)
		}
	}
}

// ---- connections ---------------------------------------------------------------

// ConnOpts change how a connection is made, for attacks.
type ConnOpts struct {
	Transport  string // "auto" (default) or "relay"
	RelayOnly  bool   // the browser itself gathers relay candidates only
	NoVerifyHP bool   // skip the host-proof check (an attacker would)
	// ShareID makes it a guest connection under that share (ADR-0010
	// §6.4): the grantee's, to the owner's terminal.
	ShareID string
}

// Conn is one connection: what a resource frame holds (its certificate,
// the PeerConnection, SWSP) plus what the dashboard holds for it (the
// permit and cid).
type Conn struct {
	s       *Signal
	Machine string
	CID     string
	Permit  string
	Created wire.ConnectionCreateResponse
	PC      *webrtc.PeerConnection
	dc      *webrtc.DataChannel
	events  chan any
	fp      protocol.Fingerprint // the frame's certificate, fp_B
	fpH     protocol.Fingerprint // the host's, from the first offer

	mu         sync.Mutex
	remoteSet  bool
	pendingICE []string
	// Relay only in tiers (open): local candidates wait for the answer,
	// and remote ones are kept for a fallback tier's PeerConnection.
	holdICE    bool
	heldICE    []string
	remoteSeen []string
	hostClosed string
	closedCh   chan struct{}
	streams    map[uint32]*Stream
	nextID     uint32
	ctrl       chan swsp.Frame
	dead       chan struct{}
	deadOnce   sync.Once
}

// newCert is the frame's fresh certificate (ADR-0002 App. B) and its DER.
func newCert() (webrtc.Certificate, []byte, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return webrtc.Certificate{}, nil, err
	}
	serial, _ := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 127))
	tmpl := &x509.Certificate{SerialNumber: serial, Subject: pkix.Name{CommonName: "lem-probe"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return webrtc.Certificate{}, nil, err
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		return webrtc.Certificate{}, nil, err
	}
	return webrtc.CertificateFromX509(key, cert), der, nil
}

// CreateConnection is POST /v1/connections for a fresh certificate, from
// a page built for b.UserID (a placeholder when never signed in: the
// session check refuses it before the body is read).
func (b *Browser) CreateConnection(machineID, resource, transport string, fp protocol.Fingerprint) (int, string, wire.ConnectionCreateResponse) {
	st, p, out := b.CreateGuestConnection(machineID, resource, transport, "", fp)
	return st, p.Code, out
}

// CreateGuestConnection is CreateConnection under a share (shareID "": the
// owner's own connection).
func (b *Browser) CreateGuestConnection(machineID, resource, transport, shareID string, fp protocol.Fingerprint) (int, wire.Problem, wire.ConnectionCreateResponse) {
	var out wire.ConnectionCreateResponse
	user := b.UserID
	if user == "" {
		user = "u_signed_out"
	}
	st, p := b.APIProblem(http.MethodPost, "/v1/connections", &wire.ConnectionCreateRequest{
		UserID: user, MachineID: machineID, Resource: resource, FPB: fp.X5tS256(), Transport: transport, ShareID: shareID,
	}, "connection.create.response", &out)
	return st, p, out
}

// Connect opens a connection to one resource and runs it to an admitted
// SWSP session: the host proof verified (ADR-0002 §9), the answer's
// fingerprint ours, session.hello first, connect and ready.
func (s *Signal) Connect(machineID, resource string, o ConnOpts) (*Conn, error) {
	if o.Transport == "" {
		o.Transport = "auto"
	}
	cert, der, err := newCert()
	if err != nil {
		return nil, err
	}
	fp := protocol.CertificateFingerprint(der)
	st, p, created := s.b.CreateGuestConnection(machineID, resource, o.Transport, o.ShareID, fp)
	if st != http.StatusCreated {
		return nil, &CreateError{Status: st, Code: p.Code, Limit: p.Limit}
	}
	return s.open(machineID, created, cert, fp, o)
}

// CreateError is a refused POST /v1/connections; Limit names the limit a
// limit_reached hit.
type CreateError struct {
	Status      int
	Code, Limit string
}

func (e *CreateError) Error() string {
	return fmt.Sprintf("POST /v1/connections: %d %s %s", e.Status, e.Code, e.Limit)
}

// Minted is a permit requested (POST /v1/connections) for a connection
// opened later with OpenMinted, or never.
type Minted struct {
	Created wire.ConnectionCreateResponse
	cert    webrtc.Certificate
	fp      protocol.Fingerprint
}

// Mint requests a permit for a fresh certificate and opens nothing.
func (s *Signal) Mint(machineID, resource string, o ConnOpts) (*Minted, error) {
	if o.Transport == "" {
		o.Transport = "auto"
	}
	cert, der, err := newCert()
	if err != nil {
		return nil, err
	}
	fp := protocol.CertificateFingerprint(der)
	st, p, created := s.b.CreateGuestConnection(machineID, resource, o.Transport, o.ShareID, fp)
	if st != http.StatusCreated {
		return nil, &CreateError{Status: st, Code: p.Code, Limit: p.Limit}
	}
	return &Minted{Created: created, cert: cert, fp: fp}, nil
}

// OpenMinted runs a minted permit's connection, as Connect does after its
// request.
func (s *Signal) OpenMinted(machineID string, m *Minted, o ConnOpts) (*Conn, error) {
	if o.Transport == "" {
		o.Transport = "auto"
	}
	return s.open(machineID, m.Created, m.cert, m.fp, o)
}

func (s *Signal) open(machineID string, created wire.ConnectionCreateResponse, cert webrtc.Certificate, fp protocol.Fingerprint, o ConnOpts) (*Conn, error) {
	// As the resource frame does (lem-frame.js, ADR-0015 §7.7): relay only,
	// it gathers over UDP first and over TCP and TLS only if UDP gives no
	// relay candidate within wire.RelayFallbackAfter; the answer and its
	// candidates wait for the choice. tiers[0] is used at once.
	tiers := [][]wire.ICEServer{created.ICEServers}
	if o.Transport == "relay" {
		if first, fallback, ok := wire.RelayTiers(created.ICEServers); ok {
			tiers = [][]wire.ICEServer{first, fallback}
		}
	}
	c := &Conn{s: s, Machine: machineID, CID: created.CID, Permit: created.Permit, Created: created,
		events: make(chan any, 16), closedCh: make(chan struct{}), streams: map[uint32]*Stream{}, nextID: 1,
		ctrl: make(chan swsp.Frame, 64), dead: make(chan struct{}), fp: fp, holdICE: len(tiers) > 1}
	s.b.T.Cleanup(c.Close)
	opened := make(chan *webrtc.DataChannel, 1)
	gotRelay := make(chan bool, 1)
	newPC := func(servers []wire.ICEServer) (*webrtc.PeerConnection, error) {
		conf := webrtc.Configuration{Certificates: []webrtc.Certificate{cert}}
		for _, is := range servers {
			conf.ICEServers = append(conf.ICEServers, webrtc.ICEServer{URLs: is.URLs, Username: is.Username, Credential: is.Credential})
		}
		if o.RelayOnly || o.Transport == "relay" {
			conf.ICETransportPolicy = webrtc.ICETransportPolicyRelay
		}
		pc, err := webrtc.NewPeerConnection(conf)
		if err != nil {
			return nil, err
		}
		cur := func() bool { c.mu.Lock(); defer c.mu.Unlock(); return c.PC == pc }
		pc.OnDataChannel(func(dc *webrtc.DataChannel) {
			dc.OnOpen(func() { opened <- dc })
			dc.OnMessage(func(m webrtc.DataChannelMessage) { c.onFrame(m.Data) })
			dc.OnClose(c.die)
		})
		pc.OnConnectionStateChange(func(st webrtc.PeerConnectionState) {
			if cur() && (st == webrtc.PeerConnectionStateFailed || st == webrtc.PeerConnectionStateClosed) {
				c.die()
			}
		})
		pc.OnICECandidate(func(ic *webrtc.ICECandidate) {
			if !cur() {
				return
			}
			cand := ""
			if ic != nil {
				cand = ic.ToJSON().Candidate
				if !strings.HasPrefix(cand, "candidate:") {
					cand = "candidate:" + cand
				}
			}
			if ic == nil || ic.Typ == webrtc.ICECandidateTypeRelay {
				select {
				case gotRelay <- ic != nil:
				default:
				}
			}
			c.mu.Lock()
			if c.holdICE {
				c.heldICE = append(c.heldICE, cand)
				c.mu.Unlock()
				return
			}
			c.mu.Unlock()
			_ = c.signal().Send(&wire.ConnectionICE{Envelope: env(), CID: c.CID, Candidate: cand})
		})
		c.mu.Lock()
		c.PC = pc
		c.mu.Unlock()
		return pc, nil
	}
	pc, err := newPC(tiers[0])
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	s.conns[c.CID] = c
	s.mu.Unlock()
	if err := s.Send(&wire.ConnectionOpen{Envelope: env(), CID: c.CID}); err != nil {
		return nil, err
	}
	var offer *wire.ConnectionOffer
	select {
	case v := <-c.events:
		switch m := v.(type) {
		case *wire.ConnectionOffer:
			offer = m
		case *wire.BrowserConnectionError:
			return nil, fmt.Errorf("connection.error %s", m.Code)
		default:
			return nil, fmt.Errorf("unexpected %T before the offer", v)
		}
	case <-time.After(30 * time.Second):
		return nil, errors.New("no offer")
	}
	if !o.NoVerifyHP {
		fpH, err := c.verifyOffer(offer)
		if err != nil {
			return nil, err
		}
		c.fpH = fpH
	}
	if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offer.SDP}); err != nil {
		return nil, err
	}
	answer, err := pc.CreateAnswer(nil)
	if err != nil {
		return nil, err
	}
	if err := pc.SetLocalDescription(answer); err != nil {
		return nil, err
	}
	c.mu.Lock()
	c.remoteSet = true
	queued := c.pendingICE
	c.pendingICE = nil
	c.mu.Unlock()
	for _, cand := range queued {
		c.addRemote(cand)
	}
	if len(tiers) > 1 {
		got := false
		select {
		case got = <-gotRelay:
		case <-time.After(wire.RelayFallbackAfter):
		}
		if !got {
			old := pc
			c.mu.Lock()
			c.heldICE = nil
			c.mu.Unlock()
			if pc, err = newPC(tiers[1]); err != nil {
				return nil, err
			}
			// As the frame: the given-up PC stays open for its grace, so a
			// late allocation on it is released rather than orphaned.
			time.AfterFunc(10*time.Second, func() { _ = old.Close() })
			if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offer.SDP}); err != nil {
				return nil, err
			}
			if answer, err = pc.CreateAnswer(nil); err != nil {
				return nil, err
			}
			if err := pc.SetLocalDescription(answer); err != nil {
				return nil, err
			}
			c.mu.Lock()
			seen := append([]string(nil), c.remoteSeen...)
			c.mu.Unlock()
			for _, cand := range seen {
				c.addRemote(cand)
			}
		}
	}
	if got, err := protocol.ParseSDPFingerprint(answer.SDP); err != nil || !got.Equal(fp) {
		return nil, errors.New("the answer does not carry fp_B")
	}
	if err := s.Send(&wire.ConnectionAnswer{Envelope: env(), CID: c.CID, SDP: answer.SDP}); err != nil {
		return nil, err
	}
	c.mu.Lock()
	c.holdICE = false
	held := c.heldICE
	c.heldICE = nil
	c.mu.Unlock()
	for _, cand := range held {
		_ = s.Send(&wire.ConnectionICE{Envelope: env(), CID: c.CID, Candidate: cand})
	}
	established := false
	deadline := time.After(45 * time.Second)
	for c.dc == nil || !established {
		select {
		case dc := <-opened:
			c.dc = dc
		case v := <-c.events:
			switch m := v.(type) {
			case *wire.ConnectionEstablished:
				established = true
			case *wire.BrowserConnectionError:
				return nil, fmt.Errorf("connection.error %s", m.Code)
			}
		case <-deadline:
			return nil, fmt.Errorf("not established (dc %v, established %v)", c.dc != nil, established)
		}
	}
	// ADR-0002 §9 step 6: the host speaks first, with session.hello.
	f, err := c.control(15 * time.Second)
	if err != nil {
		return nil, err
	}
	var hello struct{ Type, CID string }
	if json.Unmarshal(f.Payload, &hello) != nil || hello.Type != "session.hello" || hello.CID != c.CID {
		return nil, fmt.Errorf("first frame is not session.hello for this cid: %s", f.Payload)
	}
	connect, _ := json.Marshal(map[string]any{"type": "connect", "version": swsp.SWSPVersion})
	c.send(0, swsp.FlagSYN, connect)
	for {
		f, err := c.control(15 * time.Second)
		if err != nil {
			return nil, err
		}
		var m struct{ Type string }
		_ = json.Unmarshal(f.Payload, &m)
		if m.Type == "ready" {
			return c, nil
		}
	}
}

func (c *Conn) addRemote(cand string) {
	if cand == "" {
		return
	}
	c.mu.Lock()
	if c.holdICE && !slices.Contains(c.remoteSeen, cand) {
		c.remoteSeen = append(c.remoteSeen, cand) // for a fallback tier's PeerConnection
	}
	if !c.remoteSet {
		c.pendingICE = append(c.pendingICE, cand)
		c.mu.Unlock()
		return
	}
	pc := c.PC
	c.mu.Unlock()
	mid, idx := wire.ICEMid, uint16(wire.ICEMLineIndex)
	_ = pc.AddICECandidate(webrtc.ICECandidateInit{Candidate: cand, SDPMid: &mid, SDPMLineIndex: &idx})
}

// signal is the signaling socket that holds the connection now: its
// first, or the one a restart took it back on.
func (c *Conn) signal() *Signal {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.s
}

// verifyOffer is the frame's check of an offer (ADR-0002 §9): HP over
// M_host rebuilt from the browser's own values; it returns fp_H.
func (c *Conn) verifyOffer(offer *wire.ConnectionOffer) (protocol.Fingerprint, error) {
	fpH, err := protocol.VerifyOffer(protocol.OfferCheck{
		CPOrigin: c.signal().b.Top.CP, CID: c.CID, MachineID: c.Machine, KeyVersion: c.Created.HostKey.KeyVersion,
		Permit: c.Permit, HostKey: c.Created.HostKey.Pub, Proof: offer.HP, OfferSDP: offer.SDP,
	})
	if err != nil {
		return protocol.Fingerprint{}, fmt.Errorf("host identity check failed: %w", err)
	}
	return fpH, nil
}

// RestartRefused is a restart the control plane refused: its
// connection.error code.
type RestartRefused struct{ Code string }

func (e *RestartRefused) Error() string { return "restart refused: " + e.Code }

// RestartOpts change how a restart is made, for attacks.
type RestartOpts struct {
	// MangleAnswer rewrites the restart's answer; Restart returns once it
	// is sent.
	MangleAnswer func(string) string
	// NoPong never answers the host's session.ping: Restart returns once
	// the ping came and Quiet passed with no connection.established (an
	// error if one came).
	NoPong bool
	Quiet  time.Duration
}

// Restart takes c back on s2 (ADR-0017), as the dashboard does once its
// signaling socket reopened: connection.restart, the fresh servers, the
// host's new offer (its HP verified again, fp_H unchanged), the answer
// under the same certificate, the stream-0 round trip, and
// connection.established. A refusal is a *RestartRefused.
func (c *Conn) Restart(s2 *Signal) error { return c.RestartWith(s2, RestartOpts{}) }

// RestartWith is Restart with o.
func (c *Conn) RestartWith(s2 *Signal, o RestartOpts) error {
	s2.mu.Lock()
	s2.conns[c.CID] = c
	s2.mu.Unlock()
	c.mu.Lock()
	old := c.s
	c.s = s2
	c.mu.Unlock()
	if old != s2 {
		old.mu.Lock()
		delete(old.conns, c.CID)
		old.mu.Unlock()
	}
	for len(c.events) > 0 {
		<-c.events
	}
	if err := s2.Send(&wire.BrowserConnectionRestart{Envelope: env(), CID: c.CID}); err != nil {
		return err
	}
	next := func(what string) (any, error) {
		select {
		case v := <-c.events:
			if e, ok := v.(*wire.BrowserConnectionError); ok {
				return nil, &RestartRefused{Code: e.Code}
			}
			return v, nil
		case <-c.dead:
			return nil, errors.New("connection ended before " + what)
		case <-time.After(30 * time.Second):
			return nil, errors.New("no " + what)
		}
	}
	v, err := next("connection.restarting")
	if err != nil {
		return err
	}
	rs, ok := v.(*wire.ConnectionRestarting)
	if !ok {
		return fmt.Errorf("unexpected %T before connection.restarting", v)
	}
	conf := c.PC.GetConfiguration()
	conf.ICEServers = nil
	for _, is := range rs.ICEServers {
		conf.ICEServers = append(conf.ICEServers, webrtc.ICEServer{URLs: is.URLs, Username: is.Username, Credential: is.Credential})
	}
	if err := c.PC.SetConfiguration(conf); err != nil {
		return err
	}
	c.mu.Lock()
	c.remoteSet, c.pendingICE = false, nil
	c.mu.Unlock()
	if v, err = next("the restart's offer"); err != nil {
		return err
	}
	offer, ok := v.(*wire.ConnectionOffer)
	if !ok {
		return fmt.Errorf("unexpected %T before the restart's offer", v)
	}
	fpH, err := c.verifyOffer(offer)
	if err != nil {
		return err
	}
	if !fpH.Equal(c.fpH) {
		return errors.New("the restart's offer carries another host certificate")
	}
	if err := c.PC.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offer.SDP}); err != nil {
		return err
	}
	answer, err := c.PC.CreateAnswer(nil)
	if err != nil {
		return err
	}
	if err := c.PC.SetLocalDescription(answer); err != nil {
		return err
	}
	if got, err := protocol.ParseSDPFingerprint(answer.SDP); err != nil || !got.Equal(c.fp) {
		return errors.New("the restart's answer does not carry fp_B")
	}
	c.mu.Lock()
	c.remoteSet = true
	queued := c.pendingICE
	c.pendingICE = nil
	c.mu.Unlock()
	for _, cand := range queued {
		c.addRemote(cand)
	}
	asdp := answer.SDP
	if o.MangleAnswer != nil {
		asdp = o.MangleAnswer(asdp)
	}
	if err := s2.Send(&wire.ConnectionAnswer{Envelope: env(), CID: c.CID, SDP: asdp}); err != nil {
		return err
	}
	if o.MangleAnswer != nil {
		return nil
	}
	for {
		f, err := c.control(30 * time.Second)
		if err != nil {
			return fmt.Errorf("no session.ping: %w", err)
		}
		var m struct {
			Type string `json:"type"`
			N    string `json:"n"`
		}
		if json.Unmarshal(f.Payload, &m) != nil || m.Type != "session.ping" {
			continue
		}
		if o.NoPong {
			select {
			case v := <-c.events:
				if _, ok := v.(*wire.ConnectionEstablished); ok {
					return errors.New("connection.established with no session.pong")
				}
				return fmt.Errorf("unexpected %T while the ping went unanswered", v)
			case <-time.After(o.Quiet):
				return nil
			}
		}
		pong, _ := json.Marshal(map[string]string{"type": "session.pong", "n": m.N})
		if err := c.send(0, swsp.FlagSYN|swsp.FlagFIN, pong); err != nil {
			return err
		}
		break
	}
	if v, err = next("connection.established"); err != nil {
		return err
	}
	if _, ok := v.(*wire.ConnectionEstablished); !ok {
		return fmt.Errorf("unexpected %T after the round trip", v)
	}
	return nil
}

func (c *Conn) setHostClosed(reason string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.hostClosed == "" {
		c.hostClosed = reason
		close(c.closedCh)
	}
}

// HostClosed is closed when the CP relayed connection.closed; Reason is
// its reason.
func (c *Conn) HostClosed() <-chan struct{} { return c.closedCh }

func (c *Conn) Reason() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.hostClosed
}

// Dead is closed when the data channel or the PeerConnection ended.
func (c *Conn) Dead() <-chan struct{} { return c.dead }

func (c *Conn) die() { c.deadOnce.Do(func() { close(c.dead) }) }

// Close ends the connection from the browser's side.
func (c *Conn) Close() {
	_ = c.PC.Close()
	c.die()
}

// Path is the selected candidate pair's kind, as the frame reports it in
// state.path: relay when either end is a relay candidate.
func (c *Conn) Path() (string, error) {
	pair, err := c.PC.SCTP().Transport().ICETransport().GetSelectedCandidatePair()
	if err != nil || pair == nil || pair.Local == nil || pair.Remote == nil {
		return "", fmt.Errorf("no selected pair: %v", err)
	}
	if pair.Local.Typ == webrtc.ICECandidateTypeRelay || pair.Remote.Typ == webrtc.ICECandidateTypeRelay {
		return "relay", nil
	}
	return "direct", nil
}

func (c *Conn) send(id uint32, flags uint16, payload []byte) error {
	if c.dc == nil {
		return errors.New("no data channel")
	}
	return c.dc.Send(swsp.BuildFrame(id, flags, payload))
}

// SendRaw sends one frame exactly as given (attacks).
func (c *Conn) SendRaw(id uint32, flags uint16, payload []byte) error {
	return c.send(id, flags, payload)
}

func (c *Conn) control(d time.Duration) (swsp.Frame, error) {
	select {
	case f := <-c.ctrl:
		return f, nil
	case <-c.dead:
		return swsp.Frame{}, errors.New("connection ended")
	case <-time.After(d):
		return swsp.Frame{}, errors.New("no control frame")
	}
}

func (c *Conn) onFrame(data []byte) {
	f, err := swsp.ParseFrame(data)
	if err != nil {
		return
	}
	if f.StreamID == 0 {
		var m struct {
			Type     string `json:"type"`
			StreamID uint32 `json:"stream_id"`
			MaxBytes uint64 `json:"max_bytes"`
			Code     string `json:"code"`
			Message  string `json:"message"`
		}
		_ = json.Unmarshal(f.Payload, &m)
		switch m.Type {
		case swsp.ControlWindowUpdate:
			if st := c.stream(m.StreamID); st != nil {
				st.raise(m.MaxBytes)
			}
			return
		case swsp.ControlStreamReset:
			if st := c.stream(m.StreamID); st != nil {
				st.resetBy(swsp.StreamReset{Type: m.Type, StreamID: m.StreamID, Code: m.Code, Message: m.Message})
			}
			return
		}
		select {
		case c.ctrl <- f:
		default:
		}
		return
	}
	if st := c.stream(f.StreamID); st != nil {
		st.deliver(f)
	}
}

func (c *Conn) stream(id uint32) *Stream {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.streams[id]
}

// ---- streams -------------------------------------------------------------------

// Stream is one SWSP stream with v4 flow control both ways.
type Stream struct {
	c  *Conn
	ID uint32

	frames chan swsp.Frame

	mu       sync.Mutex
	cond     *sync.Cond
	sent     uint64
	sendMax  uint64
	consumed uint64
	granted  uint64
	reset    *swsp.StreamReset
	resetCh  chan struct{}
}

// Open starts a stream with syn (JSON-encoded unless []byte).
func (c *Conn) Open(syn any, fin bool) *Stream {
	var payload []byte
	switch v := syn.(type) {
	case []byte:
		payload = v
	case string:
		payload = []byte(v)
	default:
		payload, _ = json.Marshal(v)
	}
	c.mu.Lock()
	id := c.nextID
	c.nextID += 2
	st := &Stream{c: c, ID: id, frames: make(chan swsp.Frame, 4096), sendMax: swsp.InitialStreamWindow,
		granted: swsp.InitialStreamWindow, resetCh: make(chan struct{})}
	st.cond = sync.NewCond(&st.mu)
	c.streams[id] = st
	c.mu.Unlock()
	flags := uint16(swsp.FlagSYN)
	if fin {
		flags |= swsp.FlagFIN
	}
	_ = c.send(id, flags, payload)
	return st
}

func (st *Stream) deliver(f swsp.Frame) {
	select {
	case st.frames <- f:
	default: // a reader that stopped reading; flow control keeps this bounded
	}
}

func (st *Stream) raise(max uint64) {
	st.mu.Lock()
	if max > st.sendMax {
		st.sendMax = max
	}
	st.cond.Broadcast()
	st.mu.Unlock()
}

func (st *Stream) resetBy(r swsp.StreamReset) {
	st.mu.Lock()
	if st.reset == nil {
		st.reset = &r
		close(st.resetCh)
	}
	st.cond.Broadcast()
	st.mu.Unlock()
}

// Reset is the host's stream_reset, if it sent one.
func (st *Stream) Reset() *swsp.StreamReset {
	st.mu.Lock()
	defer st.mu.Unlock()
	return st.reset
}

// Next is the next frame on the stream (consumed for flow control), or
// the host's reset, or an error after d.
func (st *Stream) Next(d time.Duration) (swsp.Frame, error) {
	select {
	case f := <-st.frames:
		st.consume(f.FlowBytes())
		return f, nil
	case <-st.resetCh:
		r := st.Reset()
		return swsp.Frame{}, &ResetError{*r}
	case <-st.c.dead:
		return swsp.Frame{}, errors.New("connection ended")
	case <-time.After(d):
		return swsp.Frame{}, errors.New("timed out")
	}
}

// ResetError is a stream the host reset.
type ResetError struct{ swsp.StreamReset }

func (e *ResetError) Error() string { return "stream reset: " + e.Code + ": " + e.Message }

func (st *Stream) consume(n uint64) {
	if n == 0 {
		return
	}
	st.mu.Lock()
	st.consumed += n
	var update uint64
	if st.granted-st.consumed < swsp.StreamWindowUpdateThreshold {
		st.granted = st.consumed + swsp.InitialStreamWindow
		update = st.granted
	}
	st.mu.Unlock()
	if update > 0 {
		b, _ := json.Marshal(swsp.WindowUpdate{Type: swsp.ControlWindowUpdate, StreamID: st.ID, MaxBytes: update})
		_ = st.c.send(0, swsp.FlagSYN, b)
	}
}

// Send sends one frame on the stream, waiting for the host's credit.
func (st *Stream) Send(flags uint16, payload []byte) error {
	n := swsp.Frame{Flags: flags, Payload: payload}.FlowBytes()
	st.mu.Lock()
	deadline := time.Now().Add(60 * time.Second)
	for st.reset == nil && st.sent+n > st.sendMax {
		if time.Now().After(deadline) {
			st.mu.Unlock()
			return errors.New("no credit")
		}
		go func() { time.Sleep(100 * time.Millisecond); st.cond.Broadcast() }()
		st.cond.Wait()
	}
	if st.reset != nil {
		st.mu.Unlock()
		return &ResetError{*st.reset}
	}
	st.sent += n
	st.mu.Unlock()
	return st.c.send(st.ID, flags, payload)
}
