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
	"context"
	"crypto/ed25519"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/tmux"
	"github.com/lem-app/lem/internal/engine/resources/internal/tmuxtest"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func sessions(t *testing.T, e *env) []string {
	t.Helper()
	out, err := e.srv.Run("list-sessions", "-F", "#{session_name}")
	if err != nil || out == "" {
		return nil
	}
	return strings.Split(out, "\n")
}

// Same key and args: one session and the same operation; same key
// with other args: idempotency_mismatch; same key after failed: the same
// failed operation.
func TestIdempotencyKeyReplaysOrMismatches(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	args := `{"label":"t","cols":80,"rows":24}`
	o1 := e.op("key-1", resource.OpTerminalCreate, machine, args)
	o2 := e.op("key-1", resource.OpTerminalCreate, machine, args)
	if o1.State != resource.OpSucceeded || o2.OpID != o1.OpID || *o2.Target != *o1.Target {
		t.Fatalf("same key, same args: %+v %+v", o1, o2)
	}
	if n := len(sessions(t, e)); n != 1 {
		t.Fatalf("%d sessions", n)
	}
	o3 := e.op("key-1", resource.OpTerminalCreate, machine, `{"label":"t","cols":81,"rows":24}`)
	if o3.Error == nil || o3.Error.Code != resource.ErrIdempotencyMismatch {
		t.Fatalf("same key, other args: %+v", o3)
	}
	f1 := e.op("key-2", resource.OpTerminalCreate, machine, `{"label":"bad#label","cols":80,"rows":24}`)
	f2 := e.op("key-2", resource.OpTerminalCreate, machine, `{"label":"bad#label","cols":80,"rows":24}`)
	if f1.State != resource.OpFailed || f1.Error.Code != resource.ErrInvalidArgument || f2.OpID != f1.OpID || f2.State != resource.OpFailed {
		t.Fatalf("same key after failed: %+v %+v", f1, f2)
	}
	if f3 := e.op("key-3", resource.OpTerminalCreate, machine, `{"label":"t2","cols":80,"rows":24}`); f3.State != resource.OpSucceeded {
		t.Fatalf("a new key re-runs: %+v", f3)
	}
}

// verifierEnv is a real protocol.PermitVerifier over the env's store and
// manager, with one signing key.
type verifierEnv struct {
	v    *protocol.PermitVerifier
	kid  string
	priv ed25519.PrivateKey
	now  time.Time
}

type monoClock struct{}

func (monoClock) Now() time.Duration { return 0 }
func (monoClock) AfterFunc(time.Duration, func()) func() bool {
	return func() bool { return true }
}

func newVerifier(t *testing.T, e *env) *verifierEnv {
	t.Helper()
	pub, priv, _ := ed25519.GenerateKey(nil)
	anchors, err := protocol.NewAnchorSet(map[string][]byte{"k1": pub})
	if err != nil {
		t.Fatal(err)
	}
	v, err := protocol.NewPermitVerifier(protocol.VerifierConfig{
		CPOrigin: owner.Issuer, MachineID: machineID, KeyVersion: 1, Owner: owner,
		Policy: e.m.cfg.Store, Resources: e.m.ResourceExists, Named: e.m.ResourceNamed, Replay: e.m.OperationReplay, Clock: monoClock{},
	})
	if err != nil {
		t.Fatal(err)
	}
	v.SetSession(protocol.Session{Anchors: anchors, CPTime: protocol.NewCPTime(e.now(), 0), Sharing: true, Discovery: true})
	return &verifierEnv{v: v, kid: "k1", priv: priv, now: e.now()}
}

func (ve *verifierEnv) permit(t *testing.T, jti, key string, act protocol.Action, res string, request []byte, epoch uint64) []byte {
	t.Helper()
	rqh := protocol.RequestHash(request)
	c := protocol.OperationClaims{
		PermitClaims: protocol.PermitClaims{Issuer: owner.Issuer, Audience: protocol.AudiencePrefix + machineID,
			Subject: owner.Subject, Tenant: owner.Tenant, PermitID: jti, IssuedAt: ve.now.Unix(), NotBefore: ve.now.Unix(),
			Expires: ve.now.Unix() + 60, PolicyEpoch: epoch, KeyVersion: 1, Resource: res, Action: act, Version: 1},
		OpKey: key, RequestHash: protocol.EncodeBase64URL(rqh[:]),
	}
	p, err := protocol.SignOperationPermit(c, ve.now, ve.kid, ve.priv)
	if err != nil {
		t.Fatal(err)
	}
	return []byte(p)
}

