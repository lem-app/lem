// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/pion/transport/v5"
	"github.com/pion/turn/v4"
	"github.com/pion/webrtc/v4"

	"github.com/lem-app/lem/internal/engine/devstate"
	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/engine/resources"
	"github.com/lem-app/lem/internal/engine/resources/agent"
	"github.com/lem-app/lem/internal/engine/resources/opener"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/engine/tlstrust"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// What this engine and a control plane that knows as much or more settle on.
var engineVersion = supportedProto[len(supportedProto)-1]

// The newest of a control plane from before machines reached each other.
const beforeMachines = wire.VersionMachines - 1

func beforeMachinesCP(cp *fakeCP) { cp.helloAckProto = beforeMachines }

const (
	trmA = "trm_01J0000000000000000000000A"
	trmB = "trm_01J0000000000000000000000B"
	appA = "app_01J0000000000000000000000C"
	appB = "app_01J0000000000000000000000D"

	testMachine = "m_test"
	waitLong    = 15 * time.Second
)

func rand16() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return protocol.EncodeBase64URL(b)
}

func rand32() []byte {
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	return b
}

type fakeClock struct {
	mu     sync.Mutex
	now    time.Duration
	timers []*fakeTimer
}

type fakeTimer struct {
	at            time.Duration
	f             func()
	stopped, done bool
}

func (c *fakeClock) Now() time.Duration {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) AfterFunc(d time.Duration, f func()) func() bool {
	c.mu.Lock()
	t := &fakeTimer{at: c.now + d, f: f}
	c.timers = append(c.timers, t)
	c.mu.Unlock()
	if d <= 0 {
		go c.fire()
	}
	return func() bool {
		c.mu.Lock()
		defer c.mu.Unlock()
		was := !t.stopped && !t.done
		t.stopped = true
		return was
	}
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.now += d
	c.mu.Unlock()
	c.fire()
}

func (c *fakeClock) fire() {
	for {
		c.mu.Lock()
		var due *fakeTimer
		for _, t := range c.timers {
			if !t.stopped && !t.done && t.at <= c.now {
				due = t
				break
			}
		}
		if due != nil {
			due.done = true
		}
		c.mu.Unlock()
		if due == nil {
			return
		}
		due.f()
	}
}

type openCall struct {
	ref  protocol.Ref
	kind string
	mode AttachMode
	cols uint16
	rows uint16
}

type fakeResources struct {
	mu            sync.Mutex
	store         *state.Store
	exists        map[protocol.Ref]bool
	opens         []openCall
	ops           []protocol.VerifiedOperation
	openErr       error
	items         []wire.InventoryItem
	seq           uint64
	stateID       string
	suffix        string
	port          int
	changed       chan struct{}
	opsDone       chan protocol.VerifiedOperation
	block         chan struct{}         // ApplyOperation waits on it when set
	answers       []wire.OperationReply // what the next operations end with, in place of a success
	up            *fakeUpstreamServer
	resizes       [][2]uint16
	terms         []*echoTerminal // every terminal opened, in order
	originErr     error           // what SetOrigins answers, as the resource side refusing hello_ack's configuration
	shares        map[string]protocol.Share
	revokedShares []string
	links         map[string]protocol.MachineGrant
	// The real lists of the machines' access, and what runs between an operation on them and its entry in the lock.
	access        atomic.Pointer[resources.Manager]
	afterAccess   func()
	beforeLink    atomic.Pointer[func()] // runs once, as the engine next looks up a service of another machine
	sharesChanged func()
	grants        []wire.ShareItem
	attached      []wire.Attachment
	lack          []string
	unread        bool          // Snapshot cannot be had
	slow          time.Duration // what Snapshot takes
	noLog         bool          // Ran knows no operation, as for those the log does not keep
	// Set, a terminal's input waits for it to close, as a terminal that takes none.
	holdInput chan struct{}
}

func newFakeResources(t *testing.T) *fakeResources {
	return &fakeResources{
		exists: map[protocol.Ref]bool{
			{Kind: protocol.KindTerminal, ID: trmA}: true,
			{Kind: protocol.KindTerminal, ID: trmB}: true,
			{Kind: protocol.KindApp, ID: appA}:      true,
		},
		stateID: rand16(),
		shares:  map[string]protocol.Share{},
		changed: make(chan struct{}, 1),
		opsDone: make(chan protocol.VerifiedOperation, 16),
		up:      newFakeUpstreamServer(t),
	}
}

func (r *fakeResources) Hello(context.Context) HelloInfo {
	r.mu.Lock()
	defer r.mu.Unlock()
	return HelloInfo{StateID: r.stateID, InventorySeq: r.seq}
}

func (r *fakeResources) Snapshot() (Inventory, bool) {
	r.mu.Lock()
	slow := r.slow
	r.mu.Unlock()
	time.Sleep(slow) // wait-ok: the fault itself, a report slow enough for what is sent beside it to overtake it
	r.mu.Lock()
	defer r.mu.Unlock()
	inv := Inventory{StateID: r.stateID, Seq: r.seq, Items: append([]wire.InventoryItem(nil), r.items...),
		Grants: append([]wire.ShareItem(nil), r.grants...), AttachedBy: append([]wire.Attachment(nil), r.attached...), TerminalsLack: r.lack}
	if r.access.Load() != nil {
		real, links, _ := r.access.Load().Inventory()
		inv.Items = append(inv.Items, real.Resources...)
		inv.AttachedBy = append(inv.AttachedBy, real.AttachedBy...)
		inv.AccessRev, inv.MachineGrants, inv.Links = real.AccessRev, real.MachineGrants, links
	}
	return inv, !r.unread
}

func (r *fakeResources) Share(id string) (protocol.Share, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	s, ok := r.shares[id]
	return s, ok
}

func (r *fakeResources) RevokeShares(ids []string, _ time.Time) error {
	r.mu.Lock()
	for _, id := range ids {
		delete(r.shares, id)
	}
	r.revokedShares = append(r.revokedShares, ids...)
	f := r.sharesChanged
	r.mu.Unlock()
	if f != nil {
		f()
	}
	return nil
}

