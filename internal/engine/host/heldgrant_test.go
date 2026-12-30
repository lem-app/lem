// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"fmt"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// How long the owner's browser gives an operation (web/dashboard/src/api/operations.ts).
const browserWaits = 3 * time.Minute

var shareRole = map[protocol.Kind]string{protocol.KindTerminal: "terminal.viewer", protocol.KindApp: "app.user"}

// heldRig is a machine with a lock, its real list of shares and something to share, and a grant of it
// that the control plane keeps back.
type heldRig struct {
	*lockRig
	res, proof string
	end        time.Time
	held       lockOp
	guest      browserOpts
}

func newHeldRig(t *testing.T, kind protocol.Kind, o harnessOpts) *heldRig {
	t.Helper()
	o.cp, o.real = sharingCP, true
	r := &heldRig{lockRig: newLockRig(t, o)}
	act := protocol.ActTerminalView
	if kind == protocol.KindApp {
		ln, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { ln.Close() })
		a := r.harness.operate(protocol.ActAppCreate, protocol.Ref{Kind: protocol.KindMachine, ID: testMachine},
			fmt.Sprintf(`{"label":"shop","port":%d}`, ln.Addr().(*net.TCPAddr).Port), nil)
		if a.State != "succeeded" {
			t.Fatalf("app.create: %+v %+v", a, a.Error)
		}
		r.res, act = a.Target.ID, protocol.ActAppOpen
	} else {
		r.res = r.realTerminal()
	}
	r.turnOn()
	r.end = r.now().Add(time.Hour)
	r.held = r.grantOf(kind, "key-held")
	r.proof = r.opProof(r.browser, r.held)
	r.guest = browserOpts{res: r.res, permitMut: guestPermit(act)}
	return r
}

// grantOf is the owner's own share.grant, sealed now.
func (r *heldRig) grantOf(kind protocol.Kind, key string) lockOp {
	r.t.Helper()
	notAfter := uint64(r.now().Add(browserWaits).UnixMilli())
	doc := fmt.Sprintf(`{"key":%q,"not_after":%d,"kind":"share.grant","target":{"kind":%q,"id":%q},"args":%s}`,
		key, notAfter, kind, r.res, grantUntil(shareRole[kind], guestSub, r.end.UnixMilli()))
	return lockOp{key: key, doc: doc, end: notAfter, request: r.seal(doc)}
}

func (r *heldRig) give(kind protocol.Kind) {
	r.t.Helper()
	o := r.grantOf(kind, "key-given")
	m, res := r.operate(o, r.opProof(r.browser, o))
	if reply := r.opened(m, res); reply.State != "succeeded" {
		r.t.Fatalf("share.grant: %+v %+v", reply, reply.Error)
	}
}

func (r *heldRig) revoke(ids ...string) {
	r.t.Helper()
	r.session().send(&wire.PolicyRevoke{Envelope: env(), Epoch: 0, PermitIDs: []string{}, Grants: ids})
	r.barrier()
}

// evict has the machine's list forget which shares were revoked, with IDs that nobody ever had.
func (r *heldRig) evict() {
	r.t.Helper()
	r.clock.Advance(time.Second)
	for from := 0; from < 5000; from += 1000 {
		ids := make([]string, 1000)
		for i := range ids {
			ids[i] = fmt.Sprintf("shr_01J0000000000000000001%04d", from+i)
		}
		r.revoke(ids...)
	}
}

// later moves the machine's clock, and the control plane's by what it says.
func (r *heldRig) later(machine, controlPlane time.Duration) {
	r.ahead.Store(int64(machine))
	r.cp.mu.Lock()
	r.cp.serverSkew = controlPlane
	r.cp.mu.Unlock()
	r.session().close(wire.CloseReauth)
	r.nextSession()
	// Any write drops what is over by the control plane's clock.
	r.revoke("shr_01JDX5Q0Z8K3M4N5P6R7S8T9VT")
}

