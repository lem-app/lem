// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"encoding/json"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	svcOne = "svc_01ARZ3NDEKTSV4RRFFQ69G5FA1"
	svcTwo = "svc_01ARZ3NDEKTSV4RRFFQ69G5FA2"
	mgrA   = "mgr_01ARZ3NDEKTSV4RRFFQ69G5FAA"
	mgrB   = "mgr_01ARZ3NDEKTSV4RRFFQ69G5FAB"
	mgrC   = "mgr_01ARZ3NDEKTSV4RRFFQ69G5FAC"
)

var aKeyID = strings.Repeat("A", 43)

func svc(id string) resource.Ref { return resource.Ref{Kind: resource.KindService, ID: id} }

func newAccessEnv(t *testing.T) *env {
	t.Helper()
	e := newEnv(t)
	now := time.Now().UTC()
	if err := e.m.update(func(st *state.State) error {
		for i, id := range []string{svcOne, svcTwo} {
			st.Resources = append(st.Resources, state.Resource{Meta: resource.Meta{Ref: svc(id), Label: fmt.Sprintf("db-%d", i), CreatedAt: now, UpdatedAt: now},
				Service: &state.ServiceRecord{Spec: resource.AppSpec{Upstream: resource.Upstream{Kind: "loopback", Addr: netip.MustParseAddrPort("127.0.0.1:5432")}}}})
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return e
}

func pin(machine, alg string) wire.LinkedMachine {
	return wire.LinkedMachine{Machine: machine, KeyVersion: 1, Alg: alg, KeyID: aKeyID}
}

func (e *env) access(kind resource.OpKind, target resource.Ref, args any) Outcome {
	e.t.Helper()
	b, err := json.Marshal(args)
	if err != nil {
		e.t.Fatal(err)
	}
	raw := fmt.Sprintf(`{"key":%q,"not_after":%d,"kind":%q,"target":{"kind":%q,"id":%q},"args":%s}`, randomID(), e.now().Add(time.Minute).UnixMilli(), kind, target.Kind, target.ID, b)
	var req protocol.OperationRequest
	if err := json.Unmarshal([]byte(raw), &req); err != nil {
		e.t.Fatal(err)
	}
	return e.m.applyOperation(e.t.Context(), e.grant(target, kind.Action()), []byte(raw), req, wire.MaxVersion, nil)
}

func (e *env) giveTo(service, id string, who wire.LinkedMachine) Outcome {
	e.t.Helper()
	return e.access(resource.OpLinkGrant, svc(service), wire.LinkGrantArgs{Rev: e.m.AccessRev(), GrantID: id,
		Grantee: wire.MachineGrantee{Kind: "machine", LinkedMachine: who}, NotAfter: e.now().Add(time.Hour).UnixMilli(), Display: "laptop"})
}

func (e *env) use(id string, host wire.LinkedMachine, machineName, name string) Outcome {
	e.t.Helper()
	return e.access(resource.OpLinkSet, machine, wire.LinkSetArgs{Rev: e.m.AccessRev(), LinkID: id, Host: host, Resource: svcTwo,
		Name: name, MachineName: machineName, NotAfter: e.now().Add(time.Hour).UnixMilli()})
}

func succeeded(t *testing.T, what string, o Outcome) {
	t.Helper()
	if o.State != resource.OpSucceeded {
		t.Fatalf("%s: %+v %v", what, o, o.Error)
	}
}

func (e *env) refusesAccess(what string, code resource.Code, f func() Outcome) {
	e.t.Helper()
	before := e.m.cfg.Store.Snapshot()
	if o := f(); o.State != resource.OpFailed || o.Error == nil || o.Error.Code != code {
		e.t.Errorf("%s: %+v %v, want %s", what, o, o.Error, code)
	}
	after := e.m.cfg.Store.Snapshot()
	if !reflect.DeepEqual(after.MachineGrants, before.MachineGrants) || !reflect.DeepEqual(after.Links, before.Links) || after.AccessRev != before.AccessRev {
		e.t.Errorf("%s: it was refused and the lists changed", what)
	}
}

func TestNoAccessUnderALabelThisEngineCannotCheck(t *testing.T) {
	parallel(t)
	e := newAccessEnv(t)
	for _, alg := range []string{"EdDSA", "ed25519", "ML-DSA-65"} {
		e.refusesAccess("a grant under "+alg, resource.ErrInvalidArgument, func() Outcome { return e.giveTo(svcOne, mgrA, pin("m_laptop", alg)) })
		e.refusesAccess("a host under "+alg, resource.ErrInvalidArgument, func() Outcome { return e.use(mgrA, pin("m_devbox", alg), "devbox", "db") })
	}
	e.refusesAccess("this machine as the one that gets it", resource.ErrInvalidArgument, func() Outcome { return e.giveTo(svcOne, mgrA, pin(machineID, "Ed25519")) })
	e.refusesAccess("this machine as the host", resource.ErrInvalidArgument, func() Outcome { return e.use(mgrA, pin(machineID, "Ed25519"), "devbox", "db") })
	e.refusesAccess("a service there is not", resource.ErrNotFound, func() Outcome { return e.giveTo("svc_01ARZ3NDEKTSV4RRFFQ69G5FA9", mgrA, pin("m_laptop", "Ed25519")) })
	e.refusesAccess("90 days and an hour", resource.ErrInvalidArgument, func() Outcome {
		return e.access(resource.OpLinkGrant, svc(svcOne), wire.LinkGrantArgs{Rev: e.m.AccessRev(), GrantID: mgrA, Display: "laptop",
			Grantee: wire.MachineGrantee{Kind: "machine", LinkedMachine: pin("m_laptop", "Ed25519")}, NotAfter: e.now().Add(90*24*time.Hour + time.Hour).UnixMilli()})
	})
}

type network struct {
	noLock
	ms []lock.RosterMachine
}

func (n network) InNetwork() []lock.RosterMachine { return n.ms }

// The network's grant is, for each that asks, what the list has of it then: nothing of it is kept in the grant.
func TestAGrantToTheNetworkIsForWhoeverIsListedWhenAsked(t *testing.T) {
	parallel(t)
	e := newAccessEnv(t)
	toAll := func(who wire.LinkedMachine) Outcome {
		return e.access(resource.OpLinkGrant, svc(svcOne), wire.LinkGrantArgs{Rev: e.m.AccessRev(), GrantID: mgrA, Display: "All machines",
			Grantee: wire.MachineGrantee{Kind: wire.GranteeNetwork, LinkedMachine: who}, NotAfter: e.now().Add(time.Hour).UnixMilli()})
	}
	succeeded(t, "a grant to the network", toAll(wire.LinkedMachine{}))
	succeeded(t, "a grant to one", e.giveTo(svcOne, mgrB, pin("m_laptop", "Ed25519")))
	for _, ms := range [][]lock.RosterMachine{
		nil,
		{{ID: "m_laptop", KeyVersion: 2, KeyAlg: "Ed25519", KeyID: protocol.KeyID{2}}},
		{{ID: "m_laptop", KeyVersion: 3, KeyAlg: "Ed25519", KeyID: protocol.KeyID{3}}, {ID: "m_other", KeyVersion: 1, KeyAlg: "Ed25519", KeyID: protocol.KeyID{4}}},
	} {
		e.m.SetProven(network{ms: ms})
		for _, asker := range []string{"m_laptop", "m_other", "m_stranger", ""} {
			who, listed := lock.MachineIn(ms, asker)
			g, ok := e.m.MachineGrant(mgrA, asker)
			if ok != listed || ok && (lock.RosterMachine{ID: g.Machine, KeyVersion: g.KeyVersion, KeyAlg: g.KeyAlg, KeyID: g.KeyID}) != who {
				t.Errorf("%q, of %+v: %v %+v", asker, ms, ok, g)
			}
		}
		if g, ok := e.m.MachineGrant(mgrB, "m_other"); !ok || g.Machine != "m_laptop" || g.KeyVersion != 1 {
			t.Errorf("a grant to one is %v %+v", ok, g)
		}
	}
}

func TestAMachineHeldWithNoKeyIsAnotherOneOfTheNetwork(t *testing.T) {
	parallel(t)
	e := newAccessEnv(t)
	devbox := wire.LinkedMachine{Machine: "m_devbox"}
	use := func(host wire.LinkedMachine) func() Outcome {
		return func() Outcome { return e.use(mgrA, host, "devbox", "db") }
	}
	e.refusesAccess("with no list", resource.ErrInvalidArgument, use(devbox))
	e.m.SetProven(network{ms: []lock.RosterMachine{{ID: "m_devbox", KeyVersion: 1}, {ID: machineID, KeyVersion: 1}}})
	e.refusesAccess("not in the list", resource.ErrInvalidArgument, use(wire.LinkedMachine{Machine: "m_laptop"}))
	e.refusesAccess("this machine", resource.ErrInvalidArgument, use(wire.LinkedMachine{Machine: machineID}))
	succeeded(t, "one in the list", use(devbox)())
	if l, ok := e.m.Link(mgrA); !ok || !l.Host.Listed() {
		t.Errorf("held as %+v", l.Host)
	}
}

func TestTheListsOfAccessAreBounded(t *testing.T) {
	parallel(t)
	e := newAccessEnv(t)
	id := func(i int) string { return fmt.Sprintf("mgr_01ARZ3NDEKTSV4RRFFQ69G%04d", i) }
	for i := range 256 {
		succeeded(t, "a grant", e.giveTo(svcOne, id(i), pin("m_laptop", "Ed25519")))
		succeeded(t, "a service of another", e.use(id(1000+i), pin("m_devbox", "Ed25519"), "devbox", fmt.Sprintf("db-%d", i)))
	}
	e.refusesAccess("the 257th grant", resource.ErrTooLarge, func() Outcome { return e.giveTo(svcOne, mgrA, pin("m_laptop", "Ed25519")) })
	e.refusesAccess("the 257th service of another", resource.ErrTooLarge, func() Outcome { return e.use(mgrA, pin("m_devbox", "Ed25519"), "devbox", "one-more") })
	succeeded(t, "one held, renewed", e.use(id(1000), pin("m_devbox", "Ed25519"), "devbox", "db-0"))
}

func TestTheTwoNamesAreOneServices(t *testing.T) {
	parallel(t)
	e := newAccessEnv(t)
	devbox, other := pin("m_devbox", "Ed25519"), pin("m_other", "Ed25519")
	succeeded(t, "the first", e.use(mgrA, devbox, "devbox", "db"))
	e.refusesAccess("both names again", resource.ErrNameTaken, func() Outcome { return e.use(mgrB, devbox, "devbox", "db") })
	e.refusesAccess("the machine's name for another machine", resource.ErrNameTaken, func() Outcome { return e.use(mgrB, other, "devbox", "cache") })
	e.refusesAccess("the ID for another machine", resource.ErrInvalidArgument, func() Outcome { return e.use(mgrA, other, "devbox-2", "db") })
	succeeded(t, "another service of the same machine", e.use(mgrB, devbox, "devbox", "cache"))

	// What Lock ended holds neither.
	e.m.SetProven(ended{noLock{}, mgrA})
	succeeded(t, "the names of one Lock ended", e.use(mgrC, devbox, "devbox", "db"))
	if st := e.m.cfg.Store.Snapshot(); st.FindLink(mgrA) >= 0 || st.FindLink(mgrC) < 0 {
		t.Errorf("%+v", st.Links)
	}
}

type ended struct {
	noLock
	id string
}

func (l ended) ShareGood(id string) bool { return id != l.id }

// Whoever judges the connections is told of every change, or one whose grant is gone stays until its lease is
// next asked.
func TestEveryChangeOfTheAccessIsTold(t *testing.T) {
	parallel(t)
	e := newAccessEnv(t)
	var told atomic.Int32
	e.m.OnSharesChanged(func() { told.Add(1) })
	laptop, devbox := pin("m_laptop", "Ed25519"), pin("m_devbox", "Ed25519")
	for _, c := range []struct {
		what string
		do   func() Outcome
		told int32
	}{
		{"link.grant", func() Outcome { return e.giveTo(svcOne, mgrA, laptop) }, 1},
		{"link.renew", func() Outcome {
			return e.access(resource.OpLinkRenew, svc(svcOne), wire.LinkRenewArgs{Rev: e.m.AccessRev(), GrantID: mgrA, NotAfter: e.now().Add(2 * time.Hour).UnixMilli()})
		}, 1},
		{"link.revoke", func() Outcome {
			return e.access(resource.OpLinkRevoke, svc(svcOne), wire.LinkRevokeArgs{GrantID: mgrA})
		}, 1},
		{"link.set", func() Outcome { return e.use(mgrB, devbox, "devbox", "db") }, 1},
		{"link.remove", func() Outcome { return e.access(resource.OpLinkRemove, machine, wire.LinkRemoveArgs{LinkID: mgrB}) }, 1},
		{"a grant for what follows", func() Outcome { return e.giveTo(svcOne, mgrC, laptop) }, 1},
		{"its end by the control plane's clock", func() Outcome {
			e.setNow(e.now().Add(3 * time.Hour))
			e.m.pruneExpiredShares()
			return Outcome{State: resource.OpSucceeded}
		}, 1},
	} {
		told.Store(0)
		succeeded(t, c.what, c.do())
		if n := told.Load(); n != c.told {
			t.Errorf("%s was told %d times, want %d", c.what, n, c.told)
		}
	}
	if st := e.m.cfg.Store.Snapshot(); len(st.MachineGrants)+len(st.Links) != 0 {
		t.Errorf("left %+v %+v", st.MachineGrants, st.Links)
	}
}

type ownClock struct {
	noLock
	now *atomic.Int64
}

func (c ownClock) Passed(_ string, notAfter int64) int64 {
	if c.now.Load() < notAfter {
		return 0
	}
	return notAfter
}

// An end by the machine's own clock is a taking away, once for each time it comes: a revision that changed at
// every look would let nothing through.
func TestAnEndByTheMachinesClockCountsOnce(t *testing.T) {
	parallel(t)
	e := newAccessEnv(t)
	var now atomic.Int64
	now.Store(e.now().UnixMilli())
	e.m.SetProven(ownClock{now: &now})
	end := e.now().Add(time.Hour).UnixMilli()
	succeeded(t, "a grant", e.giveTo(svcOne, mgrA, pin("m_laptop", "Ed25519")))
	e.setNow(e.now().Add(time.Second))
	later := e.now().Add(time.Hour).UnixMilli()
	succeeded(t, "a service of another", e.use(mgrB, pin("m_devbox", "Ed25519"), "devbox", "db"))
	var told atomic.Int32
	e.m.OnSharesChanged(func() { told.Add(1) })
	for _, c := range []struct {
		what string
		at   int64
		ends bool
	}{
		{"before the end", end - 1, false},
		{"at the end", end, true},
		{"after it", end + 1, false},
		{"at the other's", later, true},
		{"the clock set back between the two", later - 1, false},
		{"the clock set back", end - 1, false},
		{"at the end again", end, true},
	} {
		now.Store(c.at)
		told.Store(0)
		before := e.m.cfg.Store.Snapshot()
		for range 3 {
			e.m.pruneExpiredShares()
		}
		after := e.m.cfg.Store.Snapshot()
		if ended := after.AccessRev != before.AccessRev; ended != c.ends || (after.InventorySeq > before.InventorySeq) != c.ends || (told.Load() == 1) != c.ends {
			t.Errorf("%s: a new revision %t, the inventory from %d to %d, told %d times", c.what, ended, before.InventorySeq, after.InventorySeq, told.Load())
		}
		if len(after.MachineGrants) != 1 || len(after.Links) != 1 {
			t.Errorf("%s: left %+v %+v", c.what, after.MachineGrants, after.Links)
		}
	}
}

func TestAServiceTakesItsAccessWithIt(t *testing.T) {
	parallel(t)
	e := newAccessEnv(t)
	laptop := pin("m_laptop", "Ed25519")
	for id, service := range map[string]string{mgrA: svcOne, mgrB: svcOne, mgrC: svcTwo} {
		succeeded(t, "link.grant", e.giveTo(service, id, laptop))
	}
	var told atomic.Int32
	e.m.OnSharesChanged(func() { told.Add(1) })
	held := wire.LinkGrantArgs{Rev: e.m.AccessRev(), GrantID: mgrA, Grantee: wire.MachineGrantee{Kind: "machine", LinkedMachine: laptop},
		NotAfter: e.now().Add(time.Hour).UnixMilli(), Display: "laptop"}
	seq := e.m.cfg.Store.Snapshot().InventorySeq
	succeeded(t, "service.delete", e.access(resource.OpServiceDelete, svc(svcOne), wire.EmptyArgs{}))
	if got := e.m.cfg.Store.Snapshot().InventorySeq; got != seq+1 {
		t.Errorf("the service and its access went in %d writes", got-seq)
	}
	for id, there := range map[string]bool{mgrA: false, mgrB: false, mgrC: true} {
		if _, ok := e.m.MachineGrant(id, "m_laptop"); ok != there {
			t.Errorf("%s is held: %t, want %t", id, ok, there)
		}
	}
	if told.Load() != 1 {
		t.Errorf("told %d times", told.Load())
	}
	e.refusesAccess("one made before", resource.ErrChanged, func() Outcome { return e.access(resource.OpLinkGrant, svc(svcTwo), held) })
	rev := e.m.AccessRev()
	succeeded(t, "taking away at a service that is gone", e.access(resource.OpLinkRevoke, svc(svcOne), wire.LinkRevokeArgs{GrantID: mgrA}))
	if e.m.AccessRev() == rev {
		t.Error("taking away what is not held left the rev")
	}
}

// The state is of schema 4 while there is something an engine from before would not enforce, and no longer.
func TestTheAccessIsKeptAndKeepsOlderEnginesOut(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	if s := stateSchema(t, e.dir); s != "1" {
		t.Fatalf("with none of it the schema is %s", s)
	}
	succeeded(t, "link.set", e.use(mgrB, pin("m_devbox", "Ed25519"), "devbox", "db"))
	was, rev := e.m.cfg.Store.Snapshot(), e.m.AccessRev()
	raw, err := os.ReadFile(filepath.Join(e.dir, state.FileName))
	if s := stateSchema(t, e.dir); s != "4" || err != nil || strings.Contains(string(raw), rev) {
		t.Fatalf("the schema is %s, and the rev is on disk: %t (%v)", s, strings.Contains(string(raw), rev), err)
	}
	e.restart()
	if st := e.m.cfg.Store.Snapshot(); !reflect.DeepEqual(st.Links, was.Links) || st.AccessRev == rev || st.AccessRev == "" {
		t.Errorf("after a restart: %+v rev %q, was %+v %q", st.Links, st.AccessRev, was.Links, rev)
	}
	succeeded(t, "link.remove", e.access(resource.OpLinkRemove, machine, wire.LinkRemoveArgs{LinkID: mgrB}))
	if s := stateSchema(t, e.dir); s != "1" {
		t.Errorf("with none of it left the schema is %s", s)
	}
}

// Planted: a port here that whoever may reach one of this machine's own would find the other machine's at.
func TestALocalPortIsNoneThatIsInUseHere(t *testing.T) {
	parallel(t)
	e := newAccessEnv(t)
	at := func(port uint16) resource.AppSpec {
		return resource.AppSpec{Upstream: resource.Upstream{Kind: "loopback", Addr: netip.AddrPortFrom(netip.MustParseAddr("::1"), port)}}
	}
	if err := e.m.update(func(st *state.State) error {
		st.Resources[st.Find(svcOne)].Service.Spec = at(3000)
		st.Resources = append(st.Resources, state.Resource{Meta: resource.Meta{Ref: resource.Ref{Kind: resource.KindApp, ID: "app_01ARZ3NDEKTSV4RRFFQ69G5FA3"}, Label: "app", CreatedAt: e.now(), UpdatedAt: e.now()},
			App: &state.AppRecord{Spec: at(3001), Reachability: resource.AppUnreachable}})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	set := func(id, name string, port int) Outcome {
		args := wire.LinkSetArgs{Rev: e.m.AccessRev(), LinkID: id, Host: pin("m_devbox", "Ed25519"), Resource: svcTwo, Name: name, MachineName: "devbox",
			NotAfter: e.now().Add(time.Hour).UnixMilli()}
		if port != 0 {
			args.Listen = &wire.Listen{Port: port, Kind: "tcp"}
		}
		return e.access(resource.OpLinkSet, machine, args)
	}
	succeeded(t, "one nobody has", set(mgrA, "postgres", 3002))
	succeeded(t, "one with no port", set(mgrB, "redis", 0))
	for what, port := range map[string]int{"a service's here": 3000, "an app's here": 3001, "another access's": 3002} {
		e.refusesAccess(what, resource.ErrInvalidArgument, func() Outcome { return set(mgrB, "redis", port) })
		e.refusesAccess(what+", for a new one", resource.ErrInvalidArgument, func() Outcome { return set(mgrC, "mysql", port) })
	}
	e.serviceIs(svcOne, netip.MustParseAddrPort("127.0.0.1:3002"), 0)
	succeeded(t, "the one it has, though a service was made there", set(mgrA, "postgres", 3002))
	succeeded(t, "another", set(mgrA, "postgres", 3003))
	e.refusesAccess("back to it", resource.ErrInvalidArgument, func() Outcome { return set(mgrA, "postgres", 3002) })
}
