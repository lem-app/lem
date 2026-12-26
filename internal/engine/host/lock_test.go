// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"crypto/ecdh"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/gate"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// A machine, its owner's browser and passkeys, and the machine's wall clock, moved by hand.
type lockRig struct {
	*harness
	ahead          atomic.Int64
	lock           *locktest.Lock
	passkey, other *locktest.Passkey
	browser        *locktest.Browser
	// Whether the browser asks for the names of the lock's passkeys.
	names bool
}

func newLockRig(t *testing.T, o harnessOpts) *lockRig {
	t.Helper()
	r := &lockRig{passkey: locktest.NewPasskey(), other: locktest.NewPasskey(), browser: locktest.NewBrowser()}
	o.wall, o.fakeClock = r.now, true
	r.harness = newHarness(t, o)
	return r
}

func (r *lockRig) now() time.Time { return time.Now().Add(time.Duration(r.ahead.Load())) }

func (r *lockRig) machine() lock.Machine {
	return lock.Machine{CPOrigin: r.cp.origin, MachineID: testMachine, KeyVersion: 1}
}

func (r *lockRig) box() protocol.SecretBinding {
	return protocol.SecretBinding{CPOrigin: r.cp.origin, MachineID: testMachine, KeyVersion: 1}
}

func (r *lockRig) lockKey() []byte {
	r.t.Helper()
	k, err := r.secret().LockKey(r.binding())
	if err != nil {
		r.t.Fatal(err)
	}
	return k.PublicKey().Bytes()
}

func (r *lockRig) shown(b []byte) string {
	r.t.Helper()
	s, err := protocol.SealLockShown(r.box(), r.lockKey(), b)
	if err != nil {
		r.t.Fatal(err)
	}
	return protocol.EncodeBase64URL(s)
}

// What b shows for one connection, bent by bend before it is signed.
func (r *lockRig) proves(lb *locktest.Browser, bend func(*lock.ConnectionProof)) func(*browser, string) string {
	return func(b *browser, offer string) string {
		host, err := protocol.ParseSDPFingerprint(offer)
		if err != nil {
			r.t.Error(err)
		}
		p := lock.ConnectionProof{Machine: r.machine(), Head: r.lock.Head(), ConnectionID: b.cid, PermitHash: sha256.Sum256([]byte(b.permit)),
			Resource: b.o.res, Action: string(protocol.ActTerminalAttach), HostFingerprint: host, BrowserFingerprint: b.fp}
		if bend != nil {
			bend(&p)
		}
		return r.shown(r.lock.Connection(lb, p))
	}
}

func (r *lockRig) enter(lb *locktest.Browser) *browser {
	r.t.Helper()
	return r.establish(browserOpts{res: trmA, lock: r.proves(lb, nil)})
}

func (r *lockRig) refused(what string, o browserOpts, code string) {
	r.t.Helper()
	srds := r.srds.Load()
	o.res = trmA
	b := r.newBrowser(o)
	e := r.expectConnError(b.cid)
	if e.Code != "rejected" || e.Reason != string(protocol.ReasonPrincipal) || e.Lock != code {
		r.t.Errorf("%s: %+v, want lock %q", what, e, code)
	}
	if r.srds.Load() != srds || slices.Contains(r.sent(b.cid), "established") {
		r.t.Errorf("%s: it got past the answer", what)
	}
}

func knows(*browser, string) string { return "AA" }

type lockOp struct {
	key, doc string
	end      uint64
	request  []byte
}

func (r *lockRig) op(key, kind, args string) lockOp {
	r.t.Helper()
	end := uint64(r.now().Add(time.Minute).UnixMilli())
	target := fmt.Sprintf(`{"kind":"machine","id":"%s"}`, testMachine)
	if kind == "terminal.stop" || kind == "share.grant" {
		target = `{"kind":"terminal","id":"` + trmA + `"}`
	}
	doc := fmt.Sprintf(`{"key":"%s","not_after":%d,"kind":"%s","target":%s,"args":%s}`, key, end, kind, target, args)
	return lockOp{key: key, doc: doc, end: end, request: r.seal(doc)}
}

func (r *lockRig) opProof(b *locktest.Browser, o lockOp) string {
	return r.shown(r.lock.Operation(b, lock.OperationProof{Machine: r.machine(), Head: r.lock.Head(),
		RequestHash: protocol.RequestHash(o.request), Key: o.key, NotAfter: o.end}))
}

func (r *lockRig) operate(o lockOp, shown string) (*wire.OperationRequestMsg, *wire.OperationResult) {
	r.t.Helper()
	m := r.opMsg(o.request, o.key)
	m.Lock = shown
	r.sendOp(m)
	return m, r.result(m.ID)
}

// Lock.start as the owner's browser sends it. The reply comes under the secret from before.
func (r *lockRig) start(l *locktest.Lock) *wire.OperationResult {
	r.t.Helper()
	r.lock = l
	args, err := json.Marshal(l.StartArgs())
	if err != nil {
		r.t.Fatal(err)
	}
	o := r.op("lock-start", "lock.start", string(args))
	km, b := r.secret(), r.binding()
	_, res := r.operate(o, r.opProof(r.browser, o))
	if res.Sealed == "" {
		r.t.Fatalf("lock.start: %+v", res)
	}
	sealed, _ := protocol.DecodeBase64URL(res.Sealed)
	pt, err := km.OpenReply(b, o.request, sealed)
	var reply wire.OperationReply
	if err != nil || json.Unmarshal(pt, &reply) != nil || reply.State != "succeeded" {
		r.t.Fatalf("lock.start: %s %v", pt, err)
	}
	return res
}

func (r *lockRig) turnOn() {
	r.t.Helper()
	r.start(locktest.New(r.cp.owner.Subject, r.passkey, r.browser, r.now(), time.Hour, r.other))
}

func (r *lockRig) ran() (n int) {
	r.res.mu.Lock()
	defer r.res.mu.Unlock()
	return len(r.res.ops)
}

