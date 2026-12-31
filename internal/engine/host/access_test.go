// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/gate"
	"github.com/lem-app/lem/internal/engine/resources"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

var offersMachines = func() []int {
	var c Config
	c.OfferMachines()
	return c.hooks.offers
}()

func serviceRow(id, name string) state.Resource {
	now := time.Now().UTC()
	return state.Resource{Meta: resource.Meta{Ref: resource.Ref{Kind: resource.KindService, ID: id}, Label: name, CreatedAt: now, UpdatedAt: now},
		Service: &state.ServiceRecord{Spec: resource.AppSpec{Upstream: resource.Upstream{Kind: "loopback", Addr: netip.MustParseAddrPort("127.0.0.1:5432")}}}}
}

func (h *harness) keepAccess(store *state.Store, opened state.Opened) {
	h.t.Helper()
	if err := store.Update(func(st *state.State) error {
		if st.Find(svcA) < 0 {
			st.Resources = append(st.Resources, serviceRow(svcA, "postgres"))
		}
		return nil
	}); err != nil {
		h.t.Fatal(err)
	}
	m, err := resources.New(context.Background(), resources.Config{MachineID: h.cp.machine, Owner: h.cp.owner,
		CPNow: func() (time.Time, bool) { return h.cp.cpNow(), true },
		Store: store, Opened: opened, Debounce: 10 * time.Millisecond, ReconcileInterval: time.Hour})
	if err != nil {
		h.t.Fatal(err)
	}
	h.t.Cleanup(m.Close)
	h.res.access.Store(m)
}

func (r *fakeResources) Link(id string) (state.Link, bool) {
	if f := r.beforeLink.Swap(nil); f != nil {
		(*f)()
	}
	if r.access.Load() == nil {
		return state.Link{}, false
	}
	return r.access.Load().Link(id)
}

func (r *fakeResources) Links() []state.Link {
	if r.access.Load() == nil {
		return nil
	}
	return r.access.Load().Links()
}

func (r *fakeResources) HasPort(port int) bool {
	return r.access.Load() != nil && r.access.Load().HasPort(port)
}

func (r *fakeResources) MachineAccess(id string) (int64, int64, bool) {
	if r.access.Load() == nil {
		return 0, 0, false
	}
	return r.access.Load().MachineAccess(id)
}

func (r *fakeResources) AccessRev() string {
	if r.access.Load() == nil {
		return ""
	}
	return r.access.Load().AccessRev()
}

func (r *fakeResources) LookForEnds() {
	if r.access.Load() != nil {
		r.access.Load().LookForEnds()
	}
}

func (r *fakeResources) RevokeMachineGrants(ids []string) error {
	if r.access.Load() == nil {
		return nil
	}
	return r.access.Load().RevokeMachineGrants(ids)
}

func (r *fakeResources) SetProven(p resources.Proven) {
	if r.access.Load() != nil {
		r.access.Load().SetProven(p)
	}
}

const (
	hostID      = "m_devbox"
	svcFar      = "svc_01J0000000000000000000000Z"
	aLinkID     = "mgr_01J0000000000000000000000H"
	thirdLinkID = "mgr_01J0000000000000000000000J"
)

type linkRig struct {
	*lockRig
	device, host device
	keys         int
	rosters      uint32
}

func newLinkRig(t *testing.T, locked bool, o harnessOpts) *linkRig {
	t.Helper()
	o.access = true
	r := &linkRig{lockRig: newLockRig(t, o), device: newDevice(t), host: newDevice(t)}
	if locked {
		r.turnOn()
	}
	return r
}

// made is an operation as the owner's browser sealed and proved it, which the control plane may keep back.
type made struct {
	lockOp
	kind  protocol.Action
	shown string
}

func (r *lockRig) makes(key string, kind protocol.Action, args string) made {
	r.t.Helper()
	target := protocol.Ref{Kind: protocol.KindService, ID: svcA}
	if kind == protocol.ActLinkSet || kind == protocol.ActLinkRemove {
		target = protocol.Ref{Kind: protocol.KindMachine, ID: testMachine}
	}
	return r.makesAt(key, kind, target, args)
}

func (r *lockRig) makesAt(key string, kind protocol.Action, target protocol.Ref, args string) made {
	r.t.Helper()
	end := uint64(r.now().Add(browserWaits + 7*time.Minute).UnixMilli())
	doc := fmt.Sprintf(`{"key":%q,"not_after":%d,"kind":%q,"target":{"kind":%q,"id":%q},"args":%s}`, key, end, kind, target.Kind, target.ID, args)
	m := made{lockOp: lockOp{key: key, doc: doc, end: end, request: r.seal(doc)}, kind: kind}
	if r.lock != nil {
		m.shown = r.opProof(r.browser, m.lockOp)
	}
	return m
}

func (r *lockRig) deliver(m made) wire.OperationReply {
	r.t.Helper()
	req := r.sends(m)
	return r.opened(req, r.result(req.ID))
}

func (r *lockRig) sends(m made) *wire.OperationRequestMsg {
	r.t.Helper()
	req := &wire.OperationRequestMsg{Request: protocol.EncodeBase64URL(m.request), Lock: m.shown,
		Permit: r.cp.opPermit(r.t, m.request, m.key, func(c *protocol.OperationClaims) {
			if m.kind == protocol.ActLinkGrant {
				c.Action = protocol.ActMachineOperateRecent
			}
		})}
	r.sendOp(req)
	return req
}

func (r *linkRig) make(kind protocol.Action, args string) made {
	r.t.Helper()
	r.keys++
	return r.makes(fmt.Sprintf("key-%d", r.keys), kind, args)
}

func (d device) grantArgs(rev, id string, until time.Time) string {
	return fmt.Sprintf(`{"rev":%q,"grant_id":%q,"grantee":{"kind":"machine","machine":%q,"key_version":%d,"alg":"Ed25519","key_id":%q},"not_after":%d,"display":"laptop"}`,
		rev, id, d.id, d.version, protocol.EncodeBase64URL(d.key[:]), until.UnixMilli())
}

func (r *linkRig) hour() time.Time { return r.cp.cpNow().Add(time.Hour).Truncate(time.Millisecond) }

func (r *linkRig) grant(id string, until time.Time) made {
	return r.make(protocol.ActLinkGrant, r.device.grantArgs(r.res.AccessRev(), id, until))
}

func (r *linkRig) renew(id string, until time.Time, keep bool) made {
	extra := ""
	if keep {
		extra = `,"keep":true`
	}
	return r.make(protocol.ActLinkRenew, fmt.Sprintf(`{"rev":%q,"grant_id":%q,"not_after":%d%s}`, r.res.AccessRev(), id, until.UnixMilli(), extra))
}

func (r *linkRig) set(id, name string, port int, until time.Time) made {
	return r.setKind(id, name, port, "tcp", until)
}

func (r *linkRig) setKind(id, name string, port int, kind string, until time.Time) made {
	listen := ""
	if port != 0 {
		listen = fmt.Sprintf(`,"listen":{"port":%d,"kind":%q}`, port, kind)
	}
	return r.make(protocol.ActLinkSet, fmt.Sprintf(`{"rev":%q,"link_id":%q,"host":{"machine":%q,"key_version":1,"alg":"Ed25519","key_id":%q},"resource":%q,"name":%q,"machine_name":"devbox","not_after":%d%s}`,
		r.res.AccessRev(), id, hostID, protocol.EncodeBase64URL(r.host.key[:]), svcFar, name, until.UnixMilli(), listen))
}

