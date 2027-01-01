// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"os"
	"reflect"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// sessions is every terminal the holder has, by the name its record keeps.
func sessions(t *testing.T, e *env) []string {
	t.Helper()
	var out []string
	for _, id := range e.hold.terminals() {
		out = append(out, ptyholder.SessionPrefix+id)
	}
	return out
}

func TestIdempotencyKeyReplaysOrMismatches(t *testing.T) {
	parallel(t)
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

type verifierEnv struct {
	v      *protocol.PermitVerifier
	kid    string
	priv   ed25519.PrivateKey
	now    time.Time
	secret protocol.MachineSecret
}

type monoClock struct{}

func (monoClock) Now() time.Duration { return 0 }
func (monoClock) AfterFunc(time.Duration, func()) func() bool {
	return func() bool { return true }
}

func newVerifier(t *testing.T, e *env) *verifierEnv {
	t.Helper()
	_, priv, _ := ed25519.GenerateKey(nil)
	var km protocol.MachineSecret
	km[0] = 7
	return newVerifierWithKey(t, e, &verifierEnv{kid: "k1", priv: priv, now: e.now(), secret: km})
}

// The same machine after a restart: its anchor and secret are the ones it kept.
func newVerifierWithKey(t *testing.T, e *env, old *verifierEnv) *verifierEnv {
	t.Helper()
	anchors, _ := protocol.NewAnchorSet(map[string][]byte{old.kid: old.priv.Public().(ed25519.PublicKey)})
	v, err := protocol.NewPermitVerifier(protocol.VerifierConfig{
		CPOrigin: owner.Issuer, MachineID: machineID, KeyVersion: 1, Owner: owner,
		Policy: e.m.cfg.Store, Resources: e.m.ResourceExists, Clock: monoClock{},
		Secret: old.secret, SecretEpoch: 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	v.SetSession(protocol.Session{Anchors: anchors, CPTime: protocol.NewCPTime(e.now(), 0), Sharing: true})
	return &verifierEnv{v: v, kid: old.kid, priv: old.priv, now: old.now, secret: old.secret}
}

// The control plane's permit to relay request to this machine.
func (ve *verifierEnv) permit(t *testing.T, jti, key string, request []byte, epoch uint64) []byte {
	t.Helper()
	return ve.permitFor(t, protocol.ActMachineOperate, jti, key, request, epoch)
}

func (ve *verifierEnv) permitFor(t *testing.T, act protocol.Action, jti, key string, request []byte, epoch uint64) []byte {
	t.Helper()
	rqh := protocol.RequestHash(request)
	c := protocol.OperationClaims{
		PermitClaims: protocol.PermitClaims{Issuer: owner.Issuer, Audience: protocol.AudiencePrefix + machineID,
			Subject: owner.Subject, Tenant: owner.Tenant, PermitID: jti, IssuedAt: ve.now.Unix(), NotBefore: ve.now.Unix(),
			Expires: ve.now.Unix() + 60, PolicyEpoch: epoch, KeyVersion: 1, Resource: machineID, Action: act, Version: 1},
		OpKey: key, RequestHash: protocol.EncodeBase64URL(rqh[:]),
	}
	p, err := protocol.SignOperationPermit(c, ve.now, ve.kid, ve.priv)
	if err != nil {
		t.Fatal(err)
	}
	return []byte(p)
}

func (ve *verifierEnv) seal(t *testing.T, doc []byte) []byte {
	t.Helper()
	// The end a browser that waits a minute seals in.
	if head, _, _ := bytes.Cut(doc, []byte(`"args"`)); !bytes.Contains(head, []byte(`"not_after"`)) {
		doc = bytes.Replace(doc, []byte(`,"kind":`), fmt.Appendf(nil, `,"not_after":%d,"kind":`, time.Now().Add(time.Minute).UnixMilli()), 1)
	}
	r, err := ve.secret.SealRequest(ve.v.Binding(), doc)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// doc as the owner's browser sends it, sealed afresh, under a permit naming key.
func (ve *verifierEnv) verify(t *testing.T, key string, doc []byte) (protocol.VerifiedOperation, error) {
	t.Helper()
	req := ve.seal(t, doc)
	return ve.v.VerifyOperationRequest(ve.permit(t, randomID(), key, req, 0), req)
}

func TestVerifiedOperationRunsOnce(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	ve := newVerifier(t, e)
	req := []byte(fmt.Sprintf(`{"key":"K","not_after":%d,"kind":"terminal.create","target":{"kind":"machine","id":%q},"args":{"label":"t","cols":80,"rows":24}}`,
		time.Now().Add(time.Minute).UnixMilli(), machineID))
	if _, err := ve.verify(t, "L", req); err == nil {
		t.Fatal("a document under a permit for another key was accepted")
	}
	vop, err := ve.verify(t, "K", req)
	if err != nil {
		t.Fatal(err)
	}
	o := e.m.ApplyOperation(context.Background(), vop, wire.MaxVersion)
	if o.State != resource.OpSucceeded {
		t.Fatalf("verified request: %+v", o)
	}
	// A resend seals the same document again, under a new nonce: the same operation.
	vop2, err := ve.verify(t, "K", req)
	if err != nil {
		t.Fatal(err)
	}
	if o2 := e.m.ApplyOperation(context.Background(), vop2, wire.MaxVersion); o2.OpID != o.OpID {
		t.Fatalf("resend: %+v", o2)
	}
	if r := o.Reply(); r.Key != "K" || r.State != "succeeded" || r.Target == nil || r.Target.Kind != "terminal" {
		t.Fatalf("reply %+v", r)
	}
}

// Below the version for machines the operations on services and the access to them are ones this engine does not know: each is
// not found, and leaves nothing in the state.
func TestServiceAndLinkOperationsAreNotRunBelowTheirVersion(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	ve := newVerifier(t, e)
	const service = "svc_01ARZ3NDEKTSV4RRFFQ69G5FAV"
	before := e.m.cfg.Store.Snapshot()
	for _, c := range []struct {
		kind, act protocol.Action
		target    protocol.Ref
	}{
		{protocol.ActServiceCreate, protocol.ActMachineOperate, protocol.Ref{Kind: protocol.KindMachine, ID: machineID}},
		{protocol.ActServiceDelete, protocol.ActMachineOperate, protocol.Ref{Kind: protocol.KindService, ID: service}},
		{protocol.ActServiceRename, protocol.ActMachineOperate, protocol.Ref{Kind: protocol.KindService, ID: service}},
		{protocol.ActLinkGrant, protocol.ActMachineOperateRecent, protocol.Ref{Kind: protocol.KindService, ID: service}},
		{protocol.ActLinkRenew, protocol.ActMachineOperate, protocol.Ref{Kind: protocol.KindService, ID: service}},
		{protocol.ActLinkRevoke, protocol.ActMachineOperate, protocol.Ref{Kind: protocol.KindService, ID: service}},
		{protocol.ActLinkSet, protocol.ActMachineOperate, protocol.Ref{Kind: protocol.KindMachine, ID: machineID}},
		{protocol.ActLinkRemove, protocol.ActMachineOperate, protocol.Ref{Kind: protocol.KindMachine, ID: machineID}},
	} {
		req := ve.seal(t, fmt.Appendf(nil, `{"key":"K","kind":%q,"target":{"kind":%q,"id":%q},"args":{}}`, c.kind, c.target.Kind, c.target.ID))
		vop, err := ve.v.VerifyOperationRequest(ve.permitFor(t, c.act, randomID(), "K", req, 0), req)
		if err != nil {
			t.Fatalf("%s: %v", c.kind, err)
		}
		want := Outcome{Key: "K", State: resource.OpFailed, Error: resource.NotFound()}
		if o := e.m.ApplyOperation(context.Background(), vop, wire.VersionMachines-1); !reflect.DeepEqual(o, want) {
			t.Errorf("%s: %+v, want %+v", c.kind, o, want)
		}
	}
	if after := e.m.cfg.Store.Snapshot(); !reflect.DeepEqual(after, before) {
		t.Errorf("the state changed: %+v, was %+v", after, before)
	}
}

// A lower hello_ack epoch must not lower policy_epoch_max.
func TestRevocationSurvivesRestart(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("t")
	ve := newVerifier(t, e)
	req := ve.seal(t, []byte(fmt.Sprintf(`{"key":"K","kind":"terminal.stop","target":{"kind":"terminal","id":%q},"args":{}}`, id)))
	jti := randomID()
	p := ve.permit(t, jti, "K", req, 2)
	if err := e.m.PolicyRevoke(2, []string{jti}, e.now()); err != nil {
		t.Fatal(err)
	}
	e.restart()
	ve = newVerifierWithKey(t, e, ve)
	_, err := ve.v.VerifyOperationRequest(p, req)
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

func TestWriteAheadAndRestart(t *testing.T) {
	parallel(t)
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

func TestPerResourceSerialisation(t *testing.T) {
	parallel(t)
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

// flaky is the holder's provider with a holder that, while down is set, cannot be reached.
type flaky struct {
	*ptyholder.Provider
	mu   sync.Mutex
	down error
}

func (f *flaky) err() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.down
}

func (f *flaky) set(err error) {
	f.mu.Lock()
	f.down = err
	f.mu.Unlock()
}

func (f *flaky) Observe(ctx context.Context, recorded map[string]resource.TerminalLocal) (map[string]resource.TerminalStatus, []string, error) {
	if err := f.err(); err != nil {
		return map[string]resource.TerminalStatus{}, nil, err
	}
	return f.Provider.Observe(ctx, recorded)
}

func (f *flaky) Adopt(ctx context.Context, id string) (resource.TerminalStatus, error) {
	if err := f.err(); err != nil {
		return resource.TerminalStatus{}, err
	}
	return f.Provider.Adopt(ctx, id)
}

func (e *env) flaky() *flaky {
	f := &flaky{Provider: e.hold.Provider()}
	e.terminals = func() provider.TerminalProvider { return f }
	return f
}

var holderDown = resource.Errorf(resource.ErrUnavailable, "terminal service is unavailable", "dial unix: connection refused")

func TestTransientIsNotLost(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	f := e.flaky()
	e.restart()
	id := e.createTerminal("t")
	f.set(holderDown)
	for i := 0; i < 3; i++ {
		e.m.Reconcile(context.Background())
		r := e.row(id)
		if r.Terminal.Status.State != resource.TermRunning || !r.Terminal.Status.Unavailable {
			t.Fatalf("cycle %d: %+v", i, r.Terminal.Status)
		}
	}
	f.set(nil)
	e.m.Reconcile(context.Background())
	if r := e.row(id); r.Terminal.Status.State != resource.TermRunning || r.Terminal.Status.Unavailable {
		t.Fatalf("after recovery: %+v", r.Terminal.Status)
	}
}

// The point of keeping terminals in a holder: an engine that restarts finds its terminals
// again, each with the same shell and with what it showed before. The shell is asked for a
// variable only it holds, and the new attachment's snapshot for a line printed before the
// restart.
func TestEngineRestartKeepsShellsAndHistory(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("t")
	s, _ := e.attach(id)
	out := collect(s)
	if _, err := s.Write([]byte("KEPT=shell-$$; echo printed-before-$((6*7)); echo pid-$$-end\r")); err != nil {
		t.Fatal(err)
	}
	pidRe := regexp.MustCompile(`pid-(\d+)-end`)
	var pid string
	if !eventually(10*time.Second, func() bool {
		if m := pidRe.FindStringSubmatch(out.text()); m != nil {
			pid = m[1]
		}
		return pid != ""
	}) {
		t.Fatalf("the shell never said its pid: %q", out.text())
	}
	local := e.row(id).Terminal.Local

	// The engine goes, with every attachment; the holder is not told and stays.
	e.restart()
	select {
	case <-s.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("the old engine's attachment outlived it")
	}
	if r := e.row(id); r.Terminal.Status.State != resource.TermRunning || r.Terminal.Status.Unavailable || r.Terminal.Local != local {
		t.Fatalf("after the engine's restart: %+v %+v", r.Terminal.Status, r.Terminal.Local)
	}
	s2, _ := e.attach(id)
	defer s2.Close()
	out2 := collect(s2)
	if !eventually(10*time.Second, func() bool { return out2.has("printed-before-42") }) {
		t.Fatalf("the snapshot after the restart lacks what was printed before it: %q", out2.text())
	}
	if _, err := s2.Write([]byte("echo \"still-$KEPT-$$\"\r")); err != nil {
		t.Fatal(err)
	}
	if want := "still-shell-" + pid + "-" + pid; !eventually(10*time.Second, func() bool { return out2.has(want) }) {
		t.Fatalf("not the same shell after the restart (want %q): %q", want, out2.text())
	}
}

func TestRestartAndLost(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("t")
	e.restart()
	e.m.Reconcile(context.Background())
	if r := e.row(id); r.Terminal.Status.State != resource.TermRunning {
		t.Fatalf("after engine restart: %+v", r.Terminal.Status)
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

	// The holder ends and another run of it begins: the shells went with the first. The new
	// run announces itself, which is all it takes for the record to say lost.
	id2 := e.createTerminal("u")
	s2, _ := e.attach(id2)
	// Read as a frame reads: the engine holds two DATs for an attachment, and one whose browser
	// takes nothing is left with its push until the browser does.
	collect(s2)
	e.hold.stop()
	select {
	case <-s2.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("an attachment outlived its holder")
	}
	e.m.Reconcile(context.Background())
	if r := e.row(id2); r.Terminal.Status.State != resource.TermRunning || !r.Terminal.Status.Unavailable {
		t.Fatalf("with the holder down the terminal is not known to be lost: %+v", r.Terminal.Status)
	}
	e.hold.start()
	select {
	case <-e.m.kick:
	case <-time.After(5 * time.Second):
		t.Fatal("a new run of the holder did not prompt the reconciler")
	}
	e.m.Reconcile(context.Background())
	if r := e.row(id2); r.Terminal.Status.State != resource.TermLost {
		t.Fatalf("after the holder's restart: %+v", r.Terminal.Status)
	}
	if err := openTerm(e, e.lease(trm(id2), protocol.ActTerminalAttach), trm(id2)); resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("attach to a lost terminal: %v", err)
	}
}

// With no holder to reach, a terminal cannot be made, and the refusal says so in words that
// are the engine's own; so does the capability, which the dashboard shows. Nothing of why
// (a path, an errno) leaves the machine.
func TestCreateRefusedWithoutAHolder(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("t")
	e.hold.stop()
	o := e.op("k", resource.OpTerminalCreate, machine, `{"label":"x","cols":80,"rows":24}`)
	if o.Error == nil || o.Error.Code != resource.ErrUnavailable || o.Error.Message != "terminal service is unavailable" {
		t.Fatalf("create: %+v", o)
	}
	if r := o.Reply(); r.Error == nil || strings.Contains(fmt.Sprintf("%+v", *r.Error), "holder.sock") {
		t.Fatalf("the result: %+v", r.Error)
	}
	c := e.m.Hello(context.Background()).Capabilities[0]
	if c.Provider != "holder" || c.Available || c.Reason != "terminal service is not running" {
		t.Fatalf("capability: %+v", c)
	}
	if err := openTerm(e, e.lease(trm(id), protocol.ActTerminalAttach), trm(id)); resource.CodeOf(err) != resource.ErrUnavailable {
		t.Fatalf("attach: %v", err)
	}

	// An engine that was given no holder at all answers the same way.
	e.terminals = func() provider.TerminalProvider { return noHolder{} }
	e.restart()
	o = e.op("k2", resource.OpTerminalCreate, machine, `{"label":"y","cols":80,"rows":24}`)
	if o.Error == nil || o.Error.Code != resource.ErrUnavailable || o.Error.Message != "terminal service is not running" {
		t.Fatalf("create with no holder: %+v", o)
	}
}

func TestNewerSchemaStateDegrades(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("t")
	newer := []byte(`{"schema":5,"resources":"opaque"}`)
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

func TestAdoptionAfterStateLoss(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("mine")
	oldState := e.m.cfg.Store.Snapshot().StateID
	stranger := resource.NewID(resource.PrefixTerminal, time.Now())
	if _, _, err := e.hold.c.Create(context.Background(), stranger, "", 80, 24); err != nil {
		t.Fatal(err)
	}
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
	if n := len(sessions(t, e)); n != 2 {
		t.Fatalf("a terminal was ended: %v", sessions(t, e))
	}
	s, _ := e.attach(id)
	_ = s.Close()
	snap, _ := e.m.Snapshot()
	if snap.StateID != h.StateID || snap.Resources[0].Recovered == nil || !*snap.Resources[0].Recovered {
		t.Fatalf("snapshot: %+v", snap)
	}
}

func TestAppLifecycle(t *testing.T) {
	parallel(t)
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
	for _, args := range []string{`{"label":"x","port":0}`, `{"label":"x","port":65536}`, `{"label":"x","port":80,"addr":"10.0.0.1"}`,
		`{"label":"x","port":80,"addr":"localhost"}`, `{"label":"x","port":80,"addr":"::ffff:127.0.0.1"}`, `{"label":"x","port":80,"addr":"127.0.0.2"}`,
		`{"label":"x","port":80,"addr":"0.0.0.0"}`, `{"label":"x","port":80,"addr":"::"}`, `{"label":"x","port":80,"addr":"::1%lo"}`, `{"label":"x","port":80,"addr":"169.254.169.254"}`} {
		if o := e.op(randomID(), resource.OpAppCreate, machine, args); o.Error == nil || o.Error.Code != resource.ErrInvalidArgument {
			t.Errorf("%s: %+v", args, o)
		}
	}
}

func TestAppCreateForeignListener(t *testing.T) {
	parallel(t)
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
	if r := o.Reply(); r.Error.Listener == nil || r.Error.Listener.UID != 4242 {
		t.Fatalf("result: %+v", r)
	}
	o = e.op("k2", resource.OpAppCreate, machine, fmt.Sprintf(`{"label":"web","port":%d,"listener_uid":4242}`, p))
	if o.State != resource.OpSucceeded {
		t.Fatalf("approved: %+v", o)
	}
}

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