// The permit binds key K and the hash of exactly these request bytes:
// other args, or another key, are refused before anything runs; the
// matching request runs end to end through ForOperationRequest and
// ApplyOperation.
func TestPermitBindsKeyAndHash(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	ve := newVerifier(t, e)
	req := []byte(fmt.Sprintf(`{"key":"K","kind":"terminal.create","target":{"kind":"machine","id":%q},"args":{"label":"t","cols":80,"rows":24}}`, machineID))
	other := []byte(strings.Replace(string(req), `"cols":80`, `"cols":81`, 1))
	otherKey := []byte(strings.Replace(string(req), `"key":"K"`, `"key":"L"`, 1))
	for _, bad := range [][]byte{other, otherKey} {
		p := ve.permit(t, randomID(), "K", protocol.ActTerminalCreate, machineID, req, 0)
		if _, _, err := ve.v.ForOperationRequest(p, bad); err == nil {
			t.Fatalf("permit for %s accepted %s", req, bad)
		}
	}
	p := ve.permit(t, randomID(), "K", protocol.ActTerminalCreate, machineID, req, 0)
	vop, err := ve.v.VerifyOperationRequest(p, req)
	if err != nil {
		t.Fatal(err)
	}
	o := e.m.ApplyOperation(context.Background(), vop, wire.MaxVersion, nil)
	if o.State != resource.OpSucceeded {
		t.Fatalf("verified request: %+v", o)
	}
	// A resend: same bytes and key under a fresh permit returns the
	// existing operation.
	p2 := ve.permit(t, randomID(), "K", protocol.ActTerminalCreate, machineID, req, 0)
	vop2, err := ve.v.VerifyOperationRequest(p2, req)
	if err != nil {
		t.Fatal(err)
	}
	if o2 := e.m.ApplyOperation(context.Background(), vop2, wire.MaxVersion, nil); o2.OpID != o.OpID {
		t.Fatalf("resend: %+v", o2)
	}
	if _, _, err := ve.v.ForOperationRequest(p, req); err == nil {
		t.Fatal("a spent permit was accepted again")
	} else if r := RefusedResult("01ARZ3NDEKTSV4RRFFQ69G5FAV", err); r.Error.Code != "not_found" || r.Reason != "replay" || r.Key != "" {
		t.Fatalf("refused result %+v", r)
	}
}

// Revoke P, restart the engine, present P again within NotAfter:
// refused. A lower hello_ack epoch does not lower policy_epoch_max.
func TestRevocationSurvivesRestart(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.createTerminal("t")
	ve := newVerifier(t, e)
	req := []byte(fmt.Sprintf(`{"key":"K","kind":"terminal.stop","target":{"kind":"terminal","id":%q},"args":{}}`, id))
	jti := randomID()
	p := ve.permit(t, jti, "K", protocol.ActTerminalStop, id, req, 2)
	if err := e.m.PolicyRevoke(2, []string{jti}, e.now()); err != nil {
		t.Fatal(err)
	}
	e.restart()
	ve = newVerifierWithKey(t, e, ve)
	_, _, err := ve.v.ForOperationRequest(p, req)
	var re *protocol.RejectError
	if !errors.As(err, &re) || re.Reason != protocol.ReasonRevoked {
		t.Fatalf("revoked permit after restart: %v", err)
	}
	if err := e.m.HelloAck(1); err != nil {
		t.Fatal(err)
	}
	if got := e.m.cfg.Store.PolicyEpochMax(); got != 2 {
		t.Fatalf("epoch lowered to %d", got)
	}
	if r := e.row(id); r.Terminal.Status.State != resource.TermRunning {
		t.Fatal("the revoked permit stopped the terminal")
	}
}