func (r *linkRig) takeAway(kind protocol.Action, id string) made {
	member := "grant_id"
	if kind == protocol.ActLinkRemove {
		member = "link_id"
	}
	return r.make(kind, fmt.Sprintf(`{%q:%q}`, member, id))
}

func (r *linkRig) does(m made) {
	r.t.Helper()
	if a := r.deliver(m); a.State != "succeeded" || a.Rev != r.res.AccessRev() || a.Rev == "" {
		r.t.Fatalf("%s: %+v %+v, the machine's rev is %q", m.kind, a, a.Error, r.res.AccessRev())
	}
}

// doesNow is does for a browser that has not heard of an end yet: told that the access changed, it makes the
// operation again, once.
func (r *linkRig) doesNow(m func() made) {
	r.t.Helper()
	if a := r.deliver(m()); a.State == "succeeded" {
		return
	} else if a.Error == nil || a.Error.Code != "changed" || a.Rev != r.res.AccessRev() {
		r.t.Fatalf("%+v %+v, the machine's rev is %q", a, a.Error, r.res.AccessRev())
	}
	r.does(m())
}

// unwritten delivers what the list takes and the lock file does not.
func (r *linkRig) unwritten(m made) {
	r.t.Helper()
	r.res.mu.Lock()
	r.res.afterAccess = func() {
		if err := os.Chmod(r.dir.Path(), 0o500); err != nil {
			r.t.Error(err)
		}
	}
	r.res.mu.Unlock()
	a := r.deliver(m)
	r.res.mu.Lock()
	r.res.afterAccess = nil
	r.res.mu.Unlock()
	if err := os.Chmod(r.dir.Path(), 0o700); err != nil {
		r.t.Fatal(err)
	}
	if a.State != "failed" || a.Error == nil || a.Error.Code != "state_unavailable" {
		r.t.Fatalf("%+v %+v", a, a.Error)
	}
}

// listed delivers m and returns once the list has it and the lock file does not. goOn has it end.
func (r *linkRig) listed(m made) (goOn func() wire.OperationReply) {
	r.t.Helper()
	at, on, stop := stopOnce()
	r.res.mu.Lock()
	r.res.afterAccess = stop
	r.res.mu.Unlock()
	req := r.sends(m)
	<-at
	return func() wire.OperationReply {
		r.t.Helper()
		close(on)
		return r.opened(req, r.result(req.ID))
	}
}

// judged is listed, but m has yet to be written to the list: the machine has looked for what ended, and not yet at
// whether what m names is good.
func (r *linkRig) judged(m made) (goOn func() wire.OperationReply) {
	r.t.Helper()
	at, on, stop := stopOnce()
	r.res.SetProven(stopsAtGood{r.engine.gate, stop})
	req := r.sends(m)
	<-at
	return func() wire.OperationReply {
		r.t.Helper()
		close(on)
		return r.opened(req, r.result(req.ID))
	}
}

func stopOnce() (at, on chan struct{}, stop func()) {
	at, on = make(chan struct{}), make(chan struct{})
	var stopped atomic.Bool
	return at, on, func() {
		if stopped.CompareAndSwap(false, true) {
			close(at)
			<-on
		}
	}
}

type stopsAtGood struct {
	resources.Proven
	stop func()
}

func (p stopsAtGood) ShareGood(id string) bool {
	p.stop()
	return p.Proven.ShareGood(id)
}

// saysEnded asks for the report and wants its one row to have ended.
func (r *linkRig) saysEnded(when string) {
	r.t.Helper()
	rep := r.askMachines()
	if len(rep.MachineGrants)+len(rep.Links) != 1 || len(rep.Links) == 1 && !rep.Links[0].Ended || len(rep.MachineGrants) == 1 && !rep.MachineGrants[0].Ended {
		r.t.Fatalf("%s: reported %+v %+v", when, rep.MachineGrants, rep.Links)
	}
}

func (r *linkRig) refuses(what string, m made, code string) {
	r.t.Helper()
	before := r.lists()
	a := r.deliver(m)
	if a.State != "failed" || a.Error == nil || a.Error.Code != code {
		r.t.Errorf("%s: %+v %+v, want %s", what, a, a.Error, code)
	}
	if a.Rev != r.res.AccessRev() {
		r.t.Errorf("%s: the answer has rev %q, the machine %q", what, a.Rev, r.res.AccessRev())
	}
	if after := r.lists(); after != before {
		r.t.Errorf("%s: it was refused, and the lists went from %s to %s", what, before, after)
	}
}

func (r *linkRig) lists() string {
	r.res.mu.Lock()
	st := r.res.store.Snapshot()
	r.res.mu.Unlock()
	b, _ := json.Marshal([]any{st.MachineGrants, st.Links})
	return string(b)
}

func (r *linkRig) hostRevokes(ids ...string) {
	r.t.Helper()
	r.session().send(&wire.PolicyRevoke{Envelope: env(), PermitIDs: []string{}, MachineGrants: ids})
	r.barrier()
}

func (r *linkRig) askMachines() wire.LockReport {
	r.t.Helper()
	r.machines = true
	return r.ask(1, nil)
}

// passed gives the browser a new pass, for one that ended.
func (r *linkRig) passed() {
	if r.lock != nil {
		r.lock.Grant(r.passkey, r.browser, r.now(), time.Hour)
	}
}

// back moves both clocks and has the control session come back, with a new host time.
func (r *linkRig) back(machine, controlPlane time.Duration) {
	r.t.Helper()
	r.ahead.Store(int64(machine))
	r.cp.mu.Lock()
	r.cp.serverSkew = controlPlane
	r.cp.mu.Unlock()
	r.session().close(wire.CloseReauth)
	r.nextSession()
	r.barrier()
	r.passed()
}

func bothWays(t *testing.T, f func(t *testing.T, locked bool)) {
	for name, locked := range map[string]bool{"Lock off": false, "Lock on": true} {
		t.Run(name, func(t *testing.T) { parallel(t); f(t, locked) })
	}
}

