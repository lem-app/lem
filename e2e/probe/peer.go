// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package probe

import (
	"context"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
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
	"github.com/lem-app/lem/internal/protocol/devicetest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

type Signal struct {
	b  *Browser
	ws *websocket.Conn
	wm sync.Mutex

	mu     sync.Mutex
	conns  map[string]*Conn
	ops    map[string]chan *wire.BrowserOperationResult
	keys   map[string]chan *wire.BrowserSecretResult
	closed chan struct{}
	code   int // the close code, once closed
	// Cut kills this connection.
	raw *cutConn
}

// cutConn is the dead path a network change leaves: no byte crosses either
// way and neither end hears a close frame or a FIN.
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

func (b *Browser) DialSignal(hdr http.Header) (*Signal, *http.Response, error) {
	return b.DialSignalAs(b.UserID, hdr)
}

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
	s := &Signal{b: b, ws: ws, conns: map[string]*Conn{}, ops: map[string]chan *wire.BrowserOperationResult{}, keys: map[string]chan *wire.BrowserSecretResult{}, closed: make(chan struct{}), raw: raw}
	go s.read()
	go s.heartbeat()
	return s, resp, nil
}

// A browser cannot send WebSocket pings, so the dashboard sends the
// contract's heartbeat inside the CP's 90 s idle deadline.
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

func (s *Signal) Close() { _ = s.ws.Close() }

// The control plane still sees the socket open, and Closed never fires.
func (s *Signal) Cut() { s.raw.cut.Store(true) }

func (s *Signal) Closed() <-chan struct{} { return s.closed }

func (s *Signal) CloseCode() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.code
}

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
		// A trigger for the dashboard; the probe ignores it.
	case *wire.BrowserSecretResult:
		s.mu.Lock()
		ch := s.keys[m.Key]
		if ch == nil {
			ch = make(chan *wire.BrowserSecretResult, 1)
			s.keys[m.Key] = ch
		}
		s.mu.Unlock()
		select {
		case ch <- m:
		default:
		}
	case *wire.BrowserOperationResult:
		// A fast operation's results can arrive before the POST that started it
		// has returned its key.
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

// A sealed operation as the dashboard sends it, and what its reply is checked against.
type sealedOp struct {
	Body    *wire.OperationCreateRequest
	b       protocol.OpBinding
	pub     [32]byte
	km      protocol.MachineSecret
	request []byte
	to      protocol.ReplyTo
}

// OperationBody is doc as this browser sends it to machineID: sealed under the machine's secret and
// proven by this user's key. A machine whose secret the probe does not hold gets bytes it cannot
// open, so the control plane's own refusals can still be seen.
func (b *Browser) OperationBody(machineID string, doc any) *wire.OperationCreateRequest {
	return b.sealOperation(machineID, doc).Body
}

// The roster entries after the first, as a proof brings them.
func rosterCatchUp(t interface{ Fatalf(string, ...any) }, d *devicetest.Device) []string {
	var rc []string
	for _, e := range d.Chain[1:] {
		j, err := json.Marshal(e)
		if err != nil {
			t.Fatalf("roster entry: %v", err)
		}
		rc = append(rc, string(j))
	}
	return rc
}

func (b *Browser) sealOperation(machineID string, doc any) sealedOp {
	t := b.T
	t.Helper()
	raw, err := wire.Encode(wire.ChanOperation, doc)
	if err != nil {
		t.Fatalf("operation document: %v", err)
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("operation document: %v", err)
	}
	var key string
	_ = json.Unmarshal(m["key"], &key)
	// The end a dashboard that waits a minute seals in.
	if string(m["not_after"]) == "0" {
		m["not_after"] = json.RawMessage(fmt.Sprint(time.Now().Add(3 * time.Minute).UnixMilli()))
		if raw, err = json.Marshal(m); err != nil {
			t.Fatalf("operation document: %v", err)
		}
	}
	pinMu.Lock()
	pin, pinned := pins[machineID]
	sec, held := secrets[machineID]
	pinMu.Unlock()
	if !pinned || !held {
		_, _ = rand.Read(sec.km[:])
		sec.epoch = 1
	}
	ob := protocol.OpBinding{CPOrigin: b.Top.CP, MachineID: machineID, KeyVersion: max(pin.KeyVersion, 1), Epoch: sec.epoch}
	request, err := sec.km.SealRequest(ob, raw)
	if err != nil {
		t.Fatalf("sealing the operation: %v", err)
	}
	d := DeviceOf(b.Sub)
	ctr := nextCounter()
	msg, err := protocol.OpProof{OpBinding: ob, RequestHash: protocol.RequestHash(request), Device: d.ID,
		RosterSeq: d.Head.Seq, RosterHead: d.Head.Hash, Counter: ctr}.Encode()
	if err != nil {
		t.Fatalf("operation proof: %v", err)
	}
	dp, err := protocol.SignP256(rand.Reader, d.Key, msg)
	if err != nil {
		t.Fatalf("operation proof: %v", err)
	}
	return sealedOp{Body: &wire.OperationCreateRequest{MachineID: machineID, Key: key,
		Request: protocol.EncodeBase64URL(request), DK: protocol.EncodeBase64URL(d.ID[:]), DP: protocol.EncodeBase64URL(dp),
		RS: d.Head.Seq, RH: protocol.EncodeBase64URL(d.Head.Hash[:]), Ctr: ctr, RC: rosterCatchUp(t, d)},
		b: ob, pub: pin.Pub, km: sec.km, request: request, to: protocol.ReplyTo{Device: d.ID, Counter: ctr}}
}