func (r *fakeResources) OnSharesChanged(f func()) {
	if r.access.Load() != nil {
		r.access.Load().OnSharesChanged(f)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.sharesChanged = f
}

func (r *fakeResources) RefuseShares(func(string, bool) bool) {}

func (r *fakeResources) setShare(s protocol.Share) {
	r.mu.Lock()
	r.shares[s.ID] = s
	f := r.sharesChanged
	r.mu.Unlock()
	if f != nil {
		f()
	}
}

func (r *fakeResources) Changed() <-chan struct{} {
	if r.access.Load() != nil {
		return r.access.Load().Changes()
	}
	return r.changed
}

func (r *fakeResources) Exists(ref protocol.Ref) bool {
	if ref.Kind == protocol.KindService && r.access.Load() != nil {
		return r.access.Load().ResourceExists(ref)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.exists[ref]
}

func (r *fakeResources) SetOrigins(suffix string, port int) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.suffix, r.port = suffix, port
	return r.originErr
}

func (r *fakeResources) HelloAck(epoch uint64) error { return r.store.RaiseEpoch(epoch) }

func (r *fakeResources) PolicyRevoke(epoch uint64, ids []string, cpNow time.Time) error {
	return r.store.Revoke(epoch, ids, cpNow)
}

func (r *fakeResources) OpenTerminalStream(_ context.Context, l *protocol.ConnectionLease, ref protocol.Ref, mode AttachMode, cols, rows uint16, copies, _ bool) (TerminalStream, error) {
	r.mu.Lock()
	r.opens = append(r.opens, openCall{ref: ref, kind: "terminal", mode: mode, cols: cols, rows: rows})
	openErr := r.openErr
	r.mu.Unlock()
	if openErr != nil {
		return nil, openErr
	}
	// Not under r.mu: a guest lease's Grant reads the share list (Share).
	if _, live := l.Grant(); !live {
		return nil, resource.NotFound()
	}
	ts := newEchoTerminal(r)
	r.mu.Lock()
	r.terms = append(r.terms, ts)
	r.mu.Unlock()
	go func() {
		select {
		case <-l.Done():
		case <-ts.Done():
		}
		_ = ts.Close()
	}()
	return ts, nil
}

func (r *fakeResources) OpenAppStream(_ context.Context, l *protocol.ConnectionLease, ref protocol.Ref) (AppUpstream, error) {
	r.mu.Lock()
	r.opens = append(r.opens, openCall{ref: ref, kind: "app"})
	openErr := r.openErr
	r.mu.Unlock()
	if openErr != nil {
		return nil, openErr
	}
	if _, live := l.Grant(); !live {
		return nil, resource.NotFound()
	}
	return r.up.upstream(l), nil
}

func (r *fakeResources) ApplyOperation(ctx context.Context, op protocol.VerifiedOperation, version int) wire.OperationReply {
	if kind := resource.OpKind(op.Document().Kind); (kind.Links() || kind.Services()) && r.access.Load() != nil {
		out := r.access.Load().ApplyOperation(ctx, op, version).Reply()
		r.mu.Lock()
		f := r.afterAccess
		r.mu.Unlock()
		if f != nil {
			f()
		}
		return out
	}
	r.mu.Lock()
	r.ops = append(r.ops, op)
	block := r.block
	var answer *wire.OperationReply
	if len(r.answers) > 0 {
		answer, r.answers = &r.answers[0], r.answers[1:]
	}
	r.mu.Unlock()
	if block != nil {
		<-block
	}
	if answer != nil {
		r.opsDone <- op
		return *answer
	}
	doc := op.Document()
	// The real resource side re-reads the policy state here (AdmitOp step
	// 1); so does the fake, over the same store.
	g := op.Grant()
	if r.store.Revoked(g.PermitID) || g.PolicyEpoch < r.store.PolicyEpochMax() {
		r.opsDone <- op
		return wire.OperationReply{Key: doc.Key, State: "failed", Error: resource.NotFound().Wire()}
	}
	r.opsDone <- op
	return wire.OperationReply{Key: doc.Key, OpID: "op_01J0000000000000000000000E", State: "succeeded", Target: &wire.Ref{Kind: "terminal", ID: trmB}}
}

// As the operation log would: an operation this fake ran under the same key.
func (r *fakeResources) Ran(op protocol.VerifiedOperation) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return !r.noLog && (r.access.Load() != nil && r.access.Load().Ran(op)) || !r.noLog && slices.ContainsFunc(r.ops, func(o protocol.VerifiedOperation) bool { return o.Document().Key == op.Document().Key })
}

func (r *fakeResources) lastTerm() *echoTerminal {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.terms[len(r.terms)-1]
}

func (r *fakeResources) openCount() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.opens)
}

// As a view attachment it opens at 97x31.
type echoTerminal struct {
	r      *fakeResources
	out    chan []byte
	done   chan struct{}
	closed sync.Once

	sizeMu  sync.Mutex
	sink    func(cols, rows uint16)
	watched bool
}

func (e *echoTerminal) WatchSize(f func(cols, rows uint16)) (uint16, uint16) {
	e.sizeMu.Lock()
	defer e.sizeMu.Unlock()
	e.sink, e.watched = f, true
	return 97, 31
}

func (e *echoTerminal) follow(cols, rows uint16) {
	e.sizeMu.Lock()
	f := e.sink
	e.sizeMu.Unlock()
	if f != nil {
		f(cols, rows)
	}
}

func newEchoTerminal(r *fakeResources) *echoTerminal {
	return &echoTerminal{r: r, out: make(chan []byte, 64), done: make(chan struct{})}
}

func (e *echoTerminal) Read(p []byte) (int, error) {
	select {
	case b := <-e.out:
		return copy(p, b), nil
	case <-e.done:
		return 0, io.EOF
	}
}

func (e *echoTerminal) Write(p []byte) (int, error) {
	e.r.mu.Lock()
	hold := e.r.holdInput
	e.r.mu.Unlock()
	if hold != nil {
		select {
		case <-hold:
		case <-e.done:
			return 0, io.ErrClosedPipe
		}
	}
	select {
	case e.out <- append([]byte(nil), p...):
		return len(p), nil
	case <-e.done:
		return 0, io.ErrClosedPipe
	}
}

func (e *echoTerminal) Resize(c, r uint16) {
	e.r.mu.Lock()
	e.r.resizes = append(e.r.resizes, [2]uint16{c, r})
	e.r.mu.Unlock()
}

func (e *echoTerminal) Close() error          { e.closed.Do(func() { close(e.done) }); return nil }
func (e *echoTerminal) Done() <-chan struct{} { return e.done }
func (e *echoTerminal) Exit() []byte          { return []byte(`{"exit_code":0}`) }

type fakeUpstreamServer struct {
	srv     *httptest.Server
	mu      sync.Mutex
	origins []string
}

func newFakeUpstreamServer(t *testing.T) *fakeUpstreamServer {
	f := &fakeUpstreamServer{}
	up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }, Subprotocols: []string{"chat.v1"}}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		f.origins = append(f.origins, r.Header.Get("Origin"))
		f.mu.Unlock()
		switch r.URL.Path {
		case "/ws":
			c, err := up.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer c.Close()
			for {
				mt, b, err := c.ReadMessage()
				if err != nil {
					return
				}
				if string(b) == "bye" {
					_ = c.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(4001, "bye"))
					return
				}
				_ = c.WriteMessage(mt, b)
			}
		case "/echo":
			http.SetCookie(w, &http.Cookie{Name: "a", Value: "1"})
			http.SetCookie(w, &http.Cookie{Name: "b", Value: "2"})
			w.Header().Set("Connection", "close")
			_, _ = io.Copy(w, r.Body)
		default:
			_, _ = w.Write([]byte("hello " + r.URL.RequestURI()))
		}
	}))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeUpstreamServer) seen() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.origins...)
}

