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

package resources

import (
	"bytes"
	"context"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lem-app/lem/internal/engine/resources/internal/loopback"
	"github.com/lem-app/lem/internal/engine/resources/internal/tmux"
	"github.com/lem-app/lem/internal/engine/resources/internal/tmuxtest"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// webApp is a loopback HTTP and WebSocket upstream owned by the test user.
type webApp struct {
	port    int
	mu      sync.Mutex
	origins []string // Origin of every request that reached it
}

func newWebApp(t *testing.T) *webApp {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	a := &webApp{port: ln.Addr().(*net.TCPAddr).Port}
	up := websocket.Upgrader{} // gorilla's default same-origin CheckOrigin
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		a.mu.Lock()
		a.origins = append(a.origins, r.Header.Get("Origin"))
		a.mu.Unlock()
		if websocket.IsWebSocketUpgrade(r) {
			c, err := up.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			for {
				if _, _, err := c.ReadMessage(); err != nil {
					return
				}
			}
		}
		_, _ = w.Write([]byte("ok"))
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	return a
}

func (a *webApp) hits() int { a.mu.Lock(); defer a.mu.Unlock(); return len(a.origins) }

func (e *env) createApp(port int) string {
	e.t.Helper()
	o := e.op(randomID(), resource.OpAppCreate, machine, fmt.Sprintf(`{"label":"web %s","port":%d}`, randomID()[:8], port))
	if o.State != resource.OpSucceeded {
		e.t.Fatalf("app.create: %+v %v", o, o.Error)
	}
	return o.Target.ID
}

// Streams opened while app.delete runs never survive it, and no
// transport is left for a deleted app (40 cycles, 6 openers during each
// delete).
func TestDeleteRacesStreamOpen(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	web := newWebApp(t)
	for cycle := 0; cycle < 40; cycle++ {
		id := e.createApp(web.port)
		var wg sync.WaitGroup
		var mu sync.Mutex
		var opened []*loopback.Upstream
		stop := make(chan struct{})
		for g := 0; g < 6; g++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for {
					select {
					case <-stop:
						return
					default:
					}
					if u, err := e.m.openApp(context.Background(), e.lease(app(id), protocol.ActAppOpen), app(id), netip.Addr{}); err == nil {
						mu.Lock()
						opened = append(opened, u)
						mu.Unlock()
					}
				}
			}()
		}
		time.Sleep(2 * time.Millisecond)
		if d := e.op(randomID(), resource.OpAppDelete, app(id), `{}`); d.State != resource.OpSucceeded {
			t.Fatalf("delete: %+v", d)
		}
		close(stop)
		wg.Wait()
		for _, u := range opened {
			select {
			case <-u.Done():
			default:
				t.Fatalf("cycle %d: a stream survived app.delete", cycle)
			}
		}
		leaked := e.m.hasTransport(id)
		e.m.strMu.Lock()
		live := len(e.m.streams[id])
		e.m.strMu.Unlock()
		if leaked || live != 0 {
			t.Fatalf("cycle %d: transport leaked=%v, %d streams registered", cycle, leaked, live)
		}
	}
}

// Deterministically: a stream admitted before app.delete and
// registered after it is refused, and creates no transport.
func TestAdmittedBeforeDeleteRegisteredAfter(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	web := newWebApp(t)
	id := e.createApp(web.port)
	admitted, release := make(chan struct{}), make(chan struct{})
	e.m.hooks.afterAdmitApp = func() { close(admitted); <-release }
	res := make(chan error, 1)
	go func() {
		u, err := e.m.openApp(context.Background(), e.lease(app(id), protocol.ActAppOpen), app(id), netip.Addr{})
		if u != nil {
			_ = u.Close()
		}
		res <- err
	}()
	<-admitted
	e.m.hooks.afterAdmitApp = nil
	if d := e.op(randomID(), resource.OpAppDelete, app(id), `{}`); d.State != resource.OpSucceeded {
		t.Fatalf("delete: %+v", d)
	}
	close(release)
	if err := <-res; resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("stream registered after delete: %v", err)
	}
	if e.m.hasTransport(id) {
		t.Fatal("transport re-created for a deleted app")
	}
}