// What the control plane kept back until something was taken away brings nothing back.
func TestAccessMadeBeforeARevocationIsNotGivenAfterIt(t *testing.T) {
	flood := func(r *linkRig) {
		for from := 0; from < 5000; from += 1000 {
			ids := make([]string, 1000)
			for i := range ids {
				ids[i] = fmt.Sprintf("mgr_01J0000000000000000001%04d", from+i)
			}
			r.hostRevokes(ids...)
		}
	}
	for name, c := range map[string]struct {
		before func(*linkRig)
		held   func(*linkRig) made
		taken  func(*linkRig)
	}{
		"a renewal, and the grant revoked": {
			before: func(r *linkRig) { r.does(r.grant(linkID, r.hour())) },
			held:   func(r *linkRig) made { return r.renew(linkID, r.hour().Add(time.Hour), false) },
			taken:  func(r *linkRig) { r.does(r.takeAway(protocol.ActLinkRevoke, linkID)) },
		},
		"a renewal with keep, and the grant revoked": {
			before: func(r *linkRig) { r.does(r.grant(linkID, r.hour())) },
			held:   func(r *linkRig) made { return r.renew(linkID, r.hour().Add(time.Hour), true) },
			taken:  func(r *linkRig) { r.does(r.takeAway(protocol.ActLinkRevoke, linkID)) },
		},
		"a first grant, and its ID revoked before the machine had it": {
			held:  func(r *linkRig) made { return r.grant(linkID, r.hour()) },
			taken: func(r *linkRig) { r.does(r.takeAway(protocol.ActLinkRevoke, linkID)) },
		},
		"a first grant, and its ID revoked by the host": {
			held:  func(r *linkRig) made { return r.grant(linkID, r.hour()) },
			taken: func(r *linkRig) { r.hostRevokes(linkID) },
		},
		"a service of another machine, with its port, and that removed": {
			before: func(r *linkRig) { r.does(r.set(aLinkID, "postgres", 15432, r.hour())) },
			held:   func(r *linkRig) made { return r.set(aLinkID, "postgres", 15432, r.hour().Add(time.Hour)) },
			taken:  func(r *linkRig) { r.does(r.takeAway(protocol.ActLinkRemove, aLinkID)) },
		},
		"a service of another machine, removed before the machine had it": {
			held:  func(r *linkRig) made { return r.set(aLinkID, "postgres", 15432, r.hour()) },
			taken: func(r *linkRig) { r.does(r.takeAway(protocol.ActLinkRemove, aLinkID)) },
		},
		"a local port, and the port turned off": {
			before: func(r *linkRig) { r.does(r.set(aLinkID, "postgres", 15432, r.hour())) },
			held:   func(r *linkRig) made { return r.set(aLinkID, "postgres", 15432, r.hour().Add(time.Hour)) },
			taken:  func(r *linkRig) { r.does(r.set(aLinkID, "postgres", 0, r.hour())) },
		},
		"a renewal, the grant revoked and 5,000 made-up IDs after it": {
			before: func(r *linkRig) { r.does(r.grant(linkID, r.hour())) },
			held:   func(r *linkRig) made { return r.renew(linkID, r.hour().Add(time.Hour), false) },
			taken:  func(r *linkRig) { r.does(r.takeAway(protocol.ActLinkRevoke, linkID)); flood(r) },
		},
	} {
		t.Run(name, func(t *testing.T) {
			bothWays(t, func(t *testing.T, locked bool) {
				r := newLinkRig(t, locked, harnessOpts{})
				if c.before != nil {
					c.before(r)
				}
				late, later := c.held(r), c.held(r)
				c.taken(r)
				r.refuses("delivered at once", late, "changed")
				r.back(181*time.Second, 181*time.Second)
				r.refuses("delivered after 181 s and a new host time", later, "changed")
			})
		})
	}
}

// A revocation that comes after the verifier passed the operation and before the write.
func TestARevocationBetweenAdmissionAndTheWrite(t *testing.T) {
	bothWays(t, func(t *testing.T, locked bool) {
		var during func()
		r := newLinkRig(t, locked, harnessOpts{hooks: hooks{beforeOpPolicyCheck: func(protocol.Grant) {
			if f := during; f != nil {
				during = nil
				f()
			}
		}}})
		revokes := func() {
			if err := r.res.access.Load().RevokeMachineGrants([]string{"mgr_01J00000000000000000000ZZZ"}); err != nil {
				t.Error(err)
			}
		}
		r.does(r.grant(linkID, r.hour()))
		for what, m := range map[string]func() made{
			"link.grant": func() made { return r.grant(otherLinkID, r.hour()) },
			"link.renew": func() made { return r.renew(linkID, r.hour().Add(time.Hour), false) },
			"link.set":   func() made { return r.set(aLinkID, "postgres", 15432, r.hour()) },
		} {
			late := m()
			during = revokes
			r.refuses(what, late, "changed")
		}
	})
}

// A revocation that comes after the record was written and before its entry in the lock file.
func TestARevocationBetweenTheRecordAndItsEntry(t *testing.T) {
	parallel(t)
	r := newLinkRig(t, true, harnessOpts{})
	r.does(r.grant(otherLinkID, r.hour()))
	r.res.mu.Lock()
	r.res.afterAccess = func() {
		if err := r.res.access.Load().RevokeMachineGrants([]string{linkID}); err != nil {
			t.Error(err)
		}
	}
	r.res.mu.Unlock()
	a := r.deliver(r.grant(linkID, r.hour()))
	if a.State != "failed" || a.Error == nil || a.Error.Code != "state_unavailable" {
		t.Errorf("the grant that was revoked: %+v %+v", a, a.Error)
	}
	if r.engine.gate.ShareListed(linkID) {
		t.Error("the lock file has an entry for it")
	}
	if !r.engine.gate.ShareGood(otherLinkID) {
		t.Error("the other grant lost its entry")
	}
}

func TestOnlyWhatIsInForceIsRenewed(t *testing.T) {
	bothWays(t, func(t *testing.T, locked bool) {
		r := newLinkRig(t, locked, harnessOpts{})
		for _, keep := range []bool{false, true} {
			what := fmt.Sprintf(", keep %t", keep)
			r.refuses("one the machine never had"+what, r.renew(linkID, r.hour(), keep), "invalid_argument")
			r.does(r.grant(linkID, r.hour()))
			r.refuses("to more than 90 days"+what, r.renew(linkID, r.hour().Add(90*24*time.Hour), keep), "invalid_argument")
			r.does(r.takeAway(protocol.ActLinkRevoke, linkID))
			r.refuses("a revoked one"+what, r.renew(linkID, r.hour(), keep), "invalid_argument")
		}
		until := r.hour()
		r.does(r.grant(linkID, until))
		before := r.lists()
		r.does(r.renew(linkID, until.Add(-time.Minute), false))
		if after := r.lists(); after != before {
			t.Errorf("an earlier end changed %s to %s", before, after)
		}
		rev := r.res.AccessRev()
		r.does(r.renew(linkID, until.Add(time.Hour), false))
		if g, ok := r.res.MachineGrant(linkID, deviceID); !ok || !g.NotAfter.Equal(until.Add(time.Hour)) || r.res.AccessRev() != rev {
			t.Errorf("renewed: %+v %t, rev %q, was %q", g, ok, r.res.AccessRev(), rev)
		}
		r.back(3*time.Hour, 3*time.Hour)
		r.hostRevokes("mgr_01J00000000000000000000ZZZ") // any write drops what has ended
		for _, keep := range []bool{false, true} {
			r.refuses(fmt.Sprintf("one that ended, keep %t", keep), r.renew(linkID, r.hour(), keep), "invalid_argument")
		}
	})
}