// ask is one lock.request and the machine's signed answer, opened.
func (r *lockRig) ask(from uint32, take *wire.LockTake) wire.LockReport {
	r.t.Helper()
	priv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		r.t.Fatal(err)
	}
	q := protocol.LockRequest{EPK: priv.PublicKey().Bytes(), From: from}
	if take != nil {
		b, _ := json.Marshal(take)
		if q.Take, err = protocol.SealLockTake(r.box(), r.lockKey(), b); err != nil {
			r.t.Fatal(err)
		}
	}
	raw := q.Encode()
	res := r.askRaw(raw, func(c *protocol.OperationClaims) {
		h := protocol.LockRequestHash(raw)
		c.RequestHash = protocol.EncodeBase64URL(h[:])
	})
	sealed, _ := protocol.DecodeBase64URL(res.Sealed)
	sig, _ := protocol.DecodeBase64URL(res.Sig)
	pub := r.key.Public()
	if !protocol.VerifyLockReport(pub[:], r.box(), raw, sealed, sig) {
		r.t.Fatalf("the report is not the machine's: %+v", res)
	}
	b, err := protocol.OpenLockReport(r.box(), priv, sealed)
	var rep wire.LockReport
	if err != nil || json.Unmarshal(b, &rep) != nil {
		r.t.Fatalf("the report: %s %v", b, err)
	}
	return rep
}

func (r *lockRig) askRaw(raw []byte, mut func(*protocol.OperationClaims)) *wire.LockResult {
	r.t.Helper()
	m := &wire.LockRequestMsg{Envelope: env(), Request: protocol.EncodeBase64URL(raw), Permit: r.cp.opPermit(r.t, nil, "l", mut), Names: r.names}
	r.session().send(m)
	return r.expect(func(v any) bool {
		a, ok := v.(*wire.LockResult)
		return ok && a.RequestID == m.ID
	}, "lock.result").(*wire.LockResult)
}

func (r *lockRig) change(p *locktest.Passkey, bend func(*lock.Trust)) {
	r.t.Helper()
	c := r.lock.Change(p, bend)
	t := locktest.Take(r.lock.Head(), c)
	if rep := r.ask(1, &t); rep.Refused != "" || rep.Head != t.Head {
		r.t.Fatalf("a change: %+v", rep)
	}
}

func (r *lockRig) closedFor(b *browser, code string) {
	r.t.Helper()
	if c := r.expectClosed(b.cid); c.Reason != "revoked" || c.Lock != code {
		r.t.Errorf("the session ended with %+v, want lock %q", c, code)
	}
}

// With Lock off nothing is asked of a browser, whether or not it knows of Lock.
func TestLockOffAsksNothing(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{})
	r.establish(browserOpts{res: trmA})
	r.establish(browserOpts{res: trmA, lock: knows})
	for _, shown := range []string{"", "AA"} {
		o := r.op("k"+shown, "terminal.create", `{"label":"work","cols":80,"rows":24}`)
		m, res := r.operate(o, shown)
		if reply := r.opened(m, res); reply.State != "succeeded" {
			t.Errorf("an operation: %+v", reply)
		}
		s, _ := r.secretRequest(nil)
		s.Lock = shown
		r.session().send(s)
		if a := r.secretResult(s.ID); a.Sealed == "" || a.Epoch != 1 || a.Lock != "" {
			t.Errorf("the secret: %+v", a)
		}
	}
	if rep := r.ask(0, nil); rep.State != "off" || rep.LockID != "" {
		t.Errorf("reported %+v", rep)
	}
}

func TestLockedMachineTakesNoPermitAlone(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{})
	old, knowing := r.establish(browserOpts{res: trmA}), r.establish(browserOpts{res: trmA, lock: knows})
	km := r.secret()
	r.turnOn()
	r.closedFor(old, "")
	r.closedFor(knowing, "pass_required")
	if r.secret() == km {
		t.Fatal("the operation secret a browser had before Lock is still the machine's")
	}
	r.enter(r.browser)

	r.refused("a permit from the control plane alone", browserOpts{}, "")
	r.refused("a browser with no pass", browserOpts{lock: knows}, "pass_required")
	thief := locktest.NewBrowser()
	thief.Pass = r.browser.Pass
	r.refused("the pass, without its key", browserOpts{lock: r.proves(thief, nil)}, "pass_required")
	var seen string
	b := r.establish(browserOpts{res: trmA, lock: func(b *browser, offer string) string {
		seen = r.proves(r.browser, nil)(b, offer)
		return seen
	}})
	b.waitOpen()
	r.refused("a proof seen before", browserOpts{lock: func(*browser, string) string { return seen }}, "pass_required")
	for what, bend := range map[string]func(*lock.ConnectionProof){
		"machine":             func(p *lock.ConnectionProof) { p.Machine.MachineID = "m_other" },
		"connection":          func(p *lock.ConnectionProof) { p.ConnectionID = b.cid },
		"permit":              func(p *lock.ConnectionProof) { p.PermitHash = sha256.Sum256([]byte(b.permit)) },
		"resource":            func(p *lock.ConnectionProof) { p.Resource = trmB },
		"action":              func(p *lock.ConnectionProof) { p.Action = string(protocol.ActTerminalView) },
		"machine certificate": func(p *lock.ConnectionProof) { p.HostFingerprint[0]++ },
		"browser certificate": func(p *lock.ConnectionProof) { p.BrowserFingerprint = b.fp },
	} {
		r.refused("a proof for another "+what, browserOpts{lock: r.proves(r.browser, bend)}, "pass_required")
	}
}

// A guest's terminal ends when Lock goes on, and no guest comes in after.
func TestLockedMachineTakesNoGuest(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{cp: sharingCP})
	r.barrier()
	r.share(protocol.RoleTerminalViewer, time.Hour)
	guest := browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalView)}
	g := r.establish(guest)
	r.turnOn()
	r.closedFor(g, "")
	r.refused("a guest", guest, "")
	guest.lock = r.proves(r.browser, func(p *lock.ConnectionProof) { p.Action = string(protocol.ActTerminalView) })
	r.refused("a guest with the owner's own proof", guest, "")

	doc := fmt.Sprintf(`{"key":"key-g","kind":"share.grant","target":{"kind":"terminal","id":"%s"},"not_after":%d,"args":{}}`,
		trmA, r.now().Add(time.Minute).UnixMilli())
	before := r.ran()
	m := &wire.OperationRequestMsg{Request: protocol.EncodeBase64URL([]byte(doc)), Permit: r.cp.opPermit(t, []byte(doc), "key-g",
		func(c *protocol.OperationClaims) { c.Action, c.Resource = protocol.ActShareGrant, trmA })}
	r.sendOp(m)
	if res := r.result(m.ID); !r.refusedClear(res) || res.Lock != "pass_required" || r.ran() != before {
		t.Errorf("the control plane's own share.grant: %+v", res)
	}
}