// A resend (same key, same bytes) of a stop or delete that succeeded
// returns that operation, in the façade and end to end through the
// verifier's Replay hook. A different request under the key, or a stop
// for the gone resource under a new key, is still not_found.
func TestResendAfterSuccess(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	web := newWebApp(t)
	tid, aid := e.createTerminal("t"), e.createApp(web.port)
	for _, c := range []struct {
		kind resource.OpKind
		ref  resource.Ref
	}{{resource.OpTerminalStop, trm(tid)}, {resource.OpAppDelete, app(aid)}} {
		first := e.op("K-"+string(c.kind), c.kind, c.ref, `{}`)
		again := e.op("K-"+string(c.kind), c.kind, c.ref, `{}`)
		if first.State != resource.OpSucceeded || again.OpID != first.OpID || again.State != resource.OpSucceeded {
			t.Fatalf("%s resend: %+v then %+v", c.kind, first, again)
		}
		if o := e.op(randomID(), c.kind, c.ref, `{}`); o.Error == nil || o.Error.Code != resource.ErrNotFound {
			t.Fatalf("%s with a new key on a gone resource: %+v", c.kind, o)
		}
		if o := e.op("K-"+string(c.kind), c.kind, c.ref, `{ }`); o.Error == nil || o.Error.Code != resource.ErrIdempotencyMismatch {
			t.Fatalf("%s other bytes under the key: %+v", c.kind, o)
		}
	}

	// Through the verifier: the resend passes item 8 only as an exact replay.
	ve := newVerifier(t, e)
	id := e.createTerminal("u")
	req := []byte(fmt.Sprintf(`{"key":"R","kind":"terminal.stop","target":{"kind":"terminal","id":%q},"args":{}}`, id))
	op1, err := ve.v.VerifyOperationRequest(ve.permit(t, randomID(), "R", protocol.ActTerminalStop, id, req, 0), req)
	if err != nil {
		t.Fatal(err)
	}
	o1 := e.m.ApplyOperation(context.Background(), op1, wire.MaxVersion, nil)
	op2, err := ve.v.VerifyOperationRequest(ve.permit(t, randomID(), "R", protocol.ActTerminalStop, id, req, 0), req)
	if err != nil {
		t.Fatalf("resend refused by the verifier: %v", err)
	}
	if o2 := e.m.ApplyOperation(context.Background(), op2, wire.MaxVersion, nil); o2.OpID != o1.OpID || o2.State != resource.OpSucceeded {
		t.Fatalf("resend: %+v then %+v", o1, o2)
	}
	other := []byte(strings.Replace(string(req), `"key":"R"`, `"key":"S"`, 1))
	if _, err := ve.v.VerifyOperationRequest(ve.permit(t, randomID(), "S", protocol.ActTerminalStop, id, other, 0), other); err == nil {
		t.Fatal("a new stop for a stopped terminal passed the verifier")
	}
}