// Secret gets the machine's secret as the dashboard does, once: it asks the machine, through the
// control plane, with a key it makes for the one request, and takes only an answer the pinned
// machine key signed for that key and this proof.
func (s *Signal) Secret(machineID string) error {
	t := s.b.T
	t.Helper()
	pinMu.Lock()
	pin, pinned := pins[machineID]
	_, held := secrets[machineID]
	pinMu.Unlock()
	if !pinned {
		return fmt.Errorf("machine %s is not linked to the probe's browser key", machineID)
	}
	if held {
		return nil
	}
	priv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return err
	}
	epk := priv.PublicKey().Bytes()
	sb := protocol.SecretBinding{CPOrigin: s.b.Top.CP, MachineID: machineID, KeyVersion: max(pin.KeyVersion, 1)}
	d := DeviceOf(s.b.Sub)
	ctr := nextCounter()
	msg, err := protocol.SecretProof{SecretBinding: sb, Key: [protocol.SecretKeyLen]byte(epk), Device: d.ID,
		RosterSeq: d.Head.Seq, RosterHead: d.Head.Hash, Counter: ctr}.Encode()
	if err != nil {
		return err
	}
	dp, err := protocol.SignP256(rand.Reader, d.Key, msg)
	if err != nil {
		return err
	}
	key := ULID()
	var created wire.SecretCreateResponse
	if st, code := s.b.API(http.MethodPost, "/v1/secrets", &wire.SecretCreateRequest{MachineID: machineID, Key: key,
		EPK: protocol.EncodeBase64URL(epk), DK: protocol.EncodeBase64URL(d.ID[:]), DP: protocol.EncodeBase64URL(dp),
		RS: d.Head.Seq, RH: protocol.EncodeBase64URL(d.Head.Hash[:]), Ctr: ctr, RC: rosterCatchUp(t, d)},
		"secret.create.response", &created); st != http.StatusAccepted {
		return fmt.Errorf("POST /v1/secrets: %d %s", st, code)
	}
	s.mu.Lock()
	ch := s.keys[key]
	if ch == nil {
		ch = make(chan *wire.BrowserSecretResult, 1)
		s.keys[key] = ch
	}
	s.mu.Unlock()
	select {
	case r := <-ch:
		sealed, e1 := protocol.DecodeBase64URL(r.Sealed)
		sig, e2 := protocol.DecodeBase64URL(r.Sig)
		if e1 != nil || e2 != nil || r.MachineID != machineID || !(protocol.SecretReply{SecretBinding: sb, Epoch: r.Epoch,
			Key: [protocol.SecretKeyLen]byte(epk), Device: d.ID, Counter: ctr, Sealed: sealed}).Verify(pin.Pub[:], sig) {
			return fmt.Errorf("machine %s: an answer it did not sign for this request", machineID)
		}
		km, err := protocol.OpenSecret(priv, sb, r.Epoch, sealed)
		if err != nil {
			return fmt.Errorf("machine %s: the signed answer does not open: %w", machineID, err)
		}
		pinMu.Lock()
		secrets[machineID] = pinnedSecret{km: km, epoch: r.Epoch}
		pinMu.Unlock()
		return nil
	case <-time.After(60 * time.Second):
		return fmt.Errorf("machine %s: no answer to the request for its secret", machineID)
	}
}