func TestLockedMachineRunsOnlyProvenOperations(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{})
	r.turnOn()
	const args = `{"label":"work","cols":80,"rows":24}`
	refused := func(what string, o lockOp, shown, code string) {
		t.Helper()
		before := r.ran()
		if _, res := r.operate(o, shown); !r.refusedClear(res) || res.Lock != code {
			t.Errorf("%s: %+v, want lock %q", what, res, code)
		}
		if r.ran() != before {
			t.Errorf("%s: it ran", what)
		}
	}
	o, p := r.op("key-1", "terminal.create", args), r.op("key-2", "terminal.create", args)
	refused("no proof, from a browser that knows nothing of Lock", o, "", "")
	refused("no proof", o, "AA", "pass_required")
	refused("another request's proof", o, r.opProof(r.browser, p), "pass_required")

	// The control plane's word for a recent sign-in is no pass.
	restart := r.op("key-r", "terminals.restart", `{}`)
	recent := func(shown string) (*wire.OperationRequestMsg, *wire.OperationResult) {
		m := &wire.OperationRequestMsg{Request: protocol.EncodeBase64URL(restart.request), Lock: shown,
			Permit: r.cp.opPermit(t, restart.request, restart.key, func(c *protocol.OperationClaims) { c.Action = protocol.ActMachineOperateRecent })}
		r.sendOp(m)
		return m, r.result(m.ID)
	}
	if _, res := recent(""); !r.refusedClear(res) || r.ran() != 0 {
		t.Errorf("terminals.restart without a pass: %+v, ran %d", res, r.ran())
	}

	// One that does not open says nothing under the machine's signature and is not remembered.
	torn := o
	torn.request = slices.Clone(o.request)
	torn.request[len(torn.request)-1] ^= 1
	refused("one that does not open", torn, r.opProof(r.browser, torn), "ask_again")
	if _, there := r.engine.replies.get(protocol.RequestHash(torn.request)); there || !r.engine.replies.begin(protocol.RequestHash(torn.request)) {
		t.Error("one that does not open has a place among the answers")
	}

	// None of those was remembered: the same request with its proof runs.
	m, res := r.operate(o, r.opProof(r.browser, o))
	if reply := r.opened(m, res); reply.State != "succeeded" {
		t.Fatalf("with its proof: %+v", reply)
	}
	// Sent again, its answer is for whoever proves it, and it does not run twice.
	refused("one that ran, without a proof", o, "AA", "pass_required")
	if _, again := r.operate(o, r.opProof(r.browser, o)); again.Sealed != res.Sealed || r.ran() != 1 {
		t.Errorf("sent again: %+v, ran %d times", again, r.ran())
	}

	s, _ := r.secretRequest(nil)
	s.Lock = "AA"
	r.session().send(s)
	if a := r.secretResult(s.ID); a.Sealed != "" || a.Lock != "pass_required" {
		t.Errorf("the secret on a permit alone: %+v", a)
	}
	s, priv := r.secretRequest(nil)
	s.Lock = r.shown(r.lock.Secret(r.browser, lock.SecretProof{Machine: r.machine(), Head: r.lock.Head(),
		RequestHash: protocol.SecretRequestHash(priv.PublicKey().Bytes())}))
	r.session().send(s)
	a := r.secretResult(s.ID)
	sealed, _ := protocol.DecodeBase64URL(a.Sealed)
	if km, err := protocol.OpenSecret(priv, r.box(), a.Epoch, sealed); err != nil || km != r.secret() || a.Epoch != 2 {
		t.Errorf("the secret for its proof: %+v %v", a, err)
	}
}

// The control plane keeps a request that ran, with its proof, and brings it again after a restart,
// when the machine's memory of its answers is gone.
func TestLockedMachineRunsAnOperationOnceOverARestart(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{})
	r.turnOn()
	logged := r.op("key-1", "terminal.create", `{"label":"work","cols":80,"rows":24}`)
	unlogged := r.op("key-2", "machine.update", `{"version":"9.9.9"}`)
	proofs := map[string]string{logged.key: r.opProof(r.browser, logged), unlogged.key: r.opProof(r.browser, unlogged)}
	for _, o := range []lockOp{logged, unlogged} {
		m, res := r.operate(o, proofs[o.key])
		if reply := r.opened(m, res); reply.State != "succeeded" {
			t.Fatalf("%s: %+v", o.key, reply)
		}
	}
	r.restart()
	r.res.mu.Lock()
	r.res.noLog = true
	r.res.mu.Unlock()
	m, res := r.operate(unlogged, proofs[unlogged.key])
	if reply := r.opened(m, res); reply.State != "failed" || reply.Error == nil || reply.Error.Code != "interrupted" {
		t.Errorf("an update brought again: %+v", reply)
	}
	if n := r.ran(); n != 2 {
		t.Errorf("%d operations ran, want 2", n)
	}
	// One the operation log has is answered from there.
	r.res.mu.Lock()
	r.res.noLog = false
	r.res.mu.Unlock()
	m, res = r.operate(logged, proofs[logged.key])
	if reply := r.opened(m, res); reply.State != "succeeded" {
		t.Errorf("a create brought again: %+v", reply)
	}
}