// 1,500 refused creates leave state.json bounded and write time flat.
func TestRefusedOperationsAreBounded(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	writeTime := func(n int) time.Duration {
		start := time.Now()
		for i := 0; i < n; i++ {
			e.op(randomID(), resource.OpTerminalCreate, machine, `{"label":"bad#label","cols":80,"rows":24}`)
		}
		return time.Since(start) / time.Duration(n)
	}
	size := func() int64 {
		fi, err := os.Stat(filepath.Join(e.dir, state.FileName))
		if err != nil {
			t.Fatal(err)
		}
		return fi.Size()
	}
	early := writeTime(100)
	earlySize := size()
	writeTime(1300)
	late := writeTime(100)
	lateSize := size()
	ops := e.m.cfg.Store.Snapshot().Operations
	t.Logf("per refused create: first 100 %v, last 100 %v; state.json %d then %d bytes, %d operations", early, late, earlySize, lateSize, len(ops))
	if len(ops) > resource.MaxRefusedOps || lateSize > 64<<10 {
		t.Fatalf("%d operations, %d bytes", len(ops), lateSize)
	}
	// What each write costs is the file it rewrites: the same size after
	// 1,500 refusals as after 100 means the cost is flat. (Integration:
	// this used to compare wall-clock write times, which a loaded machine
	// skews; it failed the gate while the e2e harness ran beside it.)
	if lateSize > earlySize+earlySize/10 {
		t.Fatalf("state.json grew from %d to %d bytes", earlySize, lateSize)
	}
	// The same key still returns its refusal while it is retained.
	k := randomID()
	f1 := e.op(k, resource.OpTerminalCreate, machine, `{"label":"bad#label","cols":80,"rows":24}`)
	if f2 := e.op(k, resource.OpTerminalCreate, machine, `{"label":"bad#label","cols":80,"rows":24}`); f2.OpID != f1.OpID {
		t.Fatal("a retained refusal was not returned")
	}
}

// One admitted app open per request does not write one journal line
// per request; refusals are always journalled.
func TestAppOpenJournalledOncePerLease(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	web := newWebApp(t)
	id := e.createApp(web.port)
	l := e.lease(app(id), protocol.ActAppOpen)
	for i := 0; i < 100; i++ {
		u, err := e.m.openApp(context.Background(), l, app(id), netip.Addr{})
		if err != nil {
			t.Fatal(err)
		}
		_ = u.Close()
	}
	bad := e.lease(app(id), protocol.ActAppOpen)
	bad.g.Principal.Subject = "u_other"
	for i := 0; i < 3; i++ {
		_ = openApp(e, bad, app(id))
	}
	j, _ := os.ReadFile(filepath.Join(e.dir, state.JournalName))
	admitted := bytes.Count(j, []byte(`"action":"app.open","outcome":"admitted"`))
	refused := bytes.Count(j, []byte(`"action":"app.open","outcome":"not_found"`))
	if admitted != 1 || refused != 3 {
		t.Fatalf("journal: %d admitted, %d refused lines", admitted, refused)
	}
}

// A degraded engine reports the stored state_id, the same on every
// hello.
func TestDegradedHelloIsStable(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	stored := e.m.cfg.Store.Snapshot().StateID
	_ = os.WriteFile(filepath.Join(e.dir, state.FileName), []byte(fmt.Sprintf(`{"schema":4,"state_id":%q,"resources":{}}`, stored)), 0o600)
	e.restart()
	h1, h2 := e.m.Hello(context.Background()), e.m.Hello(context.Background())
	if h1.StateID != stored || h2.StateID != stored || h1.Degraded != state.DegradedNewerSchema {
		t.Fatalf("degraded hello: %+v %+v, stored %s", h1, h2, stored)
	}
	_ = os.WriteFile(filepath.Join(e.dir, state.FileName), []byte(`{"schema":4,"state_id":17}`), 0o600)
	e.restart()
	h1, h2 = e.m.Hello(context.Background()), e.m.Hello(context.Background())
	if h1.StateID != h2.StateID || h1.StateID != sentinelStateID(machineID) {
		t.Fatalf("sentinel: %q %q", h1.StateID, h2.StateID)
	}
}

// The public entry points accept only the verifier's values.
func TestOnlyVerifierValues(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	web := newWebApp(t)
	tid, aid := e.createTerminal("t"), e.createApp(web.port)
	if o := e.m.ApplyOperation(context.Background(), protocol.VerifiedOperation{}, wire.MaxVersion, nil); o.Error == nil || o.Error.Code != resource.ErrNotFound {
		t.Fatalf("zero VerifiedOperation: %+v", o)
	}
	for _, l := range []*protocol.ConnectionLease{nil, {}} {
		if _, err := e.m.OpenTerminalStream(context.Background(), l, trm(tid), provider.AttachControl, 80, 24, true); resource.CodeOf(err) != resource.ErrNotFound {
			t.Fatalf("terminal with a forged lease: %v", err)
		}
		if _, err := e.m.OpenAppStream(context.Background(), l, app(aid), netip.Addr{}); resource.CodeOf(err) != resource.ErrNotFound {
			t.Fatalf("app with a forged lease: %v", err)
		}
	}
	// The verifier's own lease works.
	ve := newVerifier(t, e)
	l := ve.connect(t, app(aid), protocol.ActAppOpen)
	u, err := e.m.OpenAppStream(context.Background(), l, app(aid), netip.Addr{})
	if err != nil {
		t.Fatalf("verifier lease: %v", err)
	}
	_ = u.Close()
}