// Operation runs doc on the machine as the dashboard does, and takes only a reply the pinned
// machine key signed for this very request and proof. The reply is nil when the control plane
// refused the request (st and code say how).
func (s *Signal) Operation(machineID string, doc any) (*wire.OperationReply, int, string) {
	t := s.b.T
	t.Helper()
	if Pinned(machineID) {
		if err := s.Secret(machineID); err != nil {
			t.Fatalf("operation on %s: %v", machineID, err)
		}
	}
	op := s.b.sealOperation(machineID, doc)
	b, km, request, pub := op.b, op.km, op.request, op.pub
	var created wire.OperationCreateResponse
	st, code := s.b.API(http.MethodPost, "/v1/operations", op.Body, "operation.create.response", &created)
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
	deadline := time.After(60 * time.Second)
	for {
		select {
		case r := <-ch:
			sealed, e1 := protocol.DecodeBase64URL(r.Sealed)
			sig, e2 := protocol.DecodeBase64URL(r.Sig)
			if e1 != nil || e2 != nil || r.MachineID != machineID || !protocol.VerifySealedReply(pub[:], b, request, op.to, sealed, sig) {
				t.Errorf("operation %s: a reply the machine did not sign for this request", created.Key)
				continue
			}
			pt, err := km.OpenReply(b, request, sealed)
			if err != nil {
				t.Fatalf("operation %s: the signed reply does not open: %v", created.Key, err)
			}
			reply := &wire.OperationReply{}
			if err := wire.ValidateType("op_reply", pt); err != nil || json.Unmarshal(pt, reply) != nil {
				t.Fatalf("operation %s: reply: %v (%s)", created.Key, err, pt)
			}
			if reply.State == "succeeded" || reply.State == "failed" {
				return reply, st, ""
			}
		case <-deadline:
			t.Fatalf("operation %s: no final result", created.Key)
		}
	}
}

type ConnOpts struct {
	Transport  string // "auto" (default) or "relay"
	RelayOnly  bool   // the browser itself gathers relay candidates only
	NoVerifyHP bool   // skip the host-proof check (an attacker would)
	// ShareID makes it a guest connection under that share.
	ShareID string
}

type Conn struct {
	s        *Signal
	Machine  string
	Resource string
	CID      string
	Permit   string
	Created  wire.ConnectionCreateResponse
	PC       *webrtc.PeerConnection
	dc       *webrtc.DataChannel
	events   chan any
	fp       protocol.Fingerprint // the frame's certificate, fp_B
	fpH      protocol.Fingerprint // the host's, from the first offer

	mu         sync.Mutex
	remoteSet  bool
	pendingICE []string
	// Relay only in tiers: local candidates wait for the answer, and remote
	// ones are kept for a fallback tier's PeerConnection.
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

// A placeholder user when never signed in: the session check refuses it
// before the body is read.
func (b *Browser) CreateConnection(machineID, resource, transport string, fp protocol.Fingerprint) (int, string, wire.ConnectionCreateResponse) {
	st, p, out := b.CreateGuestConnection(machineID, resource, transport, "", fp)
	return st, p.Code, out
}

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
	return s.open(machineID, resource, created, cert, fp, o)
}

type CreateError struct {
	Status      int
	Code, Limit string
}

func (e *CreateError) Error() string {
	return fmt.Sprintf("POST /v1/connections: %d %s %s", e.Status, e.Code, e.Limit)
}

type Minted struct {
	Created  wire.ConnectionCreateResponse
	Resource string
	cert     webrtc.Certificate
	fp       protocol.Fingerprint
}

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
	return &Minted{Created: created, Resource: resource, cert: cert, fp: fp}, nil
}

func (s *Signal) OpenMinted(machineID string, m *Minted, o ConnOpts) (*Conn, error) {
	if o.Transport == "" {
		o.Transport = "auto"
	}
	return s.open(machineID, m.Resource, m.Created, m.cert, m.fp, o)
}