func TestLockEndsSessions(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{})
	r.turnOn()
	// Nothing but time: no Change has been taken that would look at every session.
	second := locktest.NewBrowser()
	r.lock.Grant(r.other, second, r.now(), 10*time.Minute)
	alone := r.enter(second)
	r.ahead.Store(int64(10 * time.Minute))
	r.clock.Advance(time.Minute)
	r.closedFor(alone, "pass_ended")
	r.ahead.Store(0)
	r.lock.Grant(r.other, second, r.now(), 10*time.Minute)
	mine, theirs := r.enter(r.browser), r.enter(second)

	r.change(r.passkey, locktest.Add(locktest.NewPasskey()))
	r.barrier()
	for _, b := range []*browser{mine, theirs} {
		if got := r.sent(b.cid); got[len(got)-1] != "established" && got[len(got)-1] != "ice" {
			t.Fatalf("a passkey added ended a session: %v", got)
		}
	}

	r.ahead.Store(int64(10 * time.Minute))
	r.clock.Advance(time.Minute)
	r.closedFor(theirs, "pass_ended")
	r.refused("a pass that is over", browserOpts{lock: r.proves(second, nil)}, "pass_ended")

	r.lock.Grant(r.other, second, r.now(), 10*time.Minute)
	theirs = r.enter(second)
	km := r.secret()
	r.change(r.passkey, locktest.Remove(1))
	r.closedFor(theirs, "pass_required")
	r.closedFor(mine, "pass_required")
	if r.secret() == km {
		t.Error("a removed passkey's browser still has the operation secret")
	}

	r.lock.Grant(r.passkey, r.browser, r.now(), time.Hour)
	mine, km = r.enter(r.browser), r.secret()
	r.change(r.passkey, locktest.NewEpoch)
	r.closedFor(mine, "pass_required")
	if r.secret() == km {
		t.Error("the operation secret outlived its epoch")
	}
	r.refused("a pass of the epoch before", browserOpts{lock: r.proves(r.browser, nil)}, "pass_required")

	r.lock.Grant(r.passkey, r.browser, r.now(), time.Hour)
	mine = r.enter(r.browser)
	r.change(r.passkey, locktest.TurnOff)
	r.establish(browserOpts{res: trmA})
	if got := r.sent(mine.cid); slices.ContainsFunc(got, func(s string) bool { return strings.HasPrefix(s, "closed:") }) {
		t.Errorf("Lock off ended a session: %v", got)
	}
	r.idle("a session, once Lock is off")
}

// Nothing arms a timer while the clock stands still.
func (r *lockRig) idle(what string) {
	r.t.Helper()
	armed := func() int {
		r.clock.mu.Lock()
		defer r.clock.mu.Unlock()
		return len(r.clock.timers)
	}
	r.barrier()
	before := armed()
	for range 50 {
		r.barrier()
	}
	if n := armed() - before; n > 0 {
		r.t.Errorf("%s: %d timers armed with no time gone by", what, n)
	}
}

// Lock goes on while a browser let in before is still shaking hands.
func TestLockTurnedOnDuringAHandshake(t *testing.T) {
	parallel(t)
	at, on := make(chan struct{}), make(chan struct{})
	var once atomic.Bool
	r := newLockRig(t, harnessOpts{hooks: hooks{beforeCertCheck: func() {
		if once.CompareAndSwap(false, true) {
			close(at)
			<-on
		}
	}}})
	b := r.newBrowser(browserOpts{res: trmA, lock: knows})
	<-at
	r.turnOn()
	close(on)
	if e := r.expectConnError(b.cid); e.Lock != "pass_required" || slices.Contains(r.sent(b.cid), "established") {
		t.Fatalf("%+v %v", e, r.sent(b.cid))
	}
}

// The lock.start runs beside the answer: it comes on after the verdict and looks through the
// sessions before this one is marked as let in.
func TestLockTurnedOnBesideAVerdict(t *testing.T) {
	parallel(t)
	var turnOn atomic.Value
	r := newLockRig(t, harnessOpts{hooks: hooks{afterVerdict: func() {
		if f, ok := turnOn.Swap(func() {}).(func()); ok {
			f()
		}
	}}})
	done := make(chan error, 1)
	turnOn.Store(func() {
		l := locktest.New(r.cp.owner.Subject, r.passkey, r.browser, r.now(), time.Hour)
		r.lock = l
		o := r.op("lock-start", "lock.start", "{}")
		done <- r.engine.gate.Start(l.StartArgs(), protocol.OpenedOperation{RequestHash: protocol.RequestHash(o.request), Key: o.key, NotAfter: o.end}, r.opProof(r.browser, o))
		r.engine.recheckAll()
	})
	b := r.newBrowser(browserOpts{res: trmA, lock: knows})
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if e := r.expectConnError(b.cid); e.Lock != "pass_required" || slices.Contains(r.sent(b.cid), "established") {
		t.Fatalf("%+v %v", e, r.sent(b.cid))
	}
}

func TestLockReport(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{})
	r.turnOn()
	rep := r.ask(0, nil)
	if rep.State != "on" || rep.LockID != protocol.EncodeBase64URL(r.lock.ID[:]) || rep.First != locktest.Text(r.lock.First) || rep.Seq != 1 {
		t.Fatalf("%+v", rep)
	}
	fork := *r.lock
	other := fork.Change(r.passkey, locktest.NewEpoch)
	r.change(r.passkey, locktest.Add(locktest.NewPasskey()))
	take := locktest.Take(fork.Head(), other)
	if rep := r.ask(2, &take); rep.Refused != "fork" || rep.Seq != 2 {
		t.Errorf("another branch: %+v", rep)
	}
	raw := make([]byte, 80)
	if a := r.askRaw(raw, nil); a.Sealed != "" || a.Reason == "" {
		t.Errorf("no request: %+v", a)
	}
	priv, _ := ecdh.P256().GenerateKey(rand.Reader)
	raw = protocol.LockRequest{EPK: priv.PublicKey().Bytes()}.Encode()
	bound := func(c *protocol.OperationClaims) {
		h := protocol.LockRequestHash(raw)
		c.RequestHash = protocol.EncodeBase64URL(h[:])
	}
	if a := r.askRaw(raw, func(c *protocol.OperationClaims) { bound(c); c.Subject = guestSub }); a.Sealed != "" || a.Reason == "" {
		t.Errorf("a guest asks: %+v", a)
	}
	if a := r.askRaw(raw, nil); a.Sealed != "" || a.Reason == "" {
		t.Errorf("under another request's permit: %+v", a)
	}
	if a := r.askRaw(raw, func(c *protocol.OperationClaims) { bound(c); c.Action, c.Resource = protocol.ActShareGrant, trmA }); a.Sealed != "" || a.Reason != "scope" {
		t.Errorf("under a permit for something else: %+v", a)
	}
}