func newVerifierWithKey(t *testing.T, e *env, old *verifierEnv) *verifierEnv {
	t.Helper()
	anchors, _ := protocol.NewAnchorSet(map[string][]byte{old.kid: old.priv.Public().(ed25519.PublicKey)})
	v, err := protocol.NewPermitVerifier(protocol.VerifierConfig{
		CPOrigin: owner.Issuer, MachineID: machineID, KeyVersion: 1, Owner: owner,
		Policy: e.m.cfg.Store, Resources: e.m.ResourceExists, Replay: e.m.OperationReplay, Clock: monoClock{},
	})
	if err != nil {
		t.Fatal(err)
	}
	v.SetSession(protocol.Session{Anchors: anchors, CPTime: protocol.NewCPTime(e.now(), 0), Sharing: true, Discovery: true})
	return &verifierEnv{v: v, kid: old.kid, priv: old.priv, now: old.now}
}

// Killed after new-session and before the final persist: on restart
// the operation succeeded and there is no second session. Killed before
// new-session: failed/interrupted and no session.
func TestWriteAheadAndRestart(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	e.m.hooks.afterNewSession = func() error { return errKilled }
	o := e.op("k1", resource.OpTerminalCreate, machine, `{"label":"t","cols":80,"rows":24}`)
	if o.Error == nil {
		t.Fatal("hook did not fire")
	}
	if r := e.m.cfg.Store.Snapshot().Operations[0]; r.State != resource.OpRunning {
		t.Fatalf("write-ahead: %+v", r)
	}
	e.restart()
	st := e.m.cfg.Store.Snapshot()
	if st.Operations[0].State != resource.OpSucceeded || st.Resources[0].Terminal.Status.State != resource.TermRunning {
		t.Fatalf("after restart: %+v %+v", st.Operations[0], st.Resources[0].Terminal.Status)
	}
	if n := len(sessions(t, e)); n != 1 {
		t.Fatalf("%d sessions", n)
	}
	// The same key afterwards returns that operation and creates nothing.
	if o2 := e.op("k1", resource.OpTerminalCreate, machine, `{"label":"t","cols":80,"rows":24}`); o2.OpID != st.Operations[0].ID {
		t.Fatalf("resend after restart: %+v", o2)
	}
	if n := len(sessions(t, e)); n != 1 {
		t.Fatalf("%d sessions after resend", n)
	}

	e.m.hooks.beforeNewSession = func() error { return errKilled }
	e.op("k2", resource.OpTerminalCreate, machine, `{"label":"u","cols":80,"rows":24}`)
	e.restart()
	st = e.m.cfg.Store.Snapshot()
	op := st.Operations[len(st.Operations)-1]
	if op.State != resource.OpFailed || op.Error == nil || op.Error.Code != resource.ErrInterrupted {
		t.Fatalf("killed before new-session: %+v", op)
	}
	if r := st.Resources[st.Find(op.Target.ID)]; r.Terminal.Status.State != resource.TermFailed {
		t.Fatalf("starting row: %+v", r.Terminal.Status)
	}
	if n := len(sessions(t, e)); n != 1 {
		t.Fatalf("%d sessions", n)
	}
}

// With the first operation paused, a second on the same resource is
// busy (naming the active one); an operation on another resource
// completes meanwhile.
func TestPerResourceSerialisation(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.createTerminal("t")
	entered, release := make(chan struct{}), make(chan struct{})
	e.m.hooks.running = func(k resource.OpKind) {
		if k == resource.OpTerminalStop {
			close(entered)
			<-release
		}
	}
	var first Outcome
	var wg sync.WaitGroup
	wg.Add(1)
	go func() { defer wg.Done(); first = e.op("s1", resource.OpTerminalStop, trm(id), `{}`) }()
	<-entered
	busy := e.op("s2", resource.OpTerminalStop, trm(id), `{}`)
	if busy.Error == nil || busy.Error.Code != resource.ErrBusy || busy.Error.ActiveOp == "" {
		t.Fatalf("second op on the same resource: %+v", busy)
	}
	if o := e.op("c1", resource.OpTerminalCreate, machine, `{"label":"u","cols":80,"rows":24}`); o.State != resource.OpSucceeded {
		t.Fatalf("op on another resource: %+v", o)
	}
	close(release)
	wg.Wait()
	if first.State != resource.OpSucceeded || busy.Error.ActiveOp != first.OpID {
		t.Fatalf("first: %+v busy: %+v", first, busy)
	}
	if r := e.row(id); r.Terminal.Status.State != resource.TermStopped {
		t.Fatalf("after stop: %+v", r.Terminal.Status)
	}
}

// flaky is a Runner whose observe call fails while down is set.
type flaky struct {
	tmux.Runner
	mu   sync.Mutex
	down error
}