// connect makes a real, established connection lease: the
// permit, the answer carrying cnf, then the certificate cnf names.
func (ve *verifierEnv) connect(t *testing.T, res resource.Ref, act protocol.Action) *protocol.ConnectionLease {
	t.Helper()
	der := []byte("browser certificate " + randomID())
	fp := protocol.CertificateFingerprint(der)
	cid := randomID()
	c := protocol.ConnectionClaims{
		PermitClaims: protocol.PermitClaims{Issuer: owner.Issuer, Audience: protocol.AudiencePrefix + machineID,
			Subject: owner.Subject, Tenant: owner.Tenant, PermitID: randomID(), IssuedAt: ve.now.Unix(), NotBefore: ve.now.Unix(),
			Expires: ve.now.Unix() + 60, KeyVersion: 1, Resource: res.ID, Action: act, Version: 1},
		SessionID: randomID(), CID: cid, Transport: protocol.TransportAuto, Confirmation: protocol.Confirmation{X5tS256: fp.X5tS256()},
	}
	tok, err := protocol.SignConnectionPermit(c, ve.now, ve.kid, ve.priv)
	if err != nil {
		t.Fatal(err)
	}
	l, err := ve.v.VerifyConnection([]byte(tok), protocol.ConnBinding{CID: cid})
	if err != nil {
		t.Fatal(err)
	}
	parts := make([]string, 32)
	for i, b := range fp {
		parts[i] = fmt.Sprintf("%02X", b)
	}
	if err := l.AcceptAnswer("v=0\r\na=fingerprint:sha-256 " + strings.Join(parts, ":") + "\r\n"); err != nil {
		t.Fatal(err)
	}
	if err := l.CheckPeerCertificate(der); err != nil {
		t.Fatal(err)
	}
	return l
}

// Revocation and lease end close app streams and their
// WebSockets, with the verifier's real lease.
func TestAppStreamsCloseOnRevocationAndLeaseEnd(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	web := newWebApp(t)
	id := e.createApp(web.port)
	ve := newVerifier(t, e)
	origin, _ := e.origins.AppOrigin(owner.Issuer, owner.Subject, machineID, id)

	open := func(l *protocol.ConnectionLease) (*AppUpstream, *websocket.Conn) {
		u, err := e.m.OpenAppStream(context.Background(), l, app(id), netip.Addr{})
		if err != nil {
			t.Fatal(err)
		}
		c, _, err := u.DialWebSocket(context.Background(), "/ws", "", http.Header{"Origin": {origin}})
		if err != nil {
			t.Fatal(err)
		}
		return u, c
	}
	closed := func(u *AppUpstream, c *websocket.Conn, why string) {
		select {
		case <-u.Done():
		case <-time.After(2 * time.Second):
			t.Fatalf("%s left the app stream open", why)
		}
		_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
		if _, _, err := c.ReadMessage(); err == nil || strings.Contains(err.Error(), "timeout") {
			t.Fatalf("%s left the WebSocket open: %v", why, err)
		}
	}

	l := ve.connect(t, app(id), protocol.ActAppOpen)
	u, c := open(l)
	g, _ := l.Grant()
	if err := e.m.PolicyRevoke(0, []string{g.PermitID}, e.now()); err != nil {
		t.Fatal(err)
	}
	ve.v.PolicyChanged()
	closed(u, c, "revocation")

	l = ve.connect(t, app(id), protocol.ActAppOpen)
	u, c = open(l)
	l.Close() // lease end
	closed(u, c, "lease end")
}