// What was given before Lock, or under an epoch that is over, lets nobody in until the owner keeps it.
func TestLockEndsTheAccessBetweenMachinesUntilItIsKept(t *testing.T) {
	for name, ends := range map[string]func(*linkRig){
		"Lock turned on":      (*linkRig).lockOn,
		"a new epoch":         func(r *linkRig) { r.change(r.passkey, locktest.NewEpoch) },
		"a passkey taken out": func(r *linkRig) { r.change(r.passkey, locktest.Remove(1)) },
	} {
		t.Run(name, func(t *testing.T) {
			parallel(t)
			r := newLinkRig(t, name != "Lock turned on", harnessOpts{})
			until := r.hour()
			r.does(r.grant(linkID, until))
			r.does(r.set(aLinkID, "postgres", 15432, until))
			b := r.establish(r.device.asks(linkID))
			r.askMachines() // the name is sealed under the secret there is now
			ends(r)
			r.passed()
			r.closedFor(b, "")
			rep := r.askMachines()
			if len(rep.MachineGrants) != 1 || !rep.MachineGrants[0].Ended || len(rep.Links) != 1 || !rep.Links[0].Ended {
				t.Errorf("reported %+v %+v", rep.MachineGrants, rep.Links)
			}
			if got, err := r.engine.names.current().Open(protocol.NameLink, aLinkID, rep.Links[0].Name); err != nil || got != "devbox/postgres" {
				t.Errorf("the name under the new secret: %q %v", got, err)
			}
			r.refused("the machine", r.device.asks(linkID), "")
			r.refuses("a renewal nobody asked for", r.renew(linkID, until.Add(time.Hour), false), "invalid_argument")

			rev := r.res.AccessRev()
			r.does(r.renew(linkID, until.Add(time.Hour), true))
			r.does(r.set(aLinkID, "postgres", 15432, until.Add(time.Hour)))
			if r.res.AccessRev() != rev {
				t.Error("keeping what there was made a new rev, so the next to be kept would be refused")
			}
			r.establish(r.device.asks(linkID))
			if rep := r.askMachines(); rep.MachineGrants[0].Ended || rep.Links[0].Ended {
				t.Errorf("kept, and reported %+v %+v", rep.MachineGrants, rep.Links)
			}
		})
	}
}

func (r *linkRig) lockOn() { r.turnOn() }

// The end is the owner's, by this machine's clock, whatever time the control plane gives.
func TestAccessBetweenMachinesEndsByTheMachinesOwnClock(t *testing.T) {
	parallel(t)
	r := newLinkRig(t, true, harnessOpts{})
	until := r.hour()
	r.does(r.grant(linkID, until))
	r.does(r.set(aLinkID, "postgres", 0, until))
	r.back(2*time.Hour, 0)
	rep := r.askMachines()
	if len(rep.MachineGrants) != 1 || !rep.MachineGrants[0].Ended || len(rep.Links) != 1 || !rep.Links[0].Ended {
		t.Errorf("reported %+v %+v", rep.MachineGrants, rep.Links)
	}
	r.refuses("kept under the revision from before its end", r.renew(linkID, until.Add(3*time.Hour), true), "changed")
	r.refuses("kept past its end", r.renew(linkID, until.Add(3*time.Hour), true), "invalid_argument")
	r.refuses("given an end that has passed here", r.grant(otherLinkID, until.Add(30*time.Minute)), "invalid_argument")
}

func TestAnIDInUseIsNotGrantedAgain(t *testing.T) {
	bothWays(t, func(t *testing.T, locked bool) {
		r := newLinkRig(t, locked, harnessOpts{})
		r.does(r.grant(linkID, r.hour()))
		r.does(r.set(aLinkID, "postgres", 0, r.hour()))
		r.refuses("one held", r.grant(linkID, r.hour().Add(time.Minute)), "invalid_argument")
		r.refuses("one held for another machine's service", r.grant(aLinkID, r.hour()), "invalid_argument")
		r.refuses("the same the other way", r.set(linkID, "redis", 0, r.hour()), "invalid_argument")
		if !locked {
			return
		}
		// The control plane says it is later, so the list drops the grant; the lock file has the end by the
		// machine's own clock.
		r.back(0, 2*time.Hour)
		r.hostRevokes("mgr_01J00000000000000000000ZZZ")
		if err := r.engine.gate.Shared(shareID, r.now().Add(time.Hour).UnixMilli(), r.binding().Epoch); err != nil {
			t.Fatal(err)
		}
		if r.engine.gate.ShareListed(linkID) {
			t.Error("a write left an entry whose row is gone")
		}
	})
}

// A row that went leaves its entry until the lock file is next written, and no grant stands on it.
func TestNoGrantStandsOnAnOldProof(t *testing.T) {
	parallel(t)
	r := newLinkRig(t, true, harnessOpts{})
	r.does(r.grant(linkID, r.hour()))
	r.does(r.set(aLinkID, "postgres", 0, r.hour()))
	r.back(0, 2*time.Hour)
	// The list alone.
	if err := r.res.access.Load().RevokeMachineGrants([]string{linkID, aLinkID}); err != nil {
		t.Fatal(err)
	}
	if !r.engine.gate.ShareListed(linkID) || r.lists() != `[null,null]` {
		t.Fatalf("the lists: %s", r.lists())
	}
	r.refuses("a grant", r.grant(linkID, r.hour().Add(time.Hour)), "invalid_argument")
	r.refuses("a service of another", r.set(aLinkID, "postgres", 0, r.hour().Add(time.Hour)), "invalid_argument")
}

// An ID is given, taken away and given again by the owner. What there was before does nothing to that.
func TestARevokedIDGivenAgain(t *testing.T) {
	bothWays(t, func(t *testing.T, locked bool) {
		r := newLinkRig(t, locked, harnessOpts{})
		first := r.grant(linkID, r.hour())
		r.does(first)
		var proof *protocol.PeerSignature
		o := r.device.asks(linkID)
		signs := o.peer
		o.peer = func(b *browser, offer string) *protocol.PeerSignature { proof = signs(b, offer); return proof }
		old := r.establish(o)
		r.does(r.takeAway(protocol.ActLinkRevoke, linkID))
		r.expectClosed(old.cid)
		r.does(r.grant(linkID, r.hour().Add(time.Hour)))
		given := r.lists()

		r.deliver(first)
		if got := r.lists(); got != given {
			t.Errorf("the first grant again: %s, want %s", got, given)
		}
		r.request(old.cid, old.permit, "", nil)
		if e := r.expectConnError(old.cid); e.Code != "rejected" {
			t.Errorf("the old permit: %+v", e)
		}
		again := r.device.asks(linkID)
		again.peer = func(*browser, string) *protocol.PeerSignature { return proof }
		if e := r.expectConnError(r.newBrowser(again).cid); e.Reason != string(protocol.ReasonLease) {
			t.Errorf("the old proof: %+v", e)
		}
		r.establish(r.device.asks(linkID))

		r.restart()
		r.deliver(first)
		if got := r.lists(); got != given {
			t.Errorf("the first grant again after a restart: %s, want %s", got, given)
		}
	})
}

func TestTheReportHasEachRowWhole(t *testing.T) {
	bothWays(t, func(t *testing.T, locked bool) {
		r := newLinkRig(t, locked, harnessOpts{})
		until := r.hour()
		r.does(r.grant(linkID, until))
		r.does(r.set(aLinkID, "postgres", 15432, until))
		if rep := r.ask(1, nil); rep.MachineGrants != nil || rep.Links != nil {
			t.Errorf("a browser that did not ask was given %+v %+v", rep.MachineGrants, rep.Links)
		}
		rep := r.askMachines()
		wantLink := wire.LockMachineLink{LinkItem: wire.LinkItem{ID: aLinkID, Resource: svcFar, NotAfter: until.UnixMilli(),
			Host: wire.LinkedMachine{Machine: hostID, KeyVersion: 1, Alg: "Ed25519", KeyID: protocol.EncodeBase64URL(r.host.key[:])}}}
		if len(rep.Links) != 1 || rep.Links[0].Listen == nil || *rep.Links[0].Listen != (wire.Listen{Port: 15432, Kind: "tcp"}) {
			t.Fatalf("links: %+v", rep.Links)
		}
		// The control plane can ask for a report with a key of its own, so the names are sealed in it too.
		if got, err := r.engine.names.current().Open(protocol.NameLink, aLinkID, rep.Links[0].Name); err != nil || got != "devbox/postgres" {
			t.Errorf("the name: %q %v", got, err)
		}
		rep.Links[0].Listen, rep.Links[0].Name = nil, ""
		if rep.Links[0] != wantLink {
			t.Errorf("links: %+v, want %+v", rep.Links[0], wantLink)
		}
		want := wire.LockMachineGrant{MachineGrantItem: wire.MachineGrantItem{ID: linkID, Resource: svcA, NotAfter: until.UnixMilli(),
			Grantee: wire.MachineGrantee{Kind: "machine", LinkedMachine: wire.LinkedMachine{Machine: deviceID, KeyVersion: 1, Alg: "Ed25519", KeyID: protocol.EncodeBase64URL(r.device.key[:])}}}}
		if len(rep.MachineGrants) != 1 || rep.MachineGrants[0] != want {
			t.Errorf("grants: %+v, want %+v", rep.MachineGrants, want)
		}
	})
}