func (f *flaky) Run(ctx context.Context, args ...string) (string, error) {
	f.mu.Lock()
	err := f.down
	f.mu.Unlock()
	if err != nil && args[0] == "display-message" {
		return "", err
	}
	return f.Runner.Run(ctx, args...)
}

// List-panes failing with ECONNREFUSED, or timing out, for three
// cycles: no terminal leaves running, and unavailable is set.
func TestTransientIsNotLost(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	f := &flaky{Runner: e.runner}
	e.runner = f
	e.restart()
	id := e.createTerminal("t")
	for _, injected := range []error{
		&tmux.CmdError{Args: []string{"display-message"}, Stderr: "error connecting to " + e.srv.Sock + " (Connection refused)", Exit: 1},
		&tmux.CmdError{Args: []string{"display-message"}, TimedOut: true},
		&tmux.CmdError{Args: []string{"display-message"}, Stderr: "error connecting to " + e.srv.Sock + " (Resource temporarily unavailable)", Exit: 1},
	} {
		f.mu.Lock()
		f.down = injected
		f.mu.Unlock()
		for i := 0; i < 3; i++ {
			e.m.Reconcile(context.Background())
			r := e.row(id)
			if r.Terminal.Status.State != resource.TermRunning || !r.Terminal.Status.Unavailable {
				t.Fatalf("%v, cycle %d: %+v", injected, i, r.Terminal.Status)
			}
		}
	}
	f.mu.Lock()
	f.down = nil
	f.mu.Unlock()
	e.m.Reconcile(context.Background())
	if r := e.row(id); r.Terminal.Status.State != resource.TermRunning || r.Terminal.Status.Unavailable {
		t.Fatalf("after recovery: %+v", r.Terminal.Status)
	}
}

// A new boot ID, or a restarted tmux server, makes
// running terminals lost; an engine restart alone leaves
// the shell (same PID) running and attachable.
func TestRestartAndLost(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.createTerminal("t")
	pid := e.srv.Must(t, "display-message", "-p", "-t", "=lem-"+id+":", "#{pane_pid}")
	e.restart()
	e.m.Reconcile(context.Background())
	if r := e.row(id); r.Terminal.Status.State != resource.TermRunning {
		t.Fatalf("after engine restart: %+v", r.Terminal.Status)
	}
	if got := e.srv.Must(t, "display-message", "-p", "-t", "=lem-"+id+":", "#{pane_pid}"); got != pid {
		t.Fatalf("shell pid %s, was %s", got, pid)
	}
	s, _ := e.attach(id)
	_ = s.Close()

	e.mu.Lock()
	e.boot = "boot-b"
	e.mu.Unlock()
	e.m.Reconcile(context.Background())
	if r := e.row(id); r.Terminal.Status.State != resource.TermLost {
		t.Fatalf("new boot ID: %+v", r.Terminal.Status)
	}

	id2 := e.createTerminal("u")
	e.srv.Stop()
	e.srv.StartArgv(t, e.srv.Bin, "-D", "-S", e.srv.Sock, "-f", e.srv.Dir+"/tmux.conf")
	e.m.Reconcile(context.Background())
	if r := e.row(id2); r.Terminal.Status.State != resource.TermLost {
		t.Fatalf("restarted tmux: %+v", r.Terminal.Status)
	}
}

// Without a user manager, terminal.create is
// unsupported with a reason, no row is left and nothing is spawned.
func TestCreateUnsupportedWithoutUserManager(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.createTerminal("t")
	e.sysd = func() error { return errors.New("none") }
	o := e.op("k", resource.OpTerminalCreate, machine, `{"label":"x","cols":80,"rows":24}`)
	if o.Error == nil || o.Error.Code != resource.ErrUnsupported || !strings.Contains(o.Error.Message, "systemd --user") {
		t.Fatalf("create: %+v", o)
	}
	if n := len(e.m.cfg.Store.Snapshot().Resources); n != 1 {
		t.Fatalf("rows: %d", n)
	}
	if err := openTerm(e, e.lease(trm(id), protocol.ActTerminalStop), trm(id)); resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("attach with no action: %v", err)
	}
	if err := openTerm(e, e.lease(trm(id), protocol.ActTerminalAttach), trm(id)); resource.CodeOf(err) != resource.ErrUnsupported {
		t.Fatalf("attach: %v", err)
	}
	if n := len(sessions(t, e)); n != 1 {
		t.Fatalf("%d sessions", n)
	}
}