// The Origin rule through the façade: the origin is computed from the
// configuration, the lease's principal and its single resource. The own
// origin passes a same-origin check; another app's origin, another
// user's, or anything in the request cannot stand in for it.
func TestOriginComputedFromLeaseResource(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	web := newWebApp(t)
	a, b := e.createApp(web.port), e.createApp(web.port)
	own, _ := e.origins.AppOrigin(owner.Issuer, owner.Subject, machineID, a)
	if !regexp.MustCompile(`^https://a[a-z2-7]{20}\.u\.lem\.test$`).MatchString(own) {
		t.Fatalf("app origin %q", own)
	}
	ofB, _ := e.origins.AppOrigin(owner.Issuer, owner.Subject, machineID, b)
	otherUser, _ := e.origins.AppOrigin(owner.Issuer, "u_other", machineID, a)
	u, err := e.m.openApp(context.Background(), e.lease(app(a), protocol.ActAppOpen), app(a), netip.Addr{})
	if err != nil {
		t.Fatal(err)
	}
	defer u.Close()
	post := func(origin string) error {
		req, _ := http.NewRequest("POST", "http://"+ofB+"/x", strings.NewReader("x"))
		req.Host = ofB
		req.Header.Set("Origin", origin)
		req.Header.Set("X-Lem-Origin", ofB)
		resp, err := u.RoundTrip(req)
		if err == nil {
			_ = resp.Body.Close()
		}
		return err
	}
	if err := post(own); err != nil {
		t.Fatalf("own origin: %v", err)
	}
	before := web.hits()
	for _, o := range []string{ofB, otherUser, "null"} {
		if err := post(o); resource.CodeOf(err) != resource.ErrPermissionDenied {
			t.Fatalf("Origin %q: %v", o, err)
		}
	}
	if web.hits() != before {
		t.Fatal("a refused request reached the upstream")
	}
	web.mu.Lock()
	gotOrigin := web.origins[0]
	web.mu.Unlock()
	if gotOrigin != fmt.Sprintf("http://127.0.0.1:%d", web.port) {
		t.Fatalf("upstream saw Origin %q", gotOrigin)
	}
	c, _, err := u.DialWebSocket(context.Background(), "/ws", "", http.Header{"Origin": {own}})
	if err != nil {
		t.Fatalf("same-origin WebSocket check through the engine: %v", err)
	}
	_ = c.Close()
}

// A grant for another machine is not_found.
func TestGrantForAnotherMachine(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.createTerminal("t")
	l := e.lease(trm(id), protocol.ActTerminalAttach)
	l.g.Machine = "m_other"
	if err := openTerm(e, l, trm(id)); resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("other machine: %v", err)
	}
	g := e.grant(trm(id), protocol.ActTerminalStop)
	g.Machine = "m_other"
	if o := e.apply(g, "k", resource.OpTerminalStop, trm(id), `{}`); o.Error == nil || o.Error.Code != resource.ErrNotFound {
		t.Fatalf("op for another machine: %+v", o)
	}
}