func (r *linkRig) snapshot(has func(*wire.InventorySnapshot) bool) *wire.InventorySnapshot {
	r.t.Helper()
	return r.find(func(v any) bool {
		m, ok := v.(*wire.InventorySnapshot)
		return ok && has(m)
	}, "inventory.snapshot").(*wire.InventorySnapshot)
}

func TestTheInventoryHasTheAccessAndNoNameInTheClear(t *testing.T) {
	parallel(t)
	r := newLinkRig(t, false, harnessOpts{})
	r.does(r.grant(linkID, r.hour()))
	r.does(r.set(aLinkID, "ledger", 15432, r.hour()))
	snap := r.snapshot(func(m *wire.InventorySnapshot) bool { return len(m.Links) == 1 && len(m.MachineGrants) == 1 })
	if snap.AccessRev != r.res.AccessRev() || snap.MachineGrants[0].ID != linkID || snap.Links[0].Listen == nil || snap.Links[0].Listen.Port != 15432 {
		t.Errorf("%+v", snap)
	}
	names := r.engine.names.current()
	if got, err := names.Open(protocol.NameLink, aLinkID, snap.Links[0].Name); err != nil || got != "devbox/ledger" {
		t.Errorf("the name of the service of another machine: %q %v", got, err)
	}
	at := slices.IndexFunc(snap.Resources, func(it wire.InventoryItem) bool { return it.Ref.ID == svcA })
	if at < 0 || snap.Resources[at].Label != "Service" {
		t.Fatalf("resources: %+v", snap.Resources)
	}
	if got, err := names.Open(protocol.NameService, svcA, snap.Resources[at].Name); err != nil || got != "postgres" {
		t.Errorf("the name of the service: %q %v", got, err)
	}
	r.cp.mu.Lock()
	defer r.cp.mu.Unlock()
	for _, b := range r.cp.received {
		if s := string(b); strings.Contains(s, "ledger") || strings.Contains(s, "devbox/") || strings.Contains(s, "postgres") {
			t.Errorf("a name went out in the clear: %s", s)
		}
	}
}

// A machine that holds all of it, and is then met by a control plane from before.
func TestBelowItsVersionNothingOfTheMachinesAccessGoesOutOrComesIn(t *testing.T) {
	parallel(t)
	r := newLinkRig(t, false, harnessOpts{})
	r.does(r.grant(linkID, r.hour()))
	r.does(r.set(aLinkID, "postgres", 15432, r.hour()))
	held := r.lists()
	r.cp.mu.Lock()
	r.cp.helloAckProto = engineVersion
	r.cp.mu.Unlock()
	r.session().close(wire.CloseReauth)
	s := r.nextSession()
	r.barrier()
	for _, m := range []made{r.grant(otherLinkID, r.hour()), r.renew(linkID, r.hour().Add(time.Hour), false), r.takeAway(protocol.ActLinkRevoke, linkID),
		r.set(aLinkID, "redis", 0, r.hour()), r.takeAway(protocol.ActLinkRemove, aLinkID),
		r.serviceCreate("redis"), r.serviceRename(svcA, "redis"), r.serviceDelete(svcA)} {
		if a := r.deliver(m); a.State != "failed" || a.Error == nil || a.Error.Code != "not_found" || a.Rev != "" {
			t.Errorf("%s: %+v %+v", m.kind, a, a.Error)
		}
	}
	r.cp.mu.Lock()
	sent := slices.Clone(s.received)
	r.cp.mu.Unlock()
	snapshots := 0
	for _, b := range sent {
		if strings.Contains(string(b), `"inventory.snapshot"`) {
			snapshots++
		}
		for _, member := range []string{"access_rev", "machine_grants", `"links"`, `"service"`, linkID, aLinkID} {
			if strings.Contains(string(b), member) {
				t.Errorf("%s went out: %s", member, b)
			}
		}
	}
	if snapshots == 0 {
		t.Error("no inventory went out, so nothing was shown")
	}
	b, err := wire.EncodeV(wire.ChanControl, wire.VersionMachines, &wire.PolicyRevoke{Envelope: env(), PermitIDs: []string{}, MachineGrants: []string{linkID}})
	if err != nil {
		t.Fatal(err)
	}
	s.sendRaw(1, []byte(strings.Replace(string(b), `"v":17`, `"v":16`, 1)))
	select {
	case <-s.closed:
	case <-time.After(waitLong):
		t.Error("a policy.revoke that names a machine's grant was taken below the version for it")
	}
	if after := r.lists(); after != held {
		t.Errorf("the lists went from %s to %s", held, after)
	}
	if got := r.services(); !maps.Equal(got, map[string]string{svcA: "postgres"}) {
		t.Errorf("the services are now %v", got)
	}
}

// The control plane puts a machine's proof on a browser's answer.
func TestABrowsersAnswerWithAMachinesProofIsRefused(t *testing.T) {
	parallel(t)
	r := newLinkRig(t, false, harnessOpts{})
	r.does(r.grant(linkID, r.hour()))
	if e := r.expectConnError(r.newBrowser(browserOpts{res: trmA, peer: r.device.asks(linkID).peer}).cid); e.Reason != string(protocol.ReasonLease) || r.srds.Load() != 0 {
		t.Errorf("%+v, %d remote descriptions", e, r.srds.Load())
	}
	r.establish(r.device.asks(linkID))
	r.establish(browserOpts{res: trmA})
}

// A page from before reads the answer to any other operation: it refuses one with a member it does not know.
func TestOnlyTheAccessOperationsAnswerWithARev(t *testing.T) {
	parallel(t)
	r := newLinkRig(t, false, harnessOpts{real: true})
	here, service := protocol.Ref{Kind: protocol.KindMachine, ID: testMachine}, protocol.Ref{Kind: protocol.KindService, ID: svcA}
	for kind, op := range map[protocol.Action]struct {
		target protocol.Ref
		args   string
	}{
		protocol.ActTerminalCreate: {here, `{"label":"work","cols":80,"rows":24}`},
		protocol.ActAppDiscover:    {here, `{}`},
		protocol.ActServiceCreate:  {here, `{"label":"redis","port":6379}`},
		protocol.ActServiceDelete:  {service, `{}`},
	} {
		if a := r.harness.operate(kind, op.target, op.args, nil); a.State != "succeeded" || a.Rev != "" {
			t.Errorf("%s: %+v %+v", kind, a, a.Error)
		}
	}
}