// Origin passes through unchanged: the real upstream's Origin rule is tested
// in internal/engine/resources.
type fakeUpstream struct {
	f    *fakeUpstreamServer
	ctx  context.Context
	stop context.CancelFunc
}

func (f *fakeUpstreamServer) upstream(l *protocol.ConnectionLease) *fakeUpstream {
	ctx, cancel := context.WithCancel(context.Background())
	u := &fakeUpstream{f: f, ctx: ctx, stop: cancel}
	go func() {
		select {
		case <-l.Done():
		case <-ctx.Done():
		}
		cancel()
	}()
	return u
}

func (u *fakeUpstream) RoundTrip(req *http.Request) (*http.Response, error) {
	out := req.Clone(req.Context())
	out.URL.Scheme, out.URL.Host, out.Host, out.RequestURI = "http", strings.TrimPrefix(u.f.srv.URL, "http://"), "", ""
	return http.DefaultTransport.RoundTrip(out)
}

func (u *fakeUpstream) DialWebSocket(ctx context.Context, path, query string, h http.Header) (*websocket.Conn, *http.Response, error) {
	hdr := http.Header{}
	var subs []string
	for k, vs := range h {
		switch strings.ToLower(k) {
		case "origin", "cookie":
			hdr[http.CanonicalHeaderKey(k)] = vs
		case "sec-websocket-protocol":
			for _, v := range vs {
				subs = append(subs, strings.Split(v, ", ")...)
			}
		}
	}
	d := websocket.Dialer{Subprotocols: subs}
	url := "ws" + strings.TrimPrefix(u.f.srv.URL, "http") + path
	if query != "" {
		url += "?" + query
	}
	c, resp, err := d.DialContext(ctx, url, hdr)
	if err == nil {
		go func() { <-u.ctx.Done(); _ = c.Close() }()
	}
	return c, resp, err
}

func (u *fakeUpstream) Done() <-chan struct{} { return u.ctx.Done() }
func (u *fakeUpstream) Close() error          { u.stop(); return nil }

type fakeCP struct {
	received [][]byte // every message of the engine's, as it came
	t        *testing.T
	srv      *httptest.Server
	origin   string
	upgrader websocket.Upgrader

	machine string
	// The control plane's side of another machine, whose sessions come in at this one's address.
	beside  *fakeCP
	kid     string
	signKey ed25519.PrivateKey
	anchor  ed25519.PublicKey
	device  ed25519.PublicKey
	owner   protocol.Principal

	mu             sync.Mutex
	cur, pending   []byte
	alerts         []string
	epoch          uint64
	serverSkew     time.Duration
	helloAckProto  int
	hello          *wire.Hello // the last hello the engine sent
	authClose      int         // close with this code instead of auth.ok
	authDisconnect int         // the disconnect message's code before that close (default authClose)
	dropAck        bool        // drop the next ack and close the socket
	onAck          func(next []byte)
	rotateAnchors  bool // a fresh anchor key and kid for every session
	dials          atomic.Int32
	dialTimes      []time.Time
	skews          []time.Duration
	closeCodes     []int
	sessions       chan *cpSession
	mintClock      func() time.Time
	beforeHelloAck func(*cpSession) // runs after hello is read, before hello_ack is sent
}

func newFakeCP(t *testing.T, device ed25519.PublicKey) *fakeCP {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	cp := &fakeCP{
		t: t, machine: testMachine, kid: "k1", signKey: priv, anchor: pub, device: device,
		cur:      rand32(),
		sessions: make(chan *cpSession, 16),
		upgrader: websocket.Upgrader{},
	}
	mux := http.NewServeMux()
	mux.HandleFunc(controlPath, cp.handle)
	cp.srv = httptest.NewTLSServer(mux)
	t.Cleanup(cp.srv.Close)
	cp.origin = cp.srv.URL
	cp.owner = protocol.Principal{Issuer: cp.origin, Subject: "u_owner", Tenant: "t_owner"}
	trustTestCA(t, cp.srv.Certificate())
	return cp
}

// second is the same control plane for another machine of the same owner.
func (cp *fakeCP) second(machine string, device ed25519.PublicKey) *fakeCP {
	return &fakeCP{t: cp.t, machine: machine, origin: cp.origin, owner: cp.owner, kid: cp.kid, signKey: cp.signKey, anchor: cp.anchor,
		device: device, cur: rand32(), sessions: make(chan *cpSession, 16)}
}

// Every httptest TLS server presents the same certificate, so one file
// trusts every fake control plane. Set once: tests that change the
// environment cannot run in parallel, and every engine reads it at each dial.
var testCA struct {
	once sync.Once
	dir  string
	cert []byte
	err  error
}

// Many tests prove something does not happen with a fixed wait; on a busy
// machine a removed control could act just after it. At one for every eight
// CPUs each test has CPUs to spare: the CPUs this process may use, which on a
// run held to a share of a large machine are fewer than the machine's.
var harnesses = make(chan struct{}, max(2, runtime.GOMAXPROCS(0)/8))

func parallel(t *testing.T) {
	t.Helper()
	t.Parallel()
	harnesses <- struct{}{}
	t.Cleanup(func() { <-harnesses })
}

// programLog is what the resource side logs, by the program's one logger: every test's lines. A
// test finds its own by their terminal, and what must never be logged in none of them. Set once:
// a test that set the logger to a writer of its own would take the lines of those beside it.
var programLog syncBuffer

func TestMain(m *testing.M) {
	if sock := os.Getenv(agentLinkEnv); sock != "" {
		agent.Link{Socket: sock}.Run(context.Background(), os.Stdin, os.Stdout)
		os.Exit(0)
	}
	if sock := os.Getenv(openEnv); sock != "" {
		if !opener.Ask(context.Background(), sock, os.Args[1]) {
			os.Exit(127)
		}
		os.Exit(0)
	}
	if sock := os.Getenv(signInEnv); sock != "" {
		os.Exit(signIn(sock, os.Args[1]))
	}
	log.SetOutput(io.MultiWriter(os.Stderr, &programLog))
	code := m.Run()
	if testCA.dir != "" {
		_ = os.RemoveAll(testCA.dir)
	}
	os.Exit(code)
}

func trustTestCA(t *testing.T, cert *x509.Certificate) {
	t.Helper()
	testCA.once.Do(func() {
		testCA.cert = cert.Raw
		dir, err := os.MkdirTemp("", "lem-host-ca-")
		if err != nil {
			testCA.err = err
			return
		}
		testCA.dir = dir
		ca := filepath.Join(dir, "ca.pem")
		if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert.Raw}), 0o600); err != nil {
			testCA.err = err
			return
		}
		testCA.err = os.Setenv(tlstrust.CAFileEnv, ca)
	})
	if testCA.err != nil {
		t.Fatalf("the test CA file: %v", testCA.err)
	}
	if !bytes.Equal(cert.Raw, testCA.cert) {
		t.Fatal("a fake control plane with another certificate than the test CA file's")
	}
}