// The lock is on disk and the write after it fails: it will be in force, so the machine's journal
// says who turned it on, whatever the browser is told.
func TestLockHalfWrittenIsLogged(t *testing.T) {
	parallel(t)
	var logs syncBuffer
	r := newLockRig(t, harnessOpts{logTo: &logs})
	full := filepath.Join(r.dir.Path(), "lock.exists.tmp")
	if err := os.Mkdir(full, 0o700); err != nil {
		t.Fatal(err)
	}
	r.lock = locktest.New(r.cp.owner.Subject, r.passkey, r.browser, r.now(), time.Hour)
	args, err := json.Marshal(r.lock.StartArgs())
	if err != nil {
		t.Fatal(err)
	}
	o := r.op("lock-start", "lock.start", string(args))
	if _, res := r.operate(o, r.opProof(r.browser, o)); res.Sealed == "" || res.Lock != "" {
		t.Fatalf("lock.start: %+v", res)
	}
	r.newsTold()
	if want := "turned on with passkey " + r.passkey.Entry().Name(); !strings.Contains(logs.String(), want) {
		t.Errorf("not in the log: %s", want)
	}
	r.refused("while the disk is full", browserOpts{lock: knows}, "unwritable")
	if err := os.Remove(full); err != nil {
		t.Fatal(err)
	}
	r.refused("once it is not", browserOpts{lock: knows}, "pass_required")
	r.change(r.passkey, locktest.NewEpoch)
	if e := r.lock.State.Trust().Epoch; !strings.Contains(logs.String(), "epoch "+hex.EncodeToString(e[:8])+",") {
		t.Errorf("a new epoch is not in the log by its first bytes: %x", e)
	}
}

// The person at the machine, while the engine runs.
func TestUnlockBesideTheEngine(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{})
	r.turnOn()
	if err := r.dir.WriteFile(gate.File, []byte("{")); err != nil {
		t.Fatal(err)
	}
	r.refused("a damaged file", browserOpts{lock: knows}, "unreadable")
	if rep := r.ask(0, nil); rep.State != "unreadable" {
		t.Errorf("reported %+v", rep)
	}
	if err := gate.Forget(r.dir); err != nil {
		t.Fatal(err)
	}
	r.establish(browserOpts{res: trmA})
	o := r.op("key-1", "terminal.create", `{"label":"work","cols":80,"rows":24}`)
	m, res := r.operate(o, "")
	if reply := r.opened(m, res); reply.State != "succeeded" {
		t.Errorf("an operation under the secret from after: %+v", reply)
	}
}

// A control plane from before Lock is told nothing it does not know: the fake one here checks each
// message against its version's contract.
func TestLockBelowItsVersion(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{})
	r.turnOn()
	in := r.enter(r.browser)
	r.cp.mu.Lock()
	r.cp.helloAckProto = wire.VersionSealed
	r.cp.mu.Unlock()
	r.session().close(4000)
	r.nextSession()
	// Let in before, and ended since: the older control plane is told, without the code.
	r.ahead.Store(int64(2 * time.Hour))
	r.clock.Advance(time.Minute)
	r.closedFor(in, "")
	r.refused("a permit alone", browserOpts{}, "")
}

// The control plane's own share.grant for the share in the tests, which holds nothing of the owner's.
func (r *lockRig) clearGrant(role, sub string) *wire.OperationResult {
	r.t.Helper()
	return r.result(r.sendClearGrant(role, sub).ID)
}

func (r *lockRig) sendClearGrant(role, sub string) *wire.OperationRequestMsg {
	r.t.Helper()
	doc := fmt.Sprintf(`{"key":"key-c","not_after":%d,"kind":"share.grant","target":{"kind":"terminal","id":"%s"},"args":%s}`,
		r.now().Add(time.Minute).UnixMilli(), trmA, r.grantArgs(role, sub))
	m := &wire.OperationRequestMsg{Envelope: env(), Request: protocol.EncodeBase64URL([]byte(doc)), Permit: r.cp.opPermit(r.t, []byte(doc), "key-c",
		func(c *protocol.OperationClaims) { c.Action, c.Resource = protocol.ActShareGrant, trmA })}
	r.sendOp(m)
	return m
}

func (r *lockRig) grantArgs(role, sub string) string {
	return grantUntil(role, sub, r.now().Add(time.Hour).UnixMilli())
}

func grantUntil(role, sub string, end int64) string {
	return fmt.Sprintf(`{"grant_id":"%s","grantee":{"kind":"user","sub":"%s"},"role":"%s","not_after":%d}`, shareID, sub, role, end)
}

// proveShare is the owner's own share.grant for the share in the tests.
func (r *lockRig) proveShare(key, role string, end int64) wire.OperationReply {
	r.t.Helper()
	o := r.op(key, "share.grant", grantUntil(role, guestSub, end))
	m, res := r.operate(o, r.opProof(r.browser, o))
	return r.opened(m, res)
}

// lists makes the fake's list of shares what the machine's would be: the share, until end.
func (r *lockRig) lists(role string, end int64) {
	r.res.mu.Lock()
	defer r.res.mu.Unlock()
	r.res.grants = []wire.ShareItem{{ID: shareID, Resource: trmA, Grantee: wire.ShareGrantee{Kind: "user", Sub: guestSub}, Role: role, NotAfter: end}}
}