// While a pending terminal operation cannot be reconciled
// (tmux down at start), terminal operations are refused as reconciling;
// app operations, which need no tmux, run.
func TestReadyGate(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	web := newWebApp(t)
	e.m.hooks.afterNewSession = func() error { return errKilled }
	e.op("pending", resource.OpTerminalCreate, machine, `{"label":"t","cols":80,"rows":24}`)
	f := &flaky{Runner: e.runner}
	f.down = &tmux.CmdError{Args: []string{"display-message"}, Stderr: "no server running on " + e.srv.Sock, Exit: 1}
	e.runner = f
	e.restart()
	if o := e.op(randomID(), resource.OpTerminalCreate, machine, `{"label":"u","cols":80,"rows":24}`); o.Error == nil || o.Error.Message != "engine is reconciling" {
		t.Fatalf("terminal op before reconciliation: %+v", o)
	}
	if o := e.op(randomID(), resource.OpAppCreate, machine, fmt.Sprintf(`{"label":"w","port":%d}`, web.port)); o.State != resource.OpSucceeded {
		t.Fatalf("app op before terminal reconciliation: %+v", o)
	}
	f.mu.Lock()
	f.down = nil
	f.mu.Unlock()
	e.m.Reconcile(context.Background())
	if o := e.op(randomID(), resource.OpTerminalCreate, machine, `{"label":"u","cols":80,"rows":24}`); o.State != resource.OpSucceeded {
		t.Fatalf("after reconciliation: %+v", o)
	}
	if op := findByKey(e.m.cfg.Store.Snapshot(), resource.PrincipalString(owner), "pending"); op.State != resource.OpSucceeded {
		t.Fatalf("pending op: %+v", op)
	}
}

// Idempotency is scoped to the principal: the same key from another
// principal is another operation.
func TestIdempotencyIsPerPrincipal(t *testing.T) {
	t.Parallel()
	st := state.Fresh()
	st.Operations = []resource.Operation{{ID: "op_a", Principal: "https://cp.example|u_a", Key: "K"}}
	if findByKey(st, "https://cp.example|u_b", "K") != nil {
		t.Fatal("another principal's key matched")
	}
	if op := findByKey(st, "https://cp.example|u_a", "K"); op == nil || op.ID != "op_a" {
		t.Fatal("own key not found")
	}
	e := newEnv(t)
	p := owner
	p.Subject = "u_other"
	if e.m.OperationReplay(p, "K", [32]byte{}, trm("x")) {
		t.Fatal("replay for a non-owner")
	}
}

// OperationReplay matches the request hash, the target, the
// key and the finished state, not just the key.
func TestOperationReplayClauses(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.createTerminal("t")
	raw, _ := doc(t, "RK", resource.OpTerminalStop, trm(id), `{}`)
	if o := e.op("RK", resource.OpTerminalStop, trm(id), `{}`); o.State != resource.OpSucceeded {
		t.Fatalf("stop: %+v", o)
	}
	h := protocol.RequestHash(raw)
	if !e.m.OperationReplay(owner, "RK", h, trm(id)) {
		t.Fatal("exact replay refused")
	}
	other := h
	other[0] ^= 1
	for name, ok := range map[string]bool{
		"other hash":   e.m.OperationReplay(owner, "RK", other, trm(id)),
		"other key":    e.m.OperationReplay(owner, "RX", h, trm(id)),
		"other target": e.m.OperationReplay(owner, "RK", h, trm(resource.NewID(resource.PrefixTerminal, time.Now()))),
	} {
		if ok {
			t.Errorf("%s accepted", name)
		}
	}
}

// Attachments opened while Close runs neither race its
// WaitGroup nor outlive it.
func TestCloseVsAttach(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.createTerminal("t")
	var wg sync.WaitGroup
	stop := make(chan struct{})
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				if s, err := e.m.openTerminal(context.Background(), e.lease(trm(id), protocol.ActTerminalAttach), trm(id), provider.AttachControl, 80, 24); err == nil {
					_ = s.Close()
				}
			}
		}()
	}
	time.Sleep(300 * time.Millisecond)
	e.m.Close()
	close(stop)
	wg.Wait()
	if n := e.m.Attached(id); n != 0 {
		t.Fatalf("%d attachments after Close", n)
	}
}

// The resource cap refuses a create with too_large.
func TestMaxResources(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	e.maxRes = 2
	e.restart()
	e.createTerminal("a")
	e.createTerminal("b")
	if o := e.op(randomID(), resource.OpTerminalCreate, machine, `{"label":"c","cols":80,"rows":24}`); o.Error == nil || o.Error.Code != resource.ErrTooLarge {
		t.Fatalf("over the cap: %+v", o)
	}
}