type cpSession struct {
	cp      *fakeCP
	ws      *websocket.Conn
	wmu     sync.Mutex
	in      chan any
	closed  chan struct{}
	code    atomic.Int32 // the engine's close code
	reading atomic.Bool  // the reader goroutine owns reads
	proto   atomic.Int32 // the session's version once hello_ack is sent

	received [][]byte // under cp.mu
}

func (cp *fakeCP) handle(w http.ResponseWriter, r *http.Request) {
	ws, err := cp.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	cp.dials.Add(1)
	cp.mu.Lock()
	cp.dialTimes = append(cp.dialTimes, time.Now())
	cp.mu.Unlock()
	s := &cpSession{cp: cp, ws: ws, in: make(chan any, 4096), closed: make(chan struct{})}
	if !cp.handshake(s) {
		_ = ws.Close()
		return
	}
	s.reading.Store(true)
	go s.reader()
	s.cp.sessions <- s
}

func (s *cpSession) keep(b []byte) {
	s.cp.mu.Lock()
	defer s.cp.mu.Unlock()
	s.cp.received = append(s.cp.received, b)
	s.received = append(s.received, b)
}

func (s *cpSession) read() (any, error) {
	_ = s.ws.SetReadDeadline(time.Now().Add(waitLong))
	_, b, err := s.ws.ReadMessage()
	if err != nil {
		return nil, err
	}
	s.keep(b)
	return wire.Decode(wire.ChanControl, "", b)
}

func (cp *fakeCP) handshake(s *cpSession) bool {
	challenge := rand32()
	s.send(&wire.AuthChallenge{Envelope: env(), Challenge: protocol.EncodeBase64URL(challenge)})
	v, err := s.read()
	if err != nil {
		return false
	}
	resp, ok := v.(*wire.AuthResponse)
	if !ok {
		cp.t.Errorf("fake CP: expected auth.response, got %T", v)
		return false
	}
	cp.mu.Lock()
	other := cp.beside
	cp.mu.Unlock()
	if other != nil && resp.MachineID == other.machine {
		cp = other
		s.cp = other
	}
	tok, _ := protocol.DecodeBase64URL(resp.ContinuityToken)
	msg, _ := protocol.EngineAuth{
		CPOrigin: cp.origin, MachineID: resp.MachineID, KeyVersion: resp.KeyVersion,
		Challenge: [32]byte(challenge), ContinuityToken: tok,
	}.Encode()
	sig, _ := protocol.DecodeBase64URL(resp.Sig)
	if resp.MachineID != cp.machine || !protocol.VerifyEd25519(cp.device, msg, sig) {
		s.close(wire.CloseAuthFailed)
		return false
	}
	cp.mu.Lock()
	cp.skews = append(cp.skews, time.UnixMilli(resp.EngineTime).Sub(time.Now()))
	if cp.authClose != 0 {
		code, disc := cp.authClose, cp.authDisconnect
		cp.mu.Unlock()
		if disc == 0 {
			disc = code
		}
		s.send(&wire.Disconnect{Envelope: env(), Code: disc, Reason: "test"})
		s.close(code)
		return false
	}
	// cur and an optional pending.
	switch {
	case bytes.Equal(tok, cp.cur):
	case cp.pending != nil && bytes.Equal(tok, cp.pending):
		cp.cur = cp.pending
	default:
		cp.alerts = append(cp.alerts, "machine.clone_or_rollback")
	}
	cp.pending = rand32()
	next := cp.pending
	if cp.rotateAnchors {
		cp.anchor, cp.signKey, _ = ed25519.GenerateKey(rand.Reader)
		cp.kid = "k" + rand16()[:6]
	}
	anchors := []wire.Anchor{{Kid: cp.kid, Pub: protocol.EncodeBase64URL(cp.anchor)}}
	dropAck, onAck := cp.dropAck, cp.onAck
	cp.dropAck = false
	cp.mu.Unlock()
	s.send(&wire.AuthOK{Envelope: env(), ContinuityNext: protocol.EncodeBase64URL(next), PermitAnchors: anchors})

	v, err = s.read()
	if err != nil {
		return false
	}
	if _, ok := v.(*wire.ContinuityAck); !ok {
		cp.t.Errorf("fake CP: expected continuity.ack first, got %T", v)
		return false
	}
	if onAck != nil {
		onAck(next)
	}
	if dropAck {
		_ = s.ws.Close() // the ack is lost with the socket
		return false
	}
	cp.mu.Lock()
	cp.cur, cp.pending = next, nil
	cp.mu.Unlock()

	v, err = s.read()
	if err != nil {
		return false
	}
	hello, ok := v.(*wire.Hello)
	if !ok || hello.MachineID != cp.machine {
		cp.t.Errorf("fake CP: expected hello, got %T", v)
		return false
	}
	cp.mu.Lock()
	cp.hello = hello
	proto, skew, epoch, beforeAck := cp.helloAckProto, cp.serverSkew, cp.epoch, cp.beforeHelloAck
	cp.mu.Unlock()
	if beforeAck != nil {
		beforeAck(s)
	}
	if proto == 0 {
		proto = engineVersion
	}
	s.send(&wire.HelloAck{Envelope: env(), Proto: proto, ServerTime: time.Now().Add(skew).UnixMilli(), PolicyEpoch: epoch, OriginSuffix: "u.lem.test"})
	s.proto.Store(int32(proto))
	if !slices.Contains(hello.Proto, proto) {
		for {
			if _, err := s.read(); err != nil {
				var ce *websocket.CloseError
				if errors.As(err, &ce) {
					cp.mu.Lock()
					cp.closeCodes = append(cp.closeCodes, ce.Code)
					cp.mu.Unlock()
				}
				return false
			}
		}
	}
	return true
}

func (s *cpSession) reader() {
	defer close(s.closed)
	for {
		_ = s.ws.SetReadDeadline(time.Time{})
		_, b, err := s.ws.ReadMessage()
		if err != nil {
			var ce *websocket.CloseError
			if errors.As(err, &ce) {
				s.code.Store(int32(ce.Code))
			}
			return
		}
		s.keep(b)
		v, err := wire.Decode(wire.ChanControl, "", b)
		if err != nil {
			s.cp.t.Errorf("fake CP: the engine sent a message the contract refuses: %v: %s", err, b)
			continue
		}
		if err := wire.CheckVersion(v, int(s.proto.Load())); err != nil {
			s.cp.t.Errorf("fake CP: the engine sent a message of another version: %v: %s", err, b)
			continue
		}
		s.in <- v
	}
}

func (s *cpSession) send(msg any) {
	v := int(s.proto.Load())
	if v == 0 {
		v = wire.Version
	}
	b, err := wire.EncodeV(wire.ChanControl, v, msg)
	if err != nil {
		s.cp.t.Errorf("fake CP: encode %T: %v", msg, err)
		return
	}
	s.sendRaw(websocket.TextMessage, b)
}

func (s *cpSession) sendRaw(typ int, b []byte) {
	s.wmu.Lock()
	defer s.wmu.Unlock()
	_ = s.ws.WriteMessage(typ, b)
}