// The control plane's grant is taken while Lock is off, and Lock comes on before it is written.
func TestLockTurnedOnDuringAShareGrant(t *testing.T) {
	parallel(t)
	at, on := make(chan struct{}), make(chan struct{})
	r := newLockRig(t, harnessOpts{cp: sharingCP, hooks: hooks{beforeOpPolicyCheck: func(g protocol.Grant) {
		if g.Scopes[0].Actions[0] == protocol.ActShareGrant {
			close(at)
			<-on
		}
	}}})
	r.barrier()
	m := r.sendClearGrant("terminal.viewer", guestSub)
	<-at
	r.turnOn()
	close(on)
	if res := r.result(m.ID); res.State != "failed" {
		t.Errorf("the control plane is told the share is good: %+v", res)
	}
	r.share(protocol.RoleTerminalViewer, time.Hour)
	r.refused("a guest on it", browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalView)}, "")
}

// A share the owner proves lets its guest in until the owner's passkeys or passes are cut back, and
// then the owner is told which to prove again.
func TestProvenShares(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{cp: sharingCP})
	r.barrier()
	const role = "terminal.viewer"
	guest := browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalView)}
	// With Lock off a browser gives no share by itself: the control plane asks for a fresh sign-in first.
	o := r.op("key-off", "share.grant", r.grantArgs(role, guestSub))
	m, res := r.operate(o, "AA")
	if reply := r.opened(m, res); reply.State != "failed" || r.ran() != 0 {
		t.Fatalf("a browser's share.grant with Lock off: %+v", reply)
	}

	r.turnOn()
	// The fake keeps no share of its own: this is what the grant that follows would make.
	r.share(protocol.RoleTerminalViewer, time.Hour)
	end := r.now().Add(time.Hour).UnixMilli()
	r.lists(role, end)
	want := func(ended bool) wire.LockShare {
		return wire.LockShare{ID: shareID, Resource: trmA, Grantee: guestSub, Role: role, NotAfter: end, Ended: ended}
	}
	r.refused("a guest on a share nobody proved", guest, "")
	if rep := r.ask(1, nil); len(rep.Shares) != 1 || rep.Shares[0] != want(true) {
		t.Errorf("not named to the owner: %+v", rep)
	}
	if res := r.clearGrant(role, guestSub); !r.refusedClear(res) || res.Lock != "pass_required" {
		t.Errorf("the control plane's own for it: %+v", res)
	}
	prove := func(key string) {
		t.Helper()
		o := r.op(key, "share.grant", grantUntil(role, guestSub, end))
		if _, res := r.operate(o, "AA"); !r.refusedClear(res) {
			t.Fatalf("a share.grant with no proof: %+v", res)
		}
		m, res := r.operate(o, r.opProof(r.browser, o))
		if reply := r.opened(m, res); reply.State != "succeeded" {
			t.Fatalf("a proven share.grant: %+v", reply)
		}
	}
	prove("key-1")
	g := r.establish(guest)
	if rep := r.ask(1, nil); len(rep.Shares) != 1 || rep.Shares[0] != want(false) {
		t.Errorf("a proven share is named as ended: %+v", rep)
	}

	// The control plane records it: the very same share is there already, and nothing else is given.
	ran := r.ran()
	if res := r.clearGrant(role, guestSub); res.State != "succeeded" || res.Key != "key-c" {
		t.Errorf("the control plane's own for a proven share: %+v", res)
	}
	for _, bad := range [][2]string{{"terminal.typist", guestSub}, {role, "u_mallory"}} {
		if res := r.clearGrant(bad[0], bad[1]); !r.refusedClear(res) || res.Lock != "pass_required" {
			t.Errorf("for %v: %+v", bad, res)
		}
	}
	if r.ran() != ran {
		t.Error("the control plane's own share.grant ran")
	}

	r.change(r.passkey, locktest.Add(locktest.NewPasskey()))
	r.barrier()
	if got := r.sent(g.cid); slices.ContainsFunc(got, func(s string) bool { return strings.HasPrefix(s, "closed:") }) {
		t.Errorf("a passkey added ended a guest's session: %v", got)
	}
	r.change(r.passkey, locktest.Remove(1))
	r.closedFor(g, "")
	r.refused("a guest after a removal", guest, "")
	if rep := r.ask(1, nil); len(rep.Shares) != 1 || rep.Shares[0] != want(true) {
		t.Errorf("after a removal: %+v", rep)
	}
	r.lock.Grant(r.passkey, r.browser, r.now(), time.Hour)
	prove("key-2")
	r.establish(guest)
	r.restart()
	r.establish(guest)
}

// The control plane never says that the share was accepted, nor grants it itself: to it the share is
// still an invitation, or nothing. The machine lets the guest in all the same, and the owner is told.
func TestTheReportNamesAShareTheControlPlaneHides(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{cp: sharingCP})
	r.barrier()
	r.turnOn()
	const role = "terminal.viewer"
	end := r.now().Add(time.Hour).UnixMilli()
	if reply := r.proveShare("key-1", role, end); reply.State != "succeeded" {
		t.Fatalf("share.grant: %+v", reply)
	}
	r.share(protocol.RoleTerminalViewer, time.Hour)
	r.lists(role, end)
	want := wire.LockShare{ID: shareID, Resource: trmA, Grantee: guestSub, Role: role, NotAfter: end}
	for _, when := range []string{"at once", "after a restart"} {
		if rep := r.ask(1, nil); len(rep.Shares) != 1 || rep.Shares[0] != want {
			t.Errorf("%s: %+v, want %+v", when, rep.Shares, want)
		}
		r.establish(browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalView)})
		r.restart()
	}
}

// "None" would have the owner believe that nobody comes in.
func TestSharesThatCannotBeReadAreNotNone(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{cp: sharingCP})
	r.barrier()
	r.turnOn()
	if rep := r.ask(0, nil); rep.Shares == nil || len(rep.Shares) != 0 {
		t.Errorf("with none: %+v", rep.Shares)
	}
	r.lists("terminal.viewer", r.now().Add(time.Hour).UnixMilli())
	r.res.mu.Lock()
	r.res.unread = true
	r.res.mu.Unlock()
	if rep := r.ask(0, nil); rep.State != "on" || rep.Shares != nil || rep.SharesCut {
		t.Errorf("with a list it cannot read: %+v", rep)
	}
}