func (s *Signal) open(machineID, resource string, created wire.ConnectionCreateResponse, cert webrtc.Certificate, fp protocol.Fingerprint, o ConnOpts) (*Conn, error) {
	// As lem-frame.js: relay only gathers over UDP first, TCP and TLS only if
	// UDP gives no relay candidate within wire.RelayFallbackAfter.
	tiers := [][]wire.ICEServer{created.ICEServers}
	if o.Transport == "relay" {
		if first, fallback, ok := wire.RelayTiers(created.ICEServers); ok {
			tiers = [][]wire.ICEServer{first, fallback}
		}
	}
	c := &Conn{s: s, Machine: machineID, Resource: resource, CID: created.CID, Permit: created.Permit, Created: created,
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
			// The given-up PC stays open for its grace, so a late allocation on it is
			// released rather than orphaned.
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
	if err := s.Send(c.proven(answer.SDP)); err != nil {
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

func (c *Conn) signal() *Signal {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.s
}

// The machine keys this process pinned, by machine id: from the link ceremony (LinkMachine) or
// the enroll phase's pins file (LoadPins).
var (
	pinMu   sync.Mutex
	pins    = map[string]protocol.MachineKeys{}
	secrets = map[string]pinnedSecret{}
)

// The machine's secret as the machine gave it to the probe, and which one it is.
type pinnedSecret struct {
	km    protocol.MachineSecret
	epoch uint32
}

// Pin records a machine's key as a ceremony gave it.
func Pin(k protocol.MachineKeys) {
	pinMu.Lock()
	defer pinMu.Unlock()
	pins[k.MachineID] = k
}

// The probe's operation counter, shared by every user's key: never below the clock in
// milliseconds, where the run's seeded browser contexts, which hold the same keys, start theirs.
var (
	ctrMu   sync.Mutex
	lastCtr uint64
)

func nextCounter() uint64 {
	ctrMu.Lock()
	defer ctrMu.Unlock()
	lastCtr = max(lastCtr+1, uint64(time.Now().UnixMilli()))
	return lastCtr
}

// Against the pinned key only: the control plane names none.
func (c *Conn) verifyOffer(offer *wire.ConnectionOffer) (protocol.Fingerprint, error) {
	pinMu.Lock()
	pin, ok := pins[c.Machine]
	pinMu.Unlock()
	if !ok {
		return protocol.Fingerprint{}, fmt.Errorf("machine %s is not linked to the probe's browser key", c.Machine)
	}
	fpH, err := protocol.VerifyOffer(protocol.OfferCheck{
		CPOrigin: c.signal().b.Top.CP, CID: c.CID, MachineID: c.Machine, KeyVersion: pin.KeyVersion,
		Permit: c.Permit, HostKey: protocol.EncodeBase64URL(pin.Pub[:]), Proof: offer.HP, OfferSDP: offer.SDP,
		RosterSeq: offer.RS, RosterHash: offer.RH,
	})
	if err != nil {
		return protocol.Fingerprint{}, fmt.Errorf("host identity check failed: %w", err)
	}
	// As the page: a roster the offer carries is taken only when it ends at the head hp covers.
	if len(offer.RC) > 0 {
		raws := make([]json.RawMessage, len(offer.RC))
		for i, e := range offer.RC {
			raws[i] = json.RawMessage(e)
		}
		entries, err := protocol.ParseRoster(raws)
		head, herr := protocol.DecodeBase64URL(offer.RH)
		if err != nil || herr != nil || len(head) != 32 || offer.RS == nil || !protocol.ChainEndsAt(entries, *offer.RS, [32]byte(head)) {
			return protocol.Fingerprint{}, fmt.Errorf("the offer's roster does not end at the head it signed")
		}
	}
	return fpH, nil
}

// The answer with this browser's signature over the connection.
func (c *Conn) proven(answerSDP string) *wire.BrowserConnectionAnswer {
	pinMu.Lock()
	pin := pins[c.Machine]
	pinMu.Unlock()
	act := protocol.ActTerminalAttach
	if strings.HasPrefix(c.Resource, "app_") {
		act = protocol.ActAppOpen
	}
	d := DeviceOf(c.signal().b.Sub)
	ev := d.Sign(protocol.DeviceProof{
		CPOrigin: c.signal().b.Top.CP, CID: c.CID, MachineID: c.Machine, KeyVersion: max(pin.KeyVersion, 1),
		PermitHash: sha256.Sum256([]byte(c.Permit)), Resource: c.Resource, Action: act,
		HostFingerprint: c.fpH, BrowserFingerprint: c.fp, Device: d.ID,
		RosterSeq: d.Head.Seq, RosterHead: d.Head.Hash,
	})
	return &wire.BrowserConnectionAnswer{Envelope: env(), CID: c.CID, SDP: answerSDP,
		DK: protocol.EncodeBase64URL(ev.Device[:]), DP: protocol.EncodeBase64URL(ev.Signature),
		RS: ev.RosterSeq, RH: protocol.EncodeBase64URL(ev.RosterHead[:])}
}

type RestartRefused struct{ Code string }

func (e *RestartRefused) Error() string { return "restart refused: " + e.Code }

type RestartOpts struct {
	// MangleAnswer rewrites the answer; Restart returns once it is sent.
	MangleAnswer func(string) string
	// NoPong never answers the host's session.ping: Restart returns once the
	// ping came and Quiet passed with no connection.established.
	NoPong bool
	Quiet  time.Duration
}

func (c *Conn) Restart(s2 *Signal) error { return c.RestartWith(s2, RestartOpts{}) }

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
	if err := s2.Send(c.proven(asdp)); err != nil {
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

func (c *Conn) HostClosed() <-chan struct{} { return c.closedCh }

func (c *Conn) Reason() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.hostClosed
}

func (c *Conn) Dead() <-chan struct{} { return c.dead }

func (c *Conn) die() { c.deadOnce.Do(func() { close(c.dead) }) }

func (c *Conn) Close() {
	_ = c.PC.Close()
	c.die()
}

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

func (st *Stream) Reset() *swsp.StreamReset {
	st.mu.Lock()
	defer st.mu.Unlock()
	return st.reset
}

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