func (r *heldRig) reportsNone(when string) {
	r.t.Helper()
	if rep := r.ask(1, nil); rep.State != "on" || rep.Shares == nil || len(rep.Shares) != 0 {
		r.t.Errorf("%s, the machine's report has the share: %+v", when, rep)
	}
}

func (r *heldRig) refusedLate(m *wire.OperationRequestMsg, res *wire.OperationResult) {
	r.t.Helper()
	if reply := r.opened(m, res); reply.State != "failed" || reply.Error == nil || reply.Error.Code != "invalid_argument" {
		r.t.Errorf("the grant held back: %+v %+v", reply, reply.Error)
	}
	r.reportsNone("after the grant held back")
	r.refused("the guest", r.guest, "")
}

// The control plane keeps back one of the owner's grants until the machine has signed that the share is
// gone, and brings it then.
func TestAHeldBackGrantBringsNoShareBack(t *testing.T) {
	const late = browserWaits + 20*time.Second
	revoked := func(r *heldRig) { r.revoke(shareID) }
	for name, c := range map[string]struct {
		kind  protocol.Kind
		given bool
		ends  func(*heldRig)
		then  func(*heldRig)
	}{
		"revoked":                          {kind: protocol.KindTerminal, given: true, ends: revoked},
		"an app's, revoked":                {kind: protocol.KindApp, given: true, ends: revoked},
		"revoked before it was given":      {kind: protocol.KindTerminal, ends: revoked},
		"over by the control plane's time": {kind: protocol.KindTerminal, given: true, ends: func(r *heldRig) { r.later(0, 2*time.Hour) }},
		"revoked, then a restart":          {kind: protocol.KindTerminal, given: true, ends: revoked, then: func(r *heldRig) { r.restart() }},
	} {
		t.Run(name, func(t *testing.T) {
			parallel(t)
			r := newHeldRig(t, c.kind, harnessOpts{})
			if c.given {
				r.give(c.kind)
				in := r.establish(r.guest)
				c.ends(r)
				if got := r.waitClosed(in.cid); !strings.HasPrefix(got, "closed:") {
					t.Errorf("the guest's session: %s", got)
				}
			} else {
				c.ends(r)
			}
			r.reportsNone("once it ended")
			if c.then != nil {
				c.then(r)
			}
			r.later(late, late)
			m, res := r.operate(r.held, r.proof)
			r.refusedLate(m, res)
		})
	}
}

// The grant is on its way through the machine when the share ends, and all that is not in the lock has
// forgotten the share by the time it is written.
func TestAShareThatEndsDuringItsGrant(t *testing.T) {
	for name, c := range map[string]struct {
		kind protocol.Kind
		ends func(*heldRig)
	}{
		"revoked":                          {protocol.KindTerminal, func(r *heldRig) { r.revoke(shareID); r.evict() }},
		"an app's, revoked":                {protocol.KindApp, func(r *heldRig) { r.revoke(shareID); r.evict() }},
		"over by the control plane's time": {protocol.KindTerminal, func(r *heldRig) { r.later(0, 2*time.Hour); r.later(0, 0) }},
	} {
		t.Run(name, func(t *testing.T) {
			parallel(t)
			var armed atomic.Bool
			at, on := make(chan struct{}), make(chan struct{})
			r := newHeldRig(t, c.kind, harnessOpts{hooks: hooks{beforeOpPolicyCheck: func(protocol.Grant) {
				if armed.CompareAndSwap(true, false) {
					close(at)
					<-on
				}
			}}})
			r.give(c.kind)
			m := r.opMsg(r.held.request, r.held.key)
			m.Lock = r.proof
			armed.Store(true)
			r.sendOp(m)
			<-at
			c.ends(r)
			r.reportsNone("while the grant runs")
			close(on)
			r.refusedLate(m, r.result(m.ID))
		})
	}
}