// The gate and the list of shares are two files. Whichever write fails between them, the gate has the
// earlier end, which is the one by the machine's own clock, and the report gives that.
func TestAShareEndsAtTheEarlierOfTwo(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{cp: sharingCP})
	r.barrier()
	r.turnOn()
	const role = "terminal.viewer"
	hour, days := r.now().Add(time.Hour).UnixMilli(), r.now().Add(48*time.Hour).UnixMilli()
	full := filepath.Join(r.dir.Path(), gate.File+".tmp")
	fails := func(on bool) {
		t.Helper()
		var err error
		if on {
			err = os.Mkdir(full, 0o700)
		} else {
			err = os.Remove(full)
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	reported := func(what string, end int64) {
		t.Helper()
		if rep := r.ask(1, nil); len(rep.Shares) != 1 || rep.Shares[0].NotAfter != end || rep.Shares[0].Ended {
			t.Errorf("%s: %+v, want the end %d", what, rep.Shares, end)
		}
	}
	if reply := r.proveShare("key-1", role, days); reply.State != "succeeded" {
		t.Fatalf("share.grant: %+v", reply)
	}
	r.lists(role, days)

	fails(true)
	ran := r.ran()
	if reply := r.proveShare("key-2", role, hour); reply.State != "failed" || r.ran() != ran {
		t.Errorf("an earlier end the gate could not write: %+v, and the list heard of it: %v", reply, r.ran() != ran)
	}
	reported("not shortened", days)
	fails(false)

	// The list fails, or the engine stops, once the gate has it.
	r.res.mu.Lock()
	r.res.answers = []wire.OperationReply{{Key: "key-3", State: "failed", Error: &wire.OpError{Code: "state_unavailable", Message: "no"}}}
	r.res.mu.Unlock()
	if reply := r.proveShare("key-3", role, hour); reply.State != "failed" {
		t.Fatalf("share.grant: %+v", reply)
	}
	reported("shortened in the gate alone", hour)

	fails(true)
	if reply := r.proveShare("key-4", role, days); reply.State != "failed" {
		t.Errorf("a later end the gate could not write: %+v", reply)
	}
	r.lists(role, days)
	reported("lengthened in the list alone", hour)
	fails(false)
	r.restart()
	reported("after a restart", hour)
}

// That the owner proved a share adds a way for it to end and takes none away.
func TestAProvenShareEndsAsBefore(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{cp: sharingCP})
	r.barrier()
	r.turnOn()
	r.share(protocol.RoleTerminalViewer, time.Hour)
	o := r.op("key-1", "share.grant", r.grantArgs("terminal.viewer", guestSub))
	m, res := r.operate(o, r.opProof(r.browser, o))
	if reply := r.opened(m, res); reply.State != "succeeded" {
		t.Fatalf("share.grant: %+v", reply)
	}
	guest := browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalView)}
	g := r.establish(guest)
	r.clock.Advance(protocol.LeaseDuration + time.Second)
	if got := r.waitClosed(g.cid); got != "closed:lease" {
		t.Errorf("past its lease: %s", got)
	}

	g = r.establish(guest)
	r.session().send(&wire.PolicyRevoke{Envelope: env(), Epoch: 0, PermitIDs: []string{}, Grants: []string{shareID}})
	if got := r.waitClosed(g.cid); !strings.HasPrefix(got, "closed:") {
		t.Errorf("revoked: %s", got)
	}

	r.share(protocol.RoleTerminalViewer, 100*time.Second)
	g = r.establish(guest)
	r.clock.Advance(101 * time.Second)
	if got := r.waitClosed(g.cid); !strings.HasPrefix(got, "closed:") {
		t.Errorf("past the share's own end: %s", got)
	}

	r.share(protocol.RoleTerminalViewer, time.Hour)
	g = r.establish(guest)
	r.change(r.passkey, locktest.TurnOff)
	r.barrier()
	if got := r.sent(g.cid); slices.ContainsFunc(got, func(s string) bool { return strings.HasPrefix(s, "closed:") }) {
		t.Errorf("Lock off ended a guest's session: %v", got)
	}
}

// The control plane says what time it has, and here it never says that a share's hour is over. The
// machine goes by its own clock too.
func TestTheControlPlaneCannotOutliveAProvenShare(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{cp: sharingCP})
	r.barrier()
	r.turnOn()
	r.share(protocol.RoleTerminalTypist, time.Hour)
	o := r.op("key-1", "share.grant", r.grantArgs("terminal.typist", guestSub))
	m, res := r.operate(o, r.opProof(r.browser, o))
	if reply := r.opened(m, res); reply.State != "succeeded" {
		t.Fatalf("share.grant: %+v", reply)
	}
	guest := browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalAttach)}
	r.idle("before any guest")
	for i := 1; i <= 2; i++ {
		past := time.Duration(i) * 50 * time.Minute
		r.ahead.Store(int64(past))
		r.clock.Advance(50 * time.Minute)
		r.cp.mu.Lock()
		r.cp.serverSkew = -past
		r.cp.mu.Unlock()
		r.session().close(wire.CloseReauth)
		r.nextSession()
		r.barrier()
		if i == 1 {
			// Ten minutes to go.
			r.establish(guest)
		}
	}
	r.refused("a guest 40 minutes past the share's end", guest, "")
}