// The entry has the earlier end before the list does, so a machine that stops or fails between the two keeps
// the earlier.
func TestAnEarlierEndIsProvedBeforeItIsListed(t *testing.T) {
	parallel(t)
	r := newLinkRig(t, true, harnessOpts{})
	until := r.hour().Add(time.Hour)
	r.does(r.set(aLinkID, "postgres", 0, until))
	r.res.mu.Lock()
	r.res.afterAccess = func() {
		if err := os.Chmod(r.dir.Path(), 0o500); err != nil {
			t.Error(err)
		}
	}
	r.res.mu.Unlock()
	a := r.deliver(r.set(aLinkID, "postgres", 0, until.Add(-time.Hour)))
	if err := os.Chmod(r.dir.Path(), 0o700); err != nil {
		t.Fatal(err)
	}
	if a.State != "failed" || a.Error == nil || a.Error.Code != "state_unavailable" {
		t.Errorf("%+v %+v", a, a.Error)
	}
	if rep := r.askMachines(); len(rep.Links) != 1 || rep.Links[0].NotAfter != until.Add(-time.Hour).UnixMilli() {
		t.Errorf("reported %+v, want the end %d", rep.Links, until.Add(-time.Hour).UnixMilli())
	}
}

// One policy.revoke names a share and a machine's access, and the lock file cannot be read.
func TestAMachinesAccessIsRevokedThoughAShareCannotBe(t *testing.T) {
	parallel(t)
	r := newLinkRig(t, true, harnessOpts{})
	r.does(r.grant(linkID, r.hour()))
	if err := os.WriteFile(filepath.Join(r.dir.Path(), gate.File), []byte("torn"), 0o600); err != nil {
		t.Fatal(err)
	}
	r.session().send(&wire.PolicyRevoke{Envelope: env(), PermitIDs: []string{}, Grants: []string{shareID}, MachineGrants: []string{linkID}})
	r.barrier()
	if got := r.lists(); got != `[null,null]` {
		t.Errorf("left %s", got)
	}
}

// The host's clock ends the access, any other change has the machine forget it, and the clock goes back. The
// owner has seen a report without it by then.
func TestAccessTheHostsClockEndedIsNotBroughtBack(t *testing.T) {
	for name, c := range map[string]struct {
		give, held func(*linkRig) made
	}{
		"a service of another machine, with its port": {
			give: func(r *linkRig) made { return r.set(aLinkID, "postgres", 15432, r.hour()) },
			held: func(r *linkRig) made { return r.set(aLinkID, "postgres", 15432, r.hour().Add(time.Minute)) },
		},
		"a renewal": {
			give: func(r *linkRig) made { return r.grant(linkID, r.hour()) },
			held: func(r *linkRig) made { return r.renew(linkID, r.hour().Add(time.Minute), false) },
		},
		"a renewal with keep": {
			give: func(r *linkRig) made { return r.grant(linkID, r.hour()) },
			held: func(r *linkRig) made { return r.renew(linkID, r.hour().Add(time.Minute), true) },
		},
		"a second grant of the same ID": {
			give: func(r *linkRig) made { return r.grant(linkID, r.hour()) },
			held: func(r *linkRig) made { return r.grant(linkID, r.hour().Add(time.Minute)) },
		},
	} {
		t.Run(name, func(t *testing.T) {
			bothWays(t, func(t *testing.T, locked bool) {
				r := newLinkRig(t, locked, harnessOpts{})
				r.does(c.give(r))
				late := c.held(r)
				r.back(0, 3*time.Hour)
				r.doesNow(func() made { return r.set(otherLinkID, "redis", 0, r.hour()) })
				if rep := r.askMachines(); len(rep.MachineGrants) != 0 || len(rep.Links) != 1 || rep.Links[0].ID != otherLinkID {
					t.Fatalf("reported %+v %+v", rep.MachineGrants, rep.Links)
				}
				r.back(0, 0)
				r.refuses("delivered once the clock was right", late, "changed")
			})
		})
	}
}

// What has ended is dropped by an operation that is refused too, and the rev in that answer is one to go on with.
func TestARefusalAfterAnEndHasTheRevToGoOnWith(t *testing.T) {
	bothWays(t, func(t *testing.T, locked bool) {
		r := newLinkRig(t, locked, harnessOpts{})
		r.does(r.set(aLinkID, "postgres", 0, r.hour()))
		late := r.set(otherLinkID, "redis", 0, r.hour().Add(9*time.Hour))
		r.back(0, 3*time.Hour)
		rev := r.res.AccessRev()
		a := r.deliver(late)
		if a.State != "failed" || a.Error == nil || a.Error.Code != "changed" || a.Rev == rev || a.Rev != r.res.AccessRev() {
			t.Errorf("%+v %+v, the machine's rev is %q and was %q", a, a.Error, r.res.AccessRev(), rev)
		}
		if got := r.lists(); got != `[null,null]` {
			t.Errorf("left %s", got)
		}
		r.does(r.set(otherLinkID, "redis", 0, r.hour()))
	})
}

func TestAServiceThatEndedIsMadeAgain(t *testing.T) {
	for name, restart := range map[string]bool{"at once": false, "after a restart": true} {
		t.Run(name, func(t *testing.T) {
			bothWays(t, func(t *testing.T, locked bool) {
				r := newLinkRig(t, locked, harnessOpts{})
				r.does(r.set(aLinkID, "postgres", 15432, r.hour()))
				r.back(2*time.Hour, 2*time.Hour)
				if restart {
					r.restart()
					r.barrier()
				}
				until := r.hour()
				r.doesNow(func() made { return r.set(aLinkID, "postgres", 0, until) })
				if rep := r.askMachines(); len(rep.Links) != 1 || rep.Links[0].Ended || rep.Links[0].NotAfter != until.UnixMilli() {
					t.Errorf("reported %+v", rep.Links)
				}
			})
		})
	}
}

// The owner makes a new epoch while an operation from before it runs.
func TestAccessProvenBeforeANewEpochIsNotGoodAfterIt(t *testing.T) {
	for name, c := range map[string]struct {
		id   string
		give func(*linkRig)
		late func(*linkRig) made
	}{
		"link.grant": {id: linkID, late: func(r *linkRig) made { return r.grant(linkID, r.hour()) }},
		"link.renew with keep": {
			id:   linkID,
			give: func(r *linkRig) { r.does(r.grant(linkID, r.hour())) },
			late: func(r *linkRig) made { return r.renew(linkID, r.hour().Add(time.Hour), true) },
		},
		"link.set": {id: aLinkID, late: func(r *linkRig) made { return r.set(aLinkID, "postgres", 15432, r.hour()) }},
	} {
		t.Run(name, func(t *testing.T) {
			parallel(t)
			var during func()
			r := newLinkRig(t, true, harnessOpts{hooks: hooks{beforeOpPolicyCheck: func(protocol.Grant) {
				if f := during; f != nil {
					during = nil
					f()
				}
			}}})
			if c.give != nil {
				c.give(r)
			}
			late, km, bind := c.late(r), r.secret(), r.binding()
			at, on := make(chan struct{}), make(chan struct{})
			during = func() { close(at); <-on }
			req := r.sends(late)
			<-at
			r.change(r.passkey, locktest.NewEpoch)
			close(on)
			if a := r.openedUnder(km, bind, req, r.result(req.ID)); a.State != "failed" || a.Error == nil || a.Error.Code != "state_unavailable" {
				t.Errorf("%+v %+v", a, a.Error)
			}
			if r.engine.gate.ShareGood(c.id) {
				t.Error("it is good under the new epoch")
			}
		})
	}
}