// A newer-schema state is reported and refuses streams
// and operations with state_unavailable.
func TestNewerSchemaStateDegrades(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.createTerminal("t")
	newer := []byte(`{"schema":4,"resources":"opaque"}`)
	if err := os.WriteFile(e.dir+"/"+state.FileName, newer, 0o600); err != nil {
		t.Fatal(err)
	}
	e.restart()
	if h := e.m.Hello(context.Background()); h.Degraded != "newer_schema" {
		t.Fatalf("hello: %+v", h)
	}
	if err := openTerm(e, e.lease(trm(id), protocol.ActTerminalAttach), trm(id)); resource.CodeOf(err) != resource.ErrStateUnavailable {
		t.Fatalf("stream: %v", err)
	}
	if o := e.op("k", resource.OpTerminalCreate, machine, `{"label":"x","cols":80,"rows":24}`); o.Error == nil || o.Error.Code != resource.ErrStateUnavailable {
		t.Fatalf("op: %+v", o)
	}
	if _, ok := e.m.Snapshot(); ok {
		t.Fatal("snapshot while degraded")
	}
	if b, _ := os.ReadFile(e.dir + "/" + state.FileName); string(b) != string(newer) {
		t.Fatal("newer state rewritten")
	}
}

// After state loss surviving well-formed
// lem-trm_* sessions are adopted as recovered under a new state_id, with
// the ID from the name, and are attachable; other names are ignored and
// nothing is killed. Without state loss orphans are left alone.
func TestAdoptionAfterStateLoss(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.createTerminal("mine")
	oldState := e.m.cfg.Store.Snapshot().StateID
	e.srv.Must(t, "new-session", "-d", "-s", "lem-trm_bad", "--", "/bin/sh", "-l")
	e.srv.Must(t, "new-session", "-d", "-s", "lem-other", "--", "/bin/sh", "-l")
	stranger := resource.NewID(resource.PrefixTerminal, time.Now())
	e.srv.Must(t, "new-session", "-d", "-s", "lem-"+stranger, "--", "/bin/sh", "-l")
	e.m.Reconcile(context.Background())
	if e.row(stranger) != nil {
		t.Fatal("an orphan was adopted without state loss")
	}

	if err := os.Remove(e.dir + "/" + state.FileName); err != nil {
		t.Fatal(err)
	}
	e.restart()
	h := e.m.Hello(context.Background())
	if h.Degraded != "state_lost" || h.StateID == oldState {
		t.Fatalf("hello after loss: %+v", h)
	}
	// Each adopted orphan gets a name of its own: recovered, recovered 2.
	labels := map[string]bool{}
	for _, adopted := range []string{id, stranger} {
		r := e.row(adopted)
		if r == nil || !r.Recovered || r.Terminal.Status.State != resource.TermRunning {
			t.Fatalf("%s not adopted: %+v", adopted, r)
		}
		labels[r.Label] = true
	}
	if !labels["recovered"] || !labels["recovered 2"] {
		t.Fatalf("adopted labels %v", labels)
	}
	if n := len(e.m.cfg.Store.Snapshot().Resources); n != 2 {
		t.Fatalf("adopted %d rows", n)
	}
	if n := len(sessions(t, e)); n != 4 {
		t.Fatalf("a session was killed: %v", sessions(t, e))
	}
	s, _ := e.attach(id)
	_ = s.Close()
	snap, _ := e.m.Snapshot()
	if snap.StateID != h.StateID || snap.Resources[0].Recovered == nil || !*snap.Resources[0].Recovered {
		t.Fatalf("snapshot: %+v", snap)
	}
}