// A guest's session with nothing but the machine's own clock and file to end it.
func TestAGuestIsLookedAtAgain(t *testing.T) {
	parallel(t)
	for what, end := range map[string]func(*lockRig){
		"the share's end": func(r *lockRig) { r.ahead.Store(int64(time.Hour)) },
		"a file unreadable": func(r *lockRig) {
			if err := r.dir.WriteFile(gate.File, []byte("{")); err != nil {
				r.t.Fatal(err)
			}
		},
		"a file it cannot write": func(r *lockRig) {
			if err := errors.Join(os.Mkdir(filepath.Join(r.dir.Path(), "lock.exists.tmp"), 0o700), os.Remove(filepath.Join(r.dir.Path(), "lock.exists")),
				touch(filepath.Join(r.dir.Path(), gate.File))); err != nil {
				r.t.Fatal(err)
			}
		},
	} {
		t.Run(what, func(t *testing.T) {
			r := newLockRig(t, harnessOpts{cp: sharingCP})
			r.barrier()
			r.turnOn()
			r.share(protocol.RoleTerminalViewer, 2*time.Hour)
			o := r.op("key-1", "share.grant", r.grantArgs("terminal.viewer", guestSub))
			m, res := r.operate(o, r.opProof(r.browser, o))
			if reply := r.opened(m, res); reply.State != "succeeded" {
				t.Fatalf("share.grant: %+v", reply)
			}
			g := r.establish(browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalView)})
			r.clock.Advance(time.Minute)
			r.barrier()
			if got := r.sent(g.cid); slices.ContainsFunc(got, func(s string) bool { return strings.HasPrefix(s, "closed:") }) {
				t.Fatalf("ended before it: %v", got)
			}
			end(r)
			r.clock.Advance(time.Minute)
			r.closedFor(g, "")
		})
	}
}

// The same bytes written anew, which the gate reads again.
func touch(path string) error {
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return errors.Join(os.WriteFile(path+".new", b, 0o600), os.Rename(path+".new", path))
}

// A tab on a resource's own origin, on the pass of the browser that opened it.
func TestLockedMachineTakesATab(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{})
	r.turnOn()
	id := lock.MachineIdentity{Machine: r.machine(), Key: r.key.Public()}
	shows := func(tab *locktest.Tab) func(*browser, string) string {
		return func(b *browser, offer string) string {
			host, _ := protocol.ParseSDPFingerprint(offer)
			return r.shown(tab.Connection(lock.ConnectionProof{ConnectionID: b.cid, PermitHash: sha256.Sum256([]byte(b.permit)),
				HostFingerprint: host, BrowserFingerprint: b.fp}))
		}
	}
	tab := r.establish(browserOpts{res: trmA, lock: shows(r.lock.Delegate(r.browser, id, trmA, string(protocol.ActTerminalAttach)))})
	r.refused("a tab of another terminal", browserOpts{lock: shows(r.lock.Delegate(r.browser, id, trmB, string(protocol.ActTerminalAttach)))}, "pass_required")
	r.change(r.passkey, locktest.NewEpoch)
	r.closedFor(tab, "pass_required")
}

// A machine added while Lock is on, started for the first time.
func TestAJoiningMachineWaitsForItsLock(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{})
	l := locktest.New(r.cp.owner.Subject, r.passkey, r.browser, r.now(), time.Hour, r.other)
	if err := gate.Join(r.dir, l.ID, l.Head()); err != nil {
		t.Fatal(err)
	}
	r.lock = l
	r.restart()
	r.refused("a permit alone", browserOpts{}, "")
	r.refused("a good pass", browserOpts{lock: r.proves(r.browser, nil)}, "machine_behind")
	take := l.JoinTake(l.Head())
	if rep := r.ask(0, &take); rep.State != "on" || rep.Refused != "" {
		t.Fatalf("the chain: %+v", rep)
	}
	r.enter(r.browser)
}

// The answer to lock.start is lost, or somebody brings the request again. It cannot be opened any
// more, and the machine's signed report says what became of it.
func TestALostAnswerToLockStart(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{})
	r.lock = locktest.New(r.cp.owner.Subject, r.passkey, r.browser, r.now(), time.Hour, r.other)
	args, err := json.Marshal(r.lock.StartArgs())
	if err != nil {
		t.Fatal(err)
	}
	o := r.op("lock-start", "lock.start", string(args))
	shown := r.opProof(r.browser, o)
	if _, res := r.operate(o, shown); res.Sealed == "" {
		t.Fatalf("lock.start: %+v", res)
	}
	if _, res := r.operate(o, shown); !r.refusedClear(res) || res.Lock != "ask_again" {
		t.Errorf("sent again: %+v", res)
	}
	head := r.lock.Head()
	if rep := r.ask(0, nil); rep.State != "on" || rep.LockID != protocol.EncodeBase64URL(r.lock.ID[:]) || rep.Head != protocol.EncodeBase64URL(head[:]) {
		t.Errorf("the report: %+v", rep)
	}
	if err := gate.Forget(r.dir); err != nil {
		t.Fatal(err)
	}
	r.operate(o, shown)
	if rep := r.ask(0, nil); rep.State != "off" {
		t.Errorf("brought again after lem lock off, it turned Lock on: %+v", rep)
	}
}

// Another browser of the lock, as it goes over the wire: the machine asks for the chain, takes it and
// is then started, by the very same request.
func TestALateStart(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{})
	l := locktest.New(r.cp.owner.Subject, r.passkey, r.browser, r.now(), time.Hour, r.other)
	l.Change(r.passkey, locktest.Remove(1))
	second := locktest.NewBrowser()
	l.Grant(r.passkey, second, r.now(), time.Hour)
	r.lock = l
	args, err := json.Marshal(l.StartArgs())
	if err != nil {
		t.Fatal(err)
	}
	o := r.op("lock-start", "lock.start", string(args))
	if _, res := r.operate(o, r.opProof(second, o)); !r.refusedClear(res) || res.Lock != "machine_behind" {
		t.Errorf("with no chain handed over: %+v", res)
	}
	in := r.establish(browserOpts{res: trmA, lock: knows})
	take := l.JoinTake(l.Head(), l.Changes...)
	if rep := r.ask(0, &take); rep.Refused != "" || rep.State != "off" {
		t.Fatalf("the chain handed over: %+v", rep)
	}
	r.barrier()
	if got := r.sent(in.cid); slices.ContainsFunc(got, func(s string) bool { return strings.HasPrefix(s, "closed:") }) {
		t.Errorf("a chain handed over ended a session: %v", got)
	}
	if _, res := r.operate(o, r.opProof(second, o)); res.Sealed == "" || res.Lock != "" {
		t.Fatalf("lock.start: %+v", res)
	}
	r.closedFor(in, "pass_required")
	if rep := r.ask(0, nil); rep.State != "on" || rep.Seq != 2 {
		t.Errorf("the report: %+v", rep)
	}
	r.enter(second)
}