func TestALaterEndHeldBackDoesNotUndoAnEarlierOne(t *testing.T) {
	bothWays(t, func(t *testing.T, locked bool) {
		r := newLinkRig(t, locked, harnessOpts{})
		until := r.hour()
		r.does(r.set(aLinkID, "postgres", 0, until))
		late := r.set(aLinkID, "postgres", 0, until.Add(time.Hour))
		r.does(r.set(aLinkID, "postgres", 0, until.Add(-30*time.Minute)))
		r.refuses("the later end", late, "changed")
	})
}

// The list has the end of a renewal that the lock file did not take, and the next is to one between the two.
func TestARenewalSucceedsOnlyForAnEndThatCounts(t *testing.T) {
	parallel(t)
	r := newLinkRig(t, true, harnessOpts{})
	until := r.hour()
	r.does(r.grant(linkID, until))
	r.unwritten(r.renew(linkID, until.Add(3*time.Hour), false))
	for _, c := range []struct{ asked, counts time.Duration }{{2 * time.Hour, 2 * time.Hour}, {time.Hour, 2 * time.Hour}} {
		r.does(r.renew(linkID, until.Add(c.asked), false))
		if rep := r.askMachines(); len(rep.MachineGrants) != 1 || rep.MachineGrants[0].NotAfter != until.Add(c.counts).UnixMilli() {
			t.Errorf("renewed by %s: reported %+v, want the end %d", c.asked, rep.MachineGrants, until.Add(c.counts).UnixMilli())
		}
	}
}

// An operation is in the list and not yet in the lock file when the owner gives the same access to another end.
func TestTheLockFileHasTheEndThatWasGivenLast(t *testing.T) {
	for name, c := range map[string]struct {
		before func(*linkRig, time.Time)
		late   func(*linkRig, time.Time) made
	}{
		"link.renew": {
			before: func(r *linkRig, until time.Time) { r.does(r.grant(linkID, until)) },
			late:   func(r *linkRig, until time.Time) made { return r.renew(linkID, until, false) },
		},
		"link.grant": {
			late: func(r *linkRig, until time.Time) made { return r.grant(linkID, until) },
		},
		"link.set": {
			late: func(r *linkRig, until time.Time) made { return r.set(aLinkID, "postgres", 0, until) },
		},
	} {
		overtaken := func(t *testing.T, first, last time.Duration) {
			parallel(t)
			r := newLinkRig(t, true, harnessOpts{})
			until := r.hour().Add(last)
			if c.before != nil {
				c.before(r, r.hour())
			}
			goOn := r.listed(c.late(r, r.hour().Add(first)))
			if name == "link.set" {
				r.does(r.set(aLinkID, "postgres", 0, until))
			} else {
				r.does(r.takeAway(protocol.ActLinkRevoke, linkID))
				r.does(r.grant(linkID, until))
			}
			goOn()
			rep := r.askMachines()
			var ends []int64
			for _, g := range rep.MachineGrants {
				ends = append(ends, g.NotAfter)
			}
			for _, l := range rep.Links {
				ends = append(ends, l.NotAfter)
			}
			if len(ends) != 1 || ends[0] != until.UnixMilli() {
				t.Errorf("reported the ends %v, want %d", ends, until.UnixMilli())
			}
		}
		t.Run(name+", then an earlier end", func(t *testing.T) { overtaken(t, 5*time.Hour, 0) })
		t.Run(name+", then a later end", func(t *testing.T) { overtaken(t, time.Hour, 5*time.Hour) })
	}
}

// The control plane keeps its clock back, so only the machine knows that the access has ended.
func TestAccessTheMachinesClockEndedIsNotBroughtBack(t *testing.T) {
	for name, c := range map[string]struct {
		give, unwritten, held func(*linkRig, time.Time) made
	}{
		"a service of another machine, with its port": {
			give: func(r *linkRig, until time.Time) made { return r.set(aLinkID, "postgres", 15432, until) },
			held: func(r *linkRig, until time.Time) made { return r.set(aLinkID, "postgres", 15432, until) },
		},
		"a renewal with keep": {
			give: func(r *linkRig, until time.Time) made { return r.grant(linkID, until) },
			held: func(r *linkRig, until time.Time) made { return r.renew(linkID, until, true) },
		},
		"a service of another machine, whose later end the lock file did not take": {
			give:      func(r *linkRig, until time.Time) made { return r.set(aLinkID, "postgres", 15432, until) },
			unwritten: func(r *linkRig, until time.Time) made { return r.set(aLinkID, "postgres", 15432, until) },
			held:      func(r *linkRig, until time.Time) made { return r.set(aLinkID, "postgres", 15432, until) },
		},
		"a renewal with keep, after one the lock file did not take": {
			give:      func(r *linkRig, until time.Time) made { return r.grant(linkID, until) },
			unwritten: func(r *linkRig, until time.Time) made { return r.renew(linkID, until, false) },
			held:      func(r *linkRig, until time.Time) made { return r.renew(linkID, until, true) },
		},
	} {
		t.Run(name, func(t *testing.T) {
			parallel(t)
			r := newLinkRig(t, true, harnessOpts{})
			until := r.cp.cpNow().Add(time.Minute).Truncate(time.Millisecond)
			r.does(c.give(r, until))
			late := c.held(r, until.Add(time.Hour))
			if c.unwritten != nil {
				r.unwritten(c.unwritten(r, until.Add(time.Hour)))
			}
			r.back(2*time.Minute, 0)
			r.saysEnded("past its end")
			r.refuses("delivered after its end", late, "changed")
			// It is noted once: what the owner does next goes through, and the row stays to be seen.
			r.does(r.set(otherLinkID, "redis", 0, r.hour()))
			r.does(r.grant(thirdLinkID, r.hour()))
			if rep := r.askMachines(); len(rep.MachineGrants)+len(rep.Links) != 3 {
				t.Errorf("reported %+v %+v", rep.MachineGrants, rep.Links)
			}
		})
	}
}

// The entry ends before its row, the owner keeps the access to the row's end, and the machine sleeps past that.
func TestAnEndAfterAnEarlierOneIsAnEndToo(t *testing.T) {
	parallel(t)
	r := newLinkRig(t, true, harnessOpts{})
	first := r.cp.cpNow().Add(time.Minute).Truncate(time.Millisecond)
	last := first.Add(3 * time.Minute)
	r.does(r.grant(linkID, first))
	r.unwritten(r.renew(linkID, last, false))
	r.back(2*time.Minute, 0)
	r.doesNow(func() made { return r.renew(linkID, last, true) })
	late := r.renew(linkID, last.Add(time.Hour), true)
	r.back(5*time.Minute, 0)
	if rep := r.askMachines(); len(rep.MachineGrants) != 1 || !rep.MachineGrants[0].Ended {
		t.Fatalf("reported %+v", rep.MachineGrants)
	}
	r.refuses("delivered after the last end", late, "changed")
}