// app.create, a stream through it, and app.delete closing that stream.
func TestAppLifecycle(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte("hello " + r.Host)) })}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	p := ln.Addr().(*net.TCPAddr).Port
	o := e.op("k", resource.OpAppCreate, machine, fmt.Sprintf(`{"label":"web","port":%d}`, p))
	if o.State != resource.OpSucceeded {
		t.Fatalf("app.create: %+v", o)
	}
	snap, _ := e.m.Snapshot()
	it := snap.Resources[0]
	if it.Upstream == nil || it.Upstream.Port != p || it.Upstream.Family != "v4" || it.Reachability != "reachable" || !*it.Published {
		t.Fatalf("inventory: %+v", it)
	}
	u, err := e.m.openApp(context.Background(), e.lease(*o.Target, protocol.ActAppOpen), *o.Target, netip.Addr{})
	if err != nil {
		t.Fatal(err)
	}
	req, _ := http.NewRequest("GET", "http://x/", nil)
	resp, err := u.RoundTrip(req)
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("round trip: %v", err)
	}
	_ = resp.Body.Close()
	if d := e.op("d", resource.OpAppDelete, *o.Target, `{}`); d.State != resource.OpSucceeded {
		t.Fatalf("app.delete: %+v", d)
	}
	select {
	case <-u.Done():
	case <-time.After(2 * time.Second):
		t.Fatal("app.delete left the stream open")
	}
	if e.row(o.Target.ID) != nil {
		t.Fatal("row kept")
	}
	// Addresses and ports app.create refuses, through the operation path.
	for _, args := range []string{`{"label":"x","port":0}`, `{"label":"x","port":65536}`, `{"label":"x","port":80,"addr":"10.0.0.1"}`,
		`{"label":"x","port":80,"addr":"localhost"}`, `{"label":"x","port":80,"addr":"::ffff:127.0.0.1"}`, `{"label":"x","port":80,"addr":"127.0.0.2"}`,
		`{"label":"x","port":80,"addr":"0.0.0.0"}`, `{"label":"x","port":80,"addr":"::"}`, `{"label":"x","port":80,"addr":"::1%lo"}`, `{"label":"x","port":80,"addr":"169.254.169.254"}`} {
		if o := e.op(randomID(), resource.OpAppCreate, machine, args); o.Error == nil || o.Error.Code != resource.ErrInvalidArgument {
			t.Errorf("%s: %+v", args, o)
		}
	}
}

// The foreign_listener result carries the listener for approval (the
// second UID comes from a fake proc root).
func TestAppCreateForeignListener(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	p := ln.Addr().(*net.TCPAddr).Port
	e.m.cfg.ProcRoot = fakeProcRoot(t, fmt.Sprintf("127.0.0.1:%d", p), 4242)
	o := e.op("k", resource.OpAppCreate, machine, fmt.Sprintf(`{"label":"web","port":%d}`, p))
	if o.Error == nil || o.Error.Code != resource.ErrForeignListener || o.Error.Listener == nil || o.Error.Listener.UID != 4242 {
		t.Fatalf("foreign: %+v", o)
	}
	if r := o.Result("01ARZ3NDEKTSV4RRFFQ69G5FAV"); r.Error.Listener == nil || r.Error.Listener.UID != 4242 {
		t.Fatalf("result: %+v", r)
	}
	o = e.op("k2", resource.OpAppCreate, machine, fmt.Sprintf(`{"label":"web","port":%d,"listener_uid":4242}`, p))
	if o.State != resource.OpSucceeded {
		t.Fatalf("approved: %+v", o)
	}
}

// fakeProcRoot is a proc root whose tcp table has one LISTEN row.
func fakeProcRoot(t *testing.T, ap string, uid uint32) string {
	t.Helper()
	root := t.TempDir()
	_ = os.Mkdir(root+"/net", 0o700)
	a := netip.MustParseAddrPort(ap)
	b := a.Addr().As4()
	hexAddr := fmt.Sprintf("%02X%02X%02X%02X", b[3], b[2], b[1], b[0]) // little-endian host
	hdr := "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
	row := fmt.Sprintf("   0: %s:%04X 00000000:0000 0A 00000000:00000000 00:00000000 00000000 %5d        0 1 1\n", hexAddr, a.Port(), uid)
	_ = os.WriteFile(root+"/net/tcp", []byte(hdr+row), 0o600)
	_ = os.WriteFile(root+"/net/tcp6", []byte(hdr), 0o600)
	return root
}

func TestChangesAreDebounced(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	select {
	case <-e.m.Changes():
	default:
	}
	seq := e.m.cfg.Store.Snapshot().InventorySeq
	e.createTerminal("a")
	e.createTerminal("b")
	select {
	case <-e.m.Changes():
	case <-time.After(2 * time.Second):
		t.Fatal("no change notification")
	}
	if e.m.cfg.Store.Snapshot().InventorySeq <= seq {
		t.Fatal("inventory_seq not bumped")
	}
	_ = tmuxtest.Conf
}