// Closing the socket at once could reset the connection and discard what the
// engine has not read yet (the close frame included).
func (s *cpSession) close(code int) { s.closeWith(code, "") }

func (s *cpSession) closeWith(code int, text string) {
	if s.proto.Load() > 0 {
		s.send(&wire.Disconnect{Envelope: env(), Code: code, Reason: "test"})
	}
	s.wmu.Lock()
	_ = s.ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, text), time.Now().Add(time.Second))
	s.wmu.Unlock()
	if s.reading.Load() {
		select { // the reader sees the reply and exits
		case <-s.closed:
		case <-time.After(2 * time.Second):
		}
	} else {
		_ = s.ws.SetReadDeadline(time.Now().Add(2 * time.Second))
		for {
			if _, _, err := s.ws.ReadMessage(); err != nil {
				break
			}
		}
	}
	_ = s.ws.Close()
}

// cpNow is the control plane's own clock, which mints permits. With the
// engine on a fake monotonic clock, CP time is whatever the engine's
// anchored estimate says (the fake clock moves CP time with it).
func (cp *fakeCP) cpNow() time.Time {
	cp.mu.Lock()
	defer cp.mu.Unlock()
	if cp.mintClock != nil {
		return cp.mintClock()
	}
	return time.Now().Add(cp.serverSkew)
}

// actionOn is the act of the owner's own connection permit for res.
func actionOn(res string) protocol.Action {
	switch {
	case res == testMachine:
		return protocol.ActSessionsList
	case strings.HasPrefix(res, "app_"):
		return protocol.ActAppOpen
	}
	return protocol.ActTerminalAttach
}

func (cp *fakeCP) connPermit(t *testing.T, fp protocol.Fingerprint, res string, mut func(*protocol.ConnectionClaims)) (permit, cid, jti string) {
	t.Helper()
	act := actionOn(res)
	cp.mu.Lock()
	epoch, kid, key := cp.epoch, cp.kid, cp.signKey
	cp.mu.Unlock()
	c := protocol.ConnectionClaims{
		PermitClaims: protocol.PermitClaims{
			Issuer: cp.origin, Audience: protocol.AudiencePrefix + cp.machine,
			Subject: cp.owner.Subject, Tenant: cp.owner.Tenant, PermitID: rand16(),
			PolicyEpoch: epoch, KeyVersion: 1, Resource: res, Action: act, Version: 1,
		},
		SessionID: rand16(), CID: rand16(), Transport: protocol.TransportAuto,
		Confirmation: protocol.Confirmation{X5tS256: fp.X5tS256()},
	}
	if mut != nil {
		mut(&c)
	}
	p, err := protocol.SignConnectionPermit(c, cp.cpNow(), kid, key)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	return p, c.CID, c.PermitID
}

// The permit to relay the sealed request: it names the machine and the bytes, never what they ask.
func (cp *fakeCP) opPermit(t *testing.T, request []byte, key string, mut func(*protocol.OperationClaims)) string {
	t.Helper()
	cp.mu.Lock()
	epoch, kid, sk := cp.epoch, cp.kid, cp.signKey
	cp.mu.Unlock()
	rqh := protocol.RequestHash(request)
	c := protocol.OperationClaims{
		PermitClaims: protocol.PermitClaims{
			Issuer: cp.origin, Audience: protocol.AudiencePrefix + cp.machine,
			Subject: cp.owner.Subject, Tenant: cp.owner.Tenant, PermitID: rand16(),
			PolicyEpoch: epoch, KeyVersion: 1, Resource: testMachine, Action: protocol.ActMachineOperate, Version: 1,
		},
		OpKey: key, RequestHash: protocol.EncodeBase64URL(rqh[:]),
	}
	if mut != nil {
		mut(&c)
	}
	p, err := protocol.SignOperationPermit(c, cp.cpNow(), kid, sk)
	if err != nil {
		t.Fatalf("mint op: %v", err)
	}
	return p
}

type harnessOpts struct {
	fakeClock   bool
	wall        func() time.Time
	hooks       hooks
	backoffMin  time.Duration
	backoffMax  time.Duration
	cp          func(*fakeCP)
	cpDir       func(*fakeCP, *devstate.Dir)
	noSession   bool // do not wait for the first session
	turn        bool
	logToStderr bool
	logTo       io.Writer // capture the engine's log (log.Logger serialises writes)
	res         func(*fakeResources)
	beside      *harness // the machine is hostID, at the same control plane as this one
	lockChanged func(what, head string, n int, done func())
	// The resource side is the real one, over a holder of its own, with these controls of
	// it taken away.
	real   bool
	faults []resources.Fault
	// With real: the engine takes agents' links (agentSock), by the account's switch.
	agents bool
	// With real: programs in the terminals may ask for a page (openSock).
	opens bool
	// Beside the fakes, the real lists of the machines' access and a service; the control session is at the version
	// that has them.
	access bool
	// Where the engine takes programs that want a service of another machine; "" for nowhere.
	connectSock string
	// With agents: the folder of the user's Claude Code; "" for none.
	claude string
}

type harness struct {
	t      *testing.T
	o      harnessOpts
	cp     *fakeCP
	res    *fakeResources
	real   *realTerminals
	clock  *fakeClock
	dir    *devstate.Dir
	key    *devstate.DeviceKey
	engine *Engine
	stop   func()

	// The engine as its resource side sees it.
	running atomic.Pointer[Engine]

	runReturned func(d time.Duration) (returned bool, err error)

	mu       sync.Mutex
	sess     *cpSession
	browsers map[string]*browser
	log      []any
	events   chan any
	turnURL  string
	carries  func(v any) // sees each message of the engine's, in order
	pcs      atomic.Int32
	srds     atomic.Int32
}

func newHarness(t *testing.T, o harnessOpts) *harness {
	t.Helper()
	if os.Geteuid() == 0 {
		t.Skip("the state directory checks need a non-root user")
	}
	dir, err := devstate.Open(filepath.Join(t.TempDir(), "lem"))
	if err != nil {
		t.Fatal(err)
	}
	key, err := devstate.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	if err := dir.SaveKey(key); err != nil {
		t.Fatal(err)
	}
	pub := key.Public()
	var cp *fakeCP
	if o.beside == nil {
		cp = newFakeCP(t, ed25519.PublicKey(pub[:]))
	} else {
		cp = o.beside.cp.second(hostID, ed25519.PublicKey(pub[:]))
		o.beside.cp.mu.Lock()
		o.beside.cp.beside = cp
		o.beside.cp.mu.Unlock()
	}
	if o.cp != nil {
		o.cp(cp)
	}
	if o.cpDir != nil {
		o.cpDir(cp, dir)
	}
	enr := &devstate.Enrollment{
		CPOrigin: cp.origin, MachineID: cp.machine, KeyVersion: 1,
		Owner:           devstate.Owner{Iss: cp.owner.Issuer, Sub: cp.owner.Subject, Ten: cp.owner.Tenant},
		PermitAnchors:   []devstate.Anchor{{Kid: cp.kid, Pub: protocol.EncodeBase64URL(cp.anchor)}},
		ContinuityToken: protocol.EncodeBase64URL(cp.cur),
	}
	if err := dir.SaveEnrollment(enr); err != nil {
		t.Fatal(err)
	}
	h := &harness{
		t: t, o: o, cp: cp, res: newFakeResources(t), dir: dir, key: key,
		browsers: map[string]*browser{}, events: make(chan any, 4096),
	}
	if o.turn {
		h.turnURL = startTURN(t)
	}
	if o.res != nil {
		o.res(h.res)
	}
	h.start()
	return h
}