// The control plane has an operation run just as the access ends by the machine's own clock, and has the report
// made before the operation is done.
func TestAnEndDuringAnOperationIsNotUndoneByIt(t *testing.T) {
	service := func(r *linkRig, until time.Time) made { return r.set(aLinkID, "postgres", 15432, until) }
	grant := func(r *linkRig, until time.Time) made { return r.grant(linkID, until) }
	keep := func(r *linkRig, until time.Time) made { return r.renew(linkID, until, true) }
	for name, c := range map[string]struct {
		give, late, again func(*linkRig, time.Time) made
		stopped           func(*linkRig, made) func() wire.OperationReply
		// The machine writes the end down before the operation goes on.
		noted bool
	}{
		"a renewal": {give: grant, again: keep, stopped: (*linkRig).listed,
			late: func(r *linkRig, until time.Time) made { return r.renew(linkID, until, false) }},
		"a renewal, and the end is noted": {give: grant, again: keep, stopped: (*linkRig).listed, noted: true,
			late: func(r *linkRig, until time.Time) made { return r.renew(linkID, until, false) }},
		"a renewal with keep":                                {give: grant, late: keep, again: keep, stopped: (*linkRig).listed},
		"a renewal with keep, and the end is noted":          {give: grant, late: keep, again: keep, stopped: (*linkRig).listed, noted: true},
		"a renewal with keep, not yet listed":                {give: grant, late: keep, again: keep, stopped: (*linkRig).judged},
		"a service of another machine":                       {give: service, late: service, again: service, stopped: (*linkRig).listed},
		"a service of another machine, and the end is noted": {give: service, late: service, again: service, stopped: (*linkRig).listed, noted: true},
		"a service of another machine, not yet listed":       {give: service, late: service, again: service, stopped: (*linkRig).judged},
	} {
		t.Run(name, func(t *testing.T) {
			parallel(t)
			r := newLinkRig(t, true, harnessOpts{})
			until := r.cp.cpNow().Add(time.Minute).Truncate(time.Millisecond)
			r.does(c.give(r, until))
			other := c.again(r, until.Add(2*time.Hour))
			goOn := c.stopped(r, c.late(r, until.Add(time.Hour)))
			r.ahead.Store(int64(2 * time.Minute))
			r.saysEnded("past its end")
			if c.noted {
				r.hostRevokes("mgr_01J00000000000000000000ZZZ")
			}
			if a := goOn(); a.State != "failed" || a.Error == nil || a.Error.Code != "state_unavailable" {
				t.Errorf("%+v %+v", a, a.Error)
			}
			r.saysEnded("once the operation was done")
			r.refuses("another from before the end", other, "changed")
			r.does(c.again(r, until.Add(2*time.Hour)))
			if rep := r.askMachines(); len(rep.MachineGrants) == 1 && rep.MachineGrants[0].Ended || len(rep.Links) == 1 && rep.Links[0].Ended {
				t.Errorf("given again, and reported %+v %+v", rep.MachineGrants, rep.Links)
			}
		})
	}
}

// The owner is told that it failed, and gives the access again with the rev of that answer: once, not twice.
func TestAccessThatEndedDuringAnOperationIsGivenAgainAtOnce(t *testing.T) {
	service := func(r *linkRig, until time.Time) made { return r.set(aLinkID, "postgres", 15432, until) }
	grant := func(r *linkRig, until time.Time) made { return r.grant(linkID, until) }
	keep := func(r *linkRig, until time.Time) made { return r.renew(linkID, until, true) }
	for name, c := range map[string]struct {
		give, late, again func(*linkRig, time.Time) made
		stopped           func(*linkRig, made) func() wire.OperationReply
	}{
		"a renewal": {give: grant, again: keep, stopped: (*linkRig).listed,
			late: func(r *linkRig, until time.Time) made { return r.renew(linkID, until, false) }},
		"a renewal with keep":                          {give: grant, late: keep, again: keep, stopped: (*linkRig).listed},
		"a renewal with keep, not yet listed":          {give: grant, late: keep, again: keep, stopped: (*linkRig).judged},
		"a service of another machine":                 {give: service, late: service, again: service, stopped: (*linkRig).listed},
		"a service of another machine, not yet listed": {give: service, late: service, again: service, stopped: (*linkRig).judged},
	} {
		t.Run(name, func(t *testing.T) {
			parallel(t)
			r := newLinkRig(t, true, harnessOpts{})
			until := r.cp.cpNow().Add(time.Minute).Truncate(time.Millisecond)
			r.does(c.give(r, until))
			goOn := c.stopped(r, c.late(r, until.Add(time.Hour)))
			r.ahead.Store(int64(2 * time.Minute))
			if a := goOn(); a.State != "failed" || a.Error == nil || a.Error.Code != "state_unavailable" || a.Rev != r.res.AccessRev() {
				t.Errorf("%+v %+v, the machine's rev is %q", a, a.Error, r.res.AccessRev())
			}
			r.does(c.again(r, until.Add(2*time.Hour)))
			if rep := r.askMachines(); len(rep.MachineGrants)+len(rep.Links) != 1 || len(rep.MachineGrants) == 1 && rep.MachineGrants[0].Ended || len(rep.Links) == 1 && rep.Links[0].Ended {
				t.Errorf("given again, and reported %+v %+v", rep.MachineGrants, rep.Links)
			}
		})
	}
}

// The log answers an operation that comes again after a restart, and the lock file follows that answer.
func TestAnOperationFromBeforeTheEndDoesNotUndoItAfterARestart(t *testing.T) {
	for name, c := range map[string]struct {
		give, late func(*linkRig, time.Time) made
	}{
		"a renewal": {
			give: func(r *linkRig, until time.Time) made { return r.grant(linkID, until) },
			late: func(r *linkRig, until time.Time) made { return r.renew(linkID, until, false) },
		},
		"a service of another machine": {
			give: func(r *linkRig, until time.Time) made { return r.set(aLinkID, "postgres", 15432, until) },
			late: func(r *linkRig, until time.Time) made { return r.set(aLinkID, "postgres", 15432, until) },
		},
	} {
		t.Run(name, func(t *testing.T) {
			parallel(t)
			r := newLinkRig(t, true, harnessOpts{})
			until := r.cp.cpNow().Add(time.Minute).Truncate(time.Millisecond)
			r.does(c.give(r, until))
			late := c.late(r, until.Add(time.Hour))
			r.unwritten(late)
			r.ahead.Store(int64(2 * time.Minute))
			r.saysEnded("past its end")
			r.restart()
			r.barrier()
			if a := r.deliver(late); a.State != "failed" || a.Error == nil || a.Error.Code != "state_unavailable" {
				t.Errorf("%+v %+v", a, a.Error)
			}
			r.saysEnded("delivered again")
		})
	}
}

func TestTheHostSeesWhatTheManagerHasOfAccess(t *testing.T) {
	parallel(t)
	r := newLinkRig(t, true, harnessOpts{})
	until := r.hour()
	r.does(r.set(aLinkID, "postgres", 0, until))
	f := managerResources{m: r.res.access.Load()}
	if end, after, held := f.MachineAccess(aLinkID); end != until.UnixMilli() || after != 0 || !held {
		t.Errorf("ends at %d, after %d, held %v", end, after, held)
	}
	if !f.HasPort(5432) || f.HasPort(5433) || len(f.Links()) != 1 {
		t.Errorf("port 5432 %v, port 5433 %v, links %v", f.HasPort(5432), f.HasPort(5433), f.Links())
	}
}