// Close waits for the attachments' releases, and nothing is written
// after it.
func TestCloseWaitsForReleases(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.createTerminal("t")
	// A slow release (a loaded machine) must still finish before Close
	// returns: longer than the fork's ShellHandler.Close waits (2 s grace,
	// then 1 s after the kill), which is all Close relied on before.
	e.m.hooks.release = func() { time.Sleep(3500 * time.Millisecond) }
	for i := 0; i < 3; i++ {
		e.attach(id)
	}
	tmuxtest.Eventually(3*time.Second, func() bool { return e.srv.Clients(t, "lem-"+id) == 3 })
	e.m.Close()
	if n := e.m.Attached(id); n != 0 {
		t.Fatalf("Close returned with %d attachments", n)
	}
	before, _ := os.ReadFile(filepath.Join(e.dir, state.FileName))
	time.Sleep(200 * time.Millisecond)
	after, _ := os.ReadFile(filepath.Join(e.dir, state.FileName))
	if !bytes.Equal(before, after) {
		t.Fatal("state written after Close")
	}
	if _, err := os.Stat(filepath.Join(e.dir, "state.json.tmp")); err == nil {
		t.Fatal("a write in flight after Close")
	}
}

// Close's wait for the releases is
// bounded. An attach client that is never reaped (on macOS one hung in its
// exit) must not keep a revoked engine from exiting.
func TestCloseDoesNotWaitForeverForARelease(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.createTerminal("t")
	never, entered := make(chan struct{}), make(chan time.Time, 1)
	t.Cleanup(func() { close(never) }) // before newEnv's cleanup (LIFO)
	e.m.hooks.release = func() { entered <- time.Now(); <-never }
	e.m.closeWait = 500 * time.Millisecond
	e.attach(id)
	tmuxtest.Eventually(3*time.Second, func() bool { return e.srv.Clients(t, "lem-"+id) == 1 })
	done := make(chan time.Time, 1)
	go func() { e.m.Close(); done <- time.Now() }()
	var returned time.Time
	select {
	case returned = <-done:
	case <-time.After(8 * time.Second): // ShellHandler.Close's 3 s, then closeWait
		t.Fatal("Close is still waiting for a release that never comes")
	}
	// The release was reached and blocked, and the bound is what let Close
	// return: not before closeWait after the release began.
	select {
	case began := <-entered:
		if d := returned.Sub(began); d < e.m.closeWait-50*time.Millisecond {
			t.Fatalf("Close returned %v after the release began, before the %v bound", d, e.m.closeWait)
		}
	default:
		t.Fatal("the release hook was never entered: the bound was not exercised")
	}
}

// Finished operations and ended terminals are kept 30 days, then pruned.
func TestEndedTerminalsAndFinishedOperationsKept30Days(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC()
	day := 24 * time.Hour
	at := func(d time.Duration) *time.Time { x := now.Add(-d); return &x }
	terminal := func(id string, ended *time.Time) state.Resource {
		return state.Resource{
			Meta:     resource.Meta{Ref: resource.Ref{Kind: resource.KindTerminal, ID: id}},
			Terminal: &state.TerminalRecord{Status: resource.TerminalStatus{State: resource.TermStopped}, EndedAt: ended},
		}
	}
	st := &state.State{
		Resources: []state.Resource{terminal("recent", at(30*day-time.Hour)), terminal("old", at(30*day+time.Hour))},
		Operations: []resource.Operation{
			{ID: "recent", State: resource.OpSucceeded, FinishedAt: at(30*day - time.Hour)},
			{ID: "old", State: resource.OpSucceeded, FinishedAt: at(30*day + time.Hour)},
		},
	}
	prune(st, now)
	if len(st.Resources) != 1 || st.Resources[0].Ref.ID != "recent" {
		t.Fatalf("want only the terminal ended under 30 days ago kept, got %+v", st.Resources)
	}
	if len(st.Operations) != 1 || st.Operations[0].ID != "recent" {
		t.Fatalf("want only the operation finished under 30 days ago kept, got %+v", st.Operations)
	}
}