func (h *harness) start() {
	t := h.t
	enr, err := h.dir.LoadEnrollment()
	if err != nil {
		t.Fatal(err)
	}
	store, opened, err := state.Open(h.dir.Path(), true, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	var res Resources = h.res
	if h.o.real {
		res = h.realResources(store, opened)
	}
	h.res.mu.Lock()
	h.res.store = store
	h.res.mu.Unlock()
	pol := store
	hk := h.o.hooks
	if h.o.access {
		h.keepAccess(store, opened)
	}
	prevPC := hk.onNewPeerConnection
	hk.onNewPeerConnection = func() {
		h.pcs.Add(1)
		if prevPC != nil {
			prevPC()
		}
	}
	prevSRD := hk.afterSetRemote
	hk.afterSetRemote = func() {
		h.srds.Add(1)
		if prevSRD != nil {
			prevSRD()
		}
	}
	cfg := Config{
		Dir: h.dir, Key: h.key, Enrollment: enr, Policy: pol, Resources: res,
		EngineVersion: "lem-test", WallClock: h.o.wall,
		BackoffMin: h.o.backoffMin, BackoffMax: h.o.backoffMax,
		hooks: hk, LockChanged: h.o.lockChanged, ConnectSocket: h.o.connectSock,
	}
	if h.o.logTo != nil {
		cfg.Logger = log.New(h.o.logTo, "", 0)
	} else if !h.o.logToStderr && os.Getenv("LEM_TEST_LOG") == "" {
		cfg.Logger = log.New(io.Discard, "", 0)
	}
	if h.o.fakeClock {
		if h.clock == nil {
			h.clock = &fakeClock{}
		}
		cfg.Clock = h.clock
		h.cp.mu.Lock()
		h.cp.mintClock = func() time.Time {
			h.mu.Lock()
			a := h.engine
			h.mu.Unlock()
			if now, ok := a.verifier.CPNow(); ok {
				return now
			}
			return time.Now()
		}
		h.cp.mu.Unlock()
	}
	if cfg.BackoffMin == 0 {
		cfg.BackoffMin, cfg.BackoffMax = 20*time.Millisecond, 100*time.Millisecond
	}
	a, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	h.mu.Lock()
	h.engine = a
	h.running.Store(a)
	h.mu.Unlock()
	ctx, cancel := context.WithCancel(context.Background())
	exited := make(chan struct{})
	var runErr error
	go func() { runErr = a.Run(ctx); close(exited) }()
	h.runReturned = func(d time.Duration) (bool, error) {
		select {
		case <-exited:
			return true, runErr
		case <-time.After(d):
			return false, nil
		}
	}
	var once sync.Once
	h.stop = func() {
		once.Do(func() {
			cancel()
			select {
			case <-exited:
			case <-time.After(waitLong):
				t.Error("engine did not stop")
			}
		})
	}
	t.Cleanup(h.stop)
	if !h.o.noSession {
		h.nextSession()
	}
}

func (h *harness) restart() {
	h.stop()
	h.start()
}

func (h *harness) nextSession() *cpSession {
	h.t.Helper()
	select {
	case s := <-h.cp.sessions:
		h.mu.Lock()
		h.sess = s
		h.mu.Unlock()
		go h.pump(s)
		return s
	case <-time.After(waitLong):
		h.t.Fatal("no control session")
		return nil
	}
}

func (h *harness) pump(s *cpSession) {
	for {
		select {
		case v := <-s.in:
			h.mu.Lock()
			h.log = append(h.log, v)
			carries := h.carries
			var b *browser
			switch m := v.(type) {
			case *wire.ConnectionOffer:
				b = h.browsers[m.CID]
			case *wire.ConnectionICE:
				b = h.browsers[m.CID]
			}
			h.mu.Unlock()
			if carries != nil {
				carries(v)
			}
			if b != nil {
				switch m := v.(type) {
				case *wire.ConnectionOffer:
					// A restart's offer: the candidates that
					// follow it wait for it, as the first offer's do.
					b.mu.Lock()
					b.remoteSet = false
					b.mu.Unlock()
					go b.onOffer(m)
				case *wire.ConnectionICE:
					b.onRemoteICE(m)
				}
			}
			h.events <- v
		case <-s.closed:
			for {
				select {
				case v := <-s.in:
					h.mu.Lock()
					h.log = append(h.log, v)
					h.mu.Unlock()
					h.events <- v
				default:
					return
				}
			}
		}
	}
}

func (h *harness) session() *cpSession {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.sess
}

// expect waits for an engine message satisfying match; others are skipped.
func (h *harness) expect(match func(any) bool, what string) any {
	h.t.Helper()
	deadline := time.After(waitLong)
	for {
		select {
		case v := <-h.events:
			if match(v) {
				return v
			}
		case <-deadline:
			h.mu.Lock()
			var seen []string
			for _, v := range h.log {
				seen = append(seen, fmt.Sprintf("%T", v))
			}
			var errs []string
			for cid, b := range h.browsers {
				select {
				case err := <-b.verifyErr:
					errs = append(errs, cid+": "+err.Error())
				default:
				}
			}
			h.mu.Unlock()
			h.t.Fatalf("timed out waiting for %s; engine sent %v; browser errors %v", what, seen, errs)
			return nil
		}
	}
}

// Polls the log; unlike expect, it consumes no events.
func (h *harness) find(match func(any) bool, what string) any {
	h.t.Helper()
	deadline := time.Now().Add(waitLong)
	for time.Now().Before(deadline) {
		h.mu.Lock()
		for _, v := range h.log {
			if match(v) {
				h.mu.Unlock()
				return v
			}
		}
		h.mu.Unlock()
		time.Sleep(10 * time.Millisecond)
	}
	h.t.Fatalf("timed out waiting for %s", what)
	return nil
}

func (h *harness) expectConnError(cid string) *wire.EngineConnectionError {
	h.t.Helper()
	return h.find(func(v any) bool {
		m, ok := v.(*wire.EngineConnectionError)
		return ok && m.CID == cid
	}, "connection.error for "+cid).(*wire.EngineConnectionError)
}

func (h *harness) expectClosed(cid string) *wire.ConnectionClosed {
	h.t.Helper()
	return h.find(func(v any) bool {
		m, ok := v.(*wire.ConnectionClosed)
		return ok && m.CID == cid
	}, "connection.closed for "+cid).(*wire.ConnectionClosed)
}

func (h *harness) waitClosed(cid string) string {
	h.t.Helper()
	deadline := time.Now().Add(waitLong)
	for time.Now().Before(deadline) {
		for _, s := range h.sent(cid) {
			if strings.HasPrefix(s, "closed:") || strings.HasPrefix(s, "error:") {
				return s
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	h.t.Fatalf("%s never closed: %v", cid, h.sent(cid))
	return ""
}

func (h *harness) expectEstablished(cid string) {
	h.t.Helper()
	h.find(func(v any) bool {
		m, ok := v.(*wire.ConnectionEstablished)
		return ok && m.CID == cid
	}, "connection.established for "+cid)
}

func (h *harness) sent(cid string) []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	var out []string
	for _, v := range h.log {
		switch m := v.(type) {
		case *wire.ConnectionOffer:
			if m.CID == cid {
				out = append(out, "offer")
			}
		case *wire.ConnectionICE:
			if m.CID == cid {
				out = append(out, "ice")
			}
		case *wire.ConnectionEstablished:
			if m.CID == cid {
				out = append(out, "established")
			}
		case *wire.EngineConnectionError:
			if m.CID == cid {
				out = append(out, "error:"+m.Reason)
			}
		case *wire.ConnectionClosed:
			if m.CID == cid {
				out = append(out, "closed:"+m.Reason)
			}
		}
	}
	return out
}

func (h *harness) request(cid, permit, transport string, ice []wire.ICEServer) {
	if ice == nil {
		ice = []wire.ICEServer{}
	}
	h.session().send(&wire.ConnectionRequest{Envelope: env(), CID: cid, Permit: permit, Transport: transport, ICEServers: ice})
}

type browserOpts struct {
	res             string
	transport       string // the unsigned request's transport
	permitMut       func(*protocol.ConnectionClaims)
	permitFP        *protocol.Fingerprint // cnf other than this browser's certificate
	mangleAnswer    func(string) string   // signaling rewrites the answer
	mangleOffer     func(string) string   // signaling rewrites the offer
	onOpen          func(b *browser)      // runs at data channel open, before anything else
	ice             []wire.ICEServer      // given to the host in connection.request
	browserICE      []webrtc.ICEServer    // the browser's own
	noAnswer        bool                  // never answer
	relayOnly       bool                  // the browser gathers relay only
	mangleCandidate func(string) string
	last            chan struct{} // the end of the browser's candidates waits for this, each round
	net             transport.Net // the browser's sockets
	// What the browser shows for Lock with its answer to this offer.
	lock func(b *browser, offerSDP string) string
	// It is a machine, and proves so. Below the version for machines no message carries the proof: the
	// answer then goes to the engine and not over the control channel.
	peer func(b *browser, offerSDP string) *protocol.PeerSignature
}

type browser struct {
	h       *harness
	o       browserOpts
	cid     string
	jti     string
	permit  string
	certDER []byte
	fp      protocol.Fingerprint
	pc      *webrtc.PeerConnection

	mu        sync.Mutex
	remoteSet bool
	pending   []string
	dc        *webrtc.DataChannel
	frames    chan swsp.Frame
	seen      []swsp.Frame // every frame next returned, in order
	opened    chan struct{}
	verifyErr chan error
	answered  chan struct{}
	// answers counts the answers sent; the first closes answered. A
	// restart answers again.
	answers int
}

func (h *harness) newBrowser(o browserOpts) *browser {
	t := h.t
	t.Helper()
	if o.res == "" {
		o.res = trmA
	}
	cert, der := mustCert(t)
	b := &browser{
		h: h, o: o, certDER: der, fp: protocol.CertificateFingerprint(der),
		frames: make(chan swsp.Frame, 256), opened: make(chan struct{}),
		verifyErr: make(chan error, 1), answered: make(chan struct{}),
	}
	conf := webrtc.Configuration{Certificates: []webrtc.Certificate{cert}, ICEServers: o.browserICE}
	if o.relayOnly {
		conf.ICETransportPolicy = webrtc.ICETransportPolicyRelay
	}
	se := webrtc.SettingEngine{}
	se.SetNet(o.net)
	pc, err := webrtc.NewAPI(webrtc.WithSettingEngine(se)).NewPeerConnection(conf)
	if err != nil {
		t.Fatal(err)
	}
	b.pc = pc
	t.Cleanup(func() { _ = pc.Close() })
	pc.OnICECandidate(func(c *webrtc.ICECandidate) {
		cand := ""
		if c != nil {
			cand = c.ToJSON().Candidate
			if o.mangleCandidate != nil {
				cand = o.mangleCandidate(cand)
			}
		} else if o.last != nil {
			// The library can call this from inside SetLocalDescription, whose answer must not wait.
			go func() {
				select {
				case <-o.last:
					h.session().send(&wire.ConnectionICE{Envelope: env(), CID: b.cid})
				case <-t.Context().Done():
				}
			}()
			return
		}
		h.session().send(&wire.ConnectionICE{Envelope: env(), CID: b.cid, Candidate: cand})
	})
	pc.OnDataChannel(func(dc *webrtc.DataChannel) {
		b.mu.Lock()
		b.dc = dc
		b.mu.Unlock()
		dc.OnOpen(func() {
			if o.onOpen != nil {
				o.onOpen(b)
			}
			close(b.opened)
		})
		dc.OnMessage(func(m webrtc.DataChannelMessage) {
			if f, err := swsp.ParseFrame(m.Data); err == nil {
				b.frames <- f
			}
		})
	})
	fp := b.fp
	if o.permitFP != nil {
		fp = *o.permitFP
	}
	b.permit, b.cid, b.jti = h.cp.connPermit(t, fp, o.res, o.permitMut)
	h.mu.Lock()
	h.browsers[b.cid] = b
	h.mu.Unlock()
	ice := o.ice
	if h.turnURL != "" && ice == nil {
		ice = []wire.ICEServer{{URLs: []string{h.turnURL}, Username: "lem", Credential: "lempass"}}
	}
	h.request(b.cid, b.permit, o.transport, ice)
	return b
}

func mustCert(t *testing.T) (webrtc.Certificate, []byte) {
	t.Helper()
	cert, der, err := newCertificateDER()
	if err != nil {
		t.Fatal(err)
	}
	return cert, der
}

// HP is verified over M_host built from the browser's own values before
// setRemoteDescription.
func (b *browser) onOffer(m *wire.ConnectionOffer) {
	h := b.h
	sdp := m.SDP
	if b.o.mangleOffer != nil {
		sdp = b.o.mangleOffer(sdp)
	}
	pub := h.key.Public()
	if _, err := protocol.VerifyOffer(protocol.OfferCheck{
		CPOrigin: h.cp.origin, CID: b.cid, MachineID: testMachine, KeyVersion: 1,
		Permit: b.permit, HostKey: protocol.EncodeBase64URL(pub[:]), Proof: m.HP, OfferSDP: sdp,
	}); err != nil {
		b.verifyErr <- err
		return
	}
	if b.o.noAnswer {
		return
	}
	b.answer(sdp)
}

// For noAnswer browsers a test calls it itself, late.
func (b *browser) answer(sdp string) {
	h := b.h
	if err := b.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: sdp}); err != nil {
		b.verifyErr <- err
		return
	}
	answer, err := b.pc.CreateAnswer(nil)
	if err != nil {
		b.verifyErr <- err
		return
	}
	if err := b.pc.SetLocalDescription(answer); err != nil {
		b.verifyErr <- err
		return
	}
	b.mu.Lock()
	b.remoteSet = true
	queued := b.pending
	b.pending = nil
	b.mu.Unlock()
	for _, c := range queued {
		b.addICE(c)
	}
	asdp := answer.SDP
	if b.o.mangleAnswer != nil {
		asdp = b.o.mangleAnswer(asdp)
	}
	shown := ""
	if b.o.lock != nil {
		shown = b.o.lock(b, sdp)
	}
	m := &wire.ConnectionAnswer{Envelope: env(), CID: b.cid, SDP: asdp, Lock: shown}
	var proof *protocol.PeerSignature
	if b.o.peer != nil {
		proof = b.o.peer(b, sdp)
	}
	switch {
	case proof != nil && h.session().proto.Load() < wire.VersionMachines:
		h.engine.onAnswer(m, proof)
	default:
		if proof != nil {
			m.Peer = &wire.PeerSignature{Alg: proof.Alg, Key: proof.Key, Sig: proof.Sig}
		}
		h.session().send(m)
	}
	b.mu.Lock()
	b.answers++
	first := b.answers == 1
	b.mu.Unlock()
	if first {
		close(b.answered)
	}
}

func (b *browser) onRemoteICE(m *wire.ConnectionICE) {
	if m.Candidate == "" {
		return
	}
	b.mu.Lock()
	if !b.remoteSet {
		b.pending = append(b.pending, m.Candidate)
		b.mu.Unlock()
		return
	}
	b.mu.Unlock()
	b.addICE(m.Candidate)
}

func (b *browser) addICE(c string) {
	mid, idx := wire.ICEMid, uint16(0)
	_ = b.pc.AddICECandidate(webrtc.ICECandidateInit{Candidate: c, SDPMid: &mid, SDPMLineIndex: &idx})
}

func (b *browser) waitOpen() {
	b.h.t.Helper()
	select {
	case <-b.opened:
	case err := <-b.verifyErr:
		b.h.t.Fatalf("browser: %v", err)
	case <-time.After(waitLong):
		b.h.t.Fatal("data channel did not open")
	}
}

func (b *browser) send(stream uint32, flags uint16, payload []byte) {
	b.mu.Lock()
	dc := b.dc
	b.mu.Unlock()
	if err := dc.Send(swsp.BuildFrame(stream, flags, payload)); err != nil {
		b.h.t.Errorf("browser send: %v", err)
	}
}

func (b *browser) next() swsp.Frame {
	b.h.t.Helper()
	select {
	case f := <-b.frames:
		b.mu.Lock()
		b.seen = append(b.seen, f)
		b.mu.Unlock()
		return f
	case <-time.After(waitLong):
		b.h.t.Fatal("no frame from the host")
		return swsp.Frame{}
	}
}

func controlType(f swsp.Frame) string {
	var m struct {
		Type string `json:"type"`
	}
	_ = json.Unmarshal(f.Payload, &m)
	return m.Type
}

func (b *browser) handshake() {
	t := b.h.t
	t.Helper()
	b.waitOpen()
	f := b.next()
	var hello struct {
		Type string `json:"type"`
		CID  string `json:"cid"`
	}
	if f.StreamID != 0 || json.Unmarshal(f.Payload, &hello) != nil || hello.Type != "session.hello" || hello.CID != b.cid {
		t.Fatalf("first frame is not session.hello for %s: stream %d %s", b.cid, f.StreamID, f.Payload)
	}
	b.connect()
	if f := b.next(); f.StreamID != 0 || controlType(f) != "ready" {
		t.Fatalf("expected ready, got %s", f.Payload)
	}
}

func (b *browser) connect() {
	connect, _ := json.Marshal(map[string]any{"type": "connect", "version": swsp.SWSPVersion})
	b.send(0, swsp.FlagSYN, connect)
}

func (b *browser) open(stream uint32, syn string) (resp swsp.Frame, reset *swsp.StreamReset) {
	b.h.t.Helper()
	b.send(stream, swsp.FlagSYN, []byte(syn))
	for {
		f := b.next()
		if f.StreamID == stream {
			return f, nil
		}
		if f.StreamID == 0 && controlType(f) == swsp.ControlStreamReset {
			var r swsp.StreamReset
			_ = json.Unmarshal(f.Payload, &r)
			if r.StreamID == stream {
				return f, &r
			}
		}
	}
}

func terminalSYN(res string) string {
	return fmt.Sprintf(`{"type":"terminal","resource":%q,"mode":"control","cols":80,"rows":24}`, res)
}

func (h *harness) establish(o browserOpts) *browser {
	h.t.Helper()
	b := h.newBrowser(o)
	h.expectEstablished(b.cid)
	b.handshake()
	return b
}

// User lem, password lempass.
func startTURN(t *testing.T) string {
	t.Helper()
	udp, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv, err := turn.NewServer(turn.ServerConfig{
		Realm: "lem.test",
		AuthHandler: func(u, realm string, _ net.Addr) ([]byte, bool) {
			if u == "lem" {
				return turn.GenerateAuthKey("lem", realm, "lempass"), true
			}
			return nil, false
		},
		PacketConnConfigs: []turn.PacketConnConfig{{
			PacketConn: udp,
			RelayAddressGenerator: &turn.RelayAddressGeneratorStatic{
				RelayAddress: net.ParseIP("127.0.0.1"), Address: "127.0.0.1",
			},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = srv.Close() })
	return fmt.Sprintf("turn:127.0.0.1:%d?transport=udp", udp.LocalAddr().(*net.UDPAddr).Port)
}

func (b *browser) nextOn(stream uint32) swsp.Frame {
	b.h.t.Helper()
	for {
		if f := b.next(); f.StreamID == stream {
			return f
		}
	}
}

type responseMeta struct {
	Status  int            `json:"status"`
	Headers map[string]any `json:"headers"`
}

func (b *browser) response(stream uint32) (responseMeta, string) {
	b.h.t.Helper()
	var meta responseMeta
	var body []byte
	for {
		f := b.nextOn(stream)
		if f.IsSYN() {
			if err := json.Unmarshal(f.Payload, &meta); err != nil {
				b.h.t.Fatalf("response metadata %q: %v", f.Payload, err)
			}
		} else {
			body = append(body, f.Payload...)
		}
		if f.IsFIN() {
			return meta, string(body)
		}
	}
}

func waitFor(t *testing.T, cond func() bool, what string) {
	t.Helper()
	deadline := time.Now().Add(waitLong)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}
