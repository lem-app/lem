// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/dial"
	"github.com/lem-app/lem/internal/engine/gate"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func (d device) listed() lock.RosterMachine {
	return lock.RosterMachine{ID: d.id, KeyVersion: d.version, KeyAlg: protocol.KeyAlgEd25519, KeyID: d.key}
}

func inOrder(ds []device) (out []lock.RosterMachine) {
	for _, d := range ds {
		out = append(out, d.listed())
	}
	slices.SortFunc(out, func(a, b lock.RosterMachine) int { return strings.Compare(a.ID, b.ID) })
	return out
}

func networkOf(ds []device) *wire.NetworkRoster {
	m := &wire.NetworkRoster{Envelope: env(), Seq: 1, Machines: []wire.PinnedMachine{}}
	for _, x := range inOrder(ds) {
		m.Machines = append(m.Machines, wire.PinnedMachine{Machine: x.ID, KeyVersion: x.KeyVersion, Alg: x.KeyAlg, KeyID: protocol.EncodeBase64URL(x.KeyID[:])})
	}
	return m
}

// networkIs tells the machine who is in the network: the owner's signed list with Lock on, and else the control
// plane's. Either comes from the control plane, with no browser there.
func (r *linkRig) networkIs(ds ...device) {
	r.t.Helper()
	if r.lock != nil {
		r.rosters++
		r.givesRoster(r.lock.Roster(r.passkey, r.rosters, inOrder(ds)...))
	} else {
		r.session().send(networkOf(ds))
	}
	r.barrier()
	if got := r.engine.gate.InNetwork(); !slices.Equal(got, inOrder(ds)) {
		r.t.Fatalf("in the network %+v, want %+v", got, ds)
	}
}

func (r *linkRig) toAll(id string) made {
	return r.make(protocol.ActLinkGrant, fmt.Sprintf(`{"rev":%q,"grant_id":%q,"grantee":{"kind":"network"},"not_after":%d,"display":"All machines"}`,
		r.res.AccessRev(), id, r.hour().UnixMilli()))
}

// admitsNot is a refusal at the permit, before anything is made for whoever asks.
func (r *linkRig) admitsNot(what string, o browserOpts) {
	r.t.Helper()
	pcs := r.pcs.Load()
	if e := r.expectConnError(r.newBrowser(o).cid); e.Reason != string(protocol.ReasonPrincipal) || r.pcs.Load() != pcs {
		r.t.Errorf("%s: %+v, %d peer connections made", what, e, r.pcs.Load()-pcs)
	}
}

// staysOut is a refusal at the permit or at the answer.
func (r *linkRig) staysOut(what string, o browserOpts) {
	r.t.Helper()
	srds := r.srds.Load()
	if r.expectConnError(r.newBrowser(o).cid); r.srds.Load() != srds {
		r.t.Errorf("%s: it came past its answer", what)
	}
}

func (r *linkRig) isLive(b *browser) bool {
	hc := r.engine.conn(b.cid)
	if hc == nil {
		return false
	}
	_, live := hc.lease.Grant()
	return live
}

func (r *linkRig) ends(what string, b *browser) {
	r.t.Helper()
	waitFor(r.t, func() bool { return r.engine.conn(b.cid) == nil }, what+": the end of the connection")
}

func (d device) named(id string) device { d.id = id; return d }

func (d device) at(version uint32) device { d.version = version; return d }

func (d device) keyed(o device) device { d.key, d.priv = o.key, o.priv; return d }

func TestAServiceOpenToAllMachinesAdmitsThoseInTheNetworkNow(t *testing.T) {
	bothWays(t, func(t *testing.T, locked bool) {
		r := newLinkRig(t, locked, harnessOpts{})
		d, other := r.device, newDevice(t).named("m_other")
		r.does(r.toAll(linkID))
		r.admitsNot("before any list", d.asks(linkID))
		r.networkIs(other)
		r.admitsNot("not in the list", d.asks(linkID))
		r.establish(other.asks(linkID))
		r.networkIs(other, d.at(2))
		r.admitsNot("at the key version before the list's", d.asks(linkID))
		r.admitsNot("at the one after it", d.at(3).asks(linkID))
		r.establish(d.at(2).asks(linkID))
	})
}

func TestAnotherKeyUnderAListedNameIsRefused(t *testing.T) {
	bothWays(t, func(t *testing.T, locked bool) {
		r := newLinkRig(t, locked, harnessOpts{})
		r.does(r.toAll(linkID))
		r.networkIs(r.device)
		honest := r.device.keyed(newDevice(t))
		liar := honest
		liar.key = r.device.key
		for what, d := range map[string]device{"which it says": honest, "said to be the list's": liar} {
			srds := r.srds.Load()
			if e := r.expectConnError(r.newBrowser(d.asks(linkID)).cid); e.Reason != string(protocol.ReasonLease) || r.srds.Load() != srds {
				t.Errorf("%s: %+v, %d remote descriptions more", what, e, r.srds.Load()-srds)
			}
		}
		r.establish(r.device.asks(linkID))
	})
}

// To be in the network is no access: a grant on the very service is.
func TestAMachineOfTheNetworkReachesNoMoreThanWasOpened(t *testing.T) {
	bothWays(t, func(t *testing.T, locked bool) {
		r := newLinkRig(t, locked, harnessOpts{})
		d, other := r.device, newDevice(t).named("m_other")
		r.networkIs(d, other)
		r.admitsNot("with no grant", d.asks(linkID))
		r.does(r.make(protocol.ActLinkGrant, other.grantArgs(r.res.AccessRev(), otherLinkID, r.hour())))
		r.admitsNot("with another machine's", d.asks(otherLinkID))
		r.does(r.toAll(linkID))
		redis := r.succeeds(r.serviceCreate("redis")).Target.ID
		r.admitsNot("another service than the one opened", d.asksAt(redis, linkID))
	})
}

// No permit of a person's can name a machine's grant: the permit vectors have that.
func TestAGrantToTheNetworkIsForTheOwnersMachinesAlone(t *testing.T) {
	bothWays(t, func(t *testing.T, locked bool) {
		r := newLinkRig(t, locked, harnessOpts{})
		r.does(r.toAll(linkID))
		r.networkIs(r.device)
		o := r.device.asks(linkID)
		mut := o.permitMut
		o.permitMut = func(c *protocol.ConnectionClaims) { mut(c); c.Subject = guestSub }
		r.admitsNot("a machine of a guest's", o)
	})
}

const otherOrigin = "https://lem.app.lem.test"

func origins(o ...string) func(*lock.Trust) { return func(t *lock.Trust) { t.Origins = o } }

func TestLeavingTheNetworkEndsWhatStoodOnIt(t *testing.T) {
	const listed, neighbour, one = "the machine's", "another machine's", "the machine's under a grant of its own"
	without := func(r *linkRig, d, other device) { r.networkIs(other) }
	rekeyed := func(r *linkRig, d, other device) { r.networkIs(d.keyed(newDevice(r.t)), other) }
	reversioned := func(r *linkRig, d, other device) { r.networkIs(d.at(2), other) }
	for _, c := range []struct {
		name   string
		locked bool
		event  func(r *linkRig, d, other device)
		stay   []string
	}{
		{"the control plane's list drops it", false, without, []string{neighbour, one}},
		{"the control plane's list has it under another key", false, rekeyed, []string{neighbour, one}},
		{"the control plane's list has it at another key version", false, reversioned, []string{neighbour, one}},
		{"Lock is turned on, with no list yet", false, func(r *linkRig, _, _ device) { r.turnOn() }, nil},
		{"the owner's list drops it", true, without, []string{neighbour, one}},
		{"the owner's list has it under another key", true, rekeyed, []string{neighbour, one}},
		{"the owner's list has it at another key version", true, reversioned, []string{neighbour, one}},
		{"a new epoch", true, func(r *linkRig, _, _ device) { r.change(r.passkey, locktest.NewEpoch) }, nil},
		{"the owner's list lapses", true, func(r *linkRig, _, _ device) { r.change(r.passkey, origins(locktest.Origin)) }, []string{one}},
		{"Lock is turned off, with no list yet", true, func(r *linkRig, _, _ device) { r.change(r.passkey, locktest.TurnOff) }, []string{one}},
		{"lem lock off, with no list yet", true, func(r *linkRig, _, _ device) {
			if err := gate.Forget(r.dir); err != nil {
				r.t.Fatal(err)
			}
		}, []string{one}},
	} {
		t.Run(c.name, func(t *testing.T) {
			parallel(t)
			r := newLinkRig(t, c.locked, harnessOpts{hooks: hooks{pingInterval: 200 * time.Millisecond}})
			d, other := r.device, newDevice(t).named("m_other")
			r.does(r.toAll(linkID))
			r.does(r.grant(otherLinkID, r.hour()))
			if c.locked {
				r.change(r.passkey, origins(locktest.Origin, otherOrigin))
				r.rosters++
				r.givesRoster(r.passkey.SignAt(otherOrigin, r.lock.Roster(r.passkey, r.rosters, inOrder([]device{d, other})...).Statement))
				r.barrier()
			} else {
				r.networkIs(d, other)
			}
			conns := map[string]*browser{listed: r.establish(d.asks(linkID)), neighbour: r.establish(other.asks(linkID)), one: r.establish(d.asks(otherLinkID))}
			c.event(r, d, other)
			for name, b := range conns {
				if !slices.Contains(c.stay, name) {
					r.ends(name, b)
				}
			}
			r.barrier()
			for _, name := range c.stay {
				if !r.isLive(conns[name]) {
					t.Errorf("%s ended", name)
				}
			}
			r.staysOut("asking again", d.asks(linkID))
		})
	}
}

func TestAfterANewEpochTheNewListAndTheRenewedProofLetAMachineInTogether(t *testing.T) {
	for _, listFirst := range []bool{true, false} {
		t.Run(fmt.Sprintf("list first %v", listFirst), func(t *testing.T) {
			parallel(t)
			r := newLinkRig(t, true, harnessOpts{})
			d := r.device
			r.does(r.toAll(linkID))
			r.networkIs(d)
			before := r.lock.Roster(r.passkey, 99, inOrder([]device{d})...)
			b := r.establish(d.asks(linkID))
			r.change(r.passkey, locktest.NewEpoch)
			r.passed()
			r.ends("the new epoch", b)

			r.rosters = 0
			renewed := func() { r.does(r.renew(linkID, r.hour().Add(time.Minute), true)) }
			if listFirst {
				r.networkIs(d)
				r.staysOut("with the list alone", d.asks(linkID))
				renewed()
			} else {
				renewed()
				r.admitsNot("with the proof alone", d.asks(linkID))
				r.givesRoster(before)
				r.barrier()
				r.admitsNot("with the proof and the list of the epoch before", d.asks(linkID))
				r.networkIs(d)
			}
			r.establish(d.asks(linkID))
		})
	}
}

// The machine hears of the change after the check and before what it was for.
func TestTheNetworkIsAsItIsAtEachUse(t *testing.T) {
	parallel(t)
	var meanwhile atomic.Value
	meanwhile.Store(func() {})
	r := newLinkRig(t, false, harnessOpts{hooks: hooks{beforeCertCheck: func() { meanwhile.Load().(func())() }}})
	d := r.device
	r.does(r.toAll(linkID))
	// Written down and told to nobody, as it is until the message that brought it has been dealt with.
	leaves := func() { r.engine.gate.TakeNetwork(nil) }

	r.networkIs(d)
	srds := r.srds.Load()
	o := d.asks(linkID)
	signs := o.peer
	o.peer = func(b *browser, offer string) *protocol.PeerSignature { leaves(); return signs(b, offer) }
	if e := r.expectConnError(r.newBrowser(o).cid); e.Reason != string(protocol.ReasonLease) || r.srds.Load() != srds {
		t.Errorf("between the permit and the answer: %+v, %d remote descriptions more", e, r.srds.Load()-srds)
	}

	r.networkIs(d)
	meanwhile.Store(leaves)
	b := r.newBrowser(d.asks(linkID))
	waitFor(t, func() bool { return slices.Contains(r.sent(b.cid), "offer") }, "the offer")
	r.ends("between the answer and the handshake's end", b)
	if r.established(b.cid) != 0 {
		t.Error("a connection was made of what left the network in its handshake")
	}
	meanwhile.Store(func() {})

	r.networkIs(d)
	b = r.establish(d.asks(linkID))
	if !r.isLive(b) {
		t.Fatal("the connection does not stand")
	}
	leaves()
	if r.isLive(b) {
		t.Error("a stream would be opened for a machine that left the network")
	}
}

// The service was opened before any of this, and nothing is done to its grant: the owner's list alone says who.
func TestAMachineThatJoinsLeavesAndComesBackIsLetInAsTheNewestListHasIt(t *testing.T) {
	parallel(t)
	r := newLinkRig(t, true, harnessOpts{})
	d, other := r.device, newDevice(t).named("m_other")
	r.does(r.toAll(linkID))
	r.networkIs(other)
	r.admitsNot("before it joined", d.asks(linkID))
	r.networkIs(d, other)
	joined := r.lock.Roster(r.passkey, r.rosters, inOrder([]device{d, other})...)
	b := r.establish(d.asks(linkID))
	r.networkIs(other)
	r.ends("leaving", b)

	r.givesRoster(joined)
	r.barrier()
	r.staysOut("with the list from before it left", d.asks(linkID))
	anew := d.keyed(newDevice(t)).at(2)
	r.staysOut("under a new key that no list has", anew.asks(linkID))
	r.networkIs(anew, other)
	r.staysOut("under the key it left with", d.asks(linkID))
	r.establish(anew.asks(linkID))
}

// Another process turned Lock off while the machine had no control session, and the control plane has said nothing.
func TestLockTakenOffWhileTheMachineWasAwayEndsWhatStoodOnTheOwnersList(t *testing.T) {
	parallel(t)
	r := newLinkRig(t, true, harnessOpts{})
	r.does(r.toAll(linkID))
	r.networkIs(r.device)
	b := r.establish(r.device.asks(linkID))
	s := r.session()
	if err := gate.Forget(r.dir); err != nil {
		t.Fatal(err)
	}
	s.close(wire.CloseReauth)
	r.nextSession()
	r.ends("in the next session", b)
}

// The engine judges what comes in, then what it asked for itself, and then says where its lock is. Another process
// turns Lock off in the middle of that, and no ping comes while the test waits.
func TestLockTakenOffWhileAChangeIsDealtWithEndsWhatStoodOnTheOwnersList(t *testing.T) {
	parallel(t)
	m := newTwoMachines(t, true, harnessOpts{})
	m.does(m.toAll(linkID))
	m.networkIs(m.device)
	m.does(m.set(aLinkID, "postgres", 0, m.hour()))
	m.reaches()
	b := m.establish(m.device.asks(linkID))
	forgets := func() {
		if err := gate.Forget(m.dir); err != nil {
			t.Error(err)
		}
	}
	m.res.beforeLink.Store(&forgets)
	m.engine.lockMoved()
	if m.res.beforeLink.Load() != nil {
		t.Fatal("Lock was not turned off in the middle")
	}
	m.linkRig.ends("Lock turned off by hand", b)
}

func TestTheControlPlanesListAdmitsNobodyWhereLockIsNotOff(t *testing.T) {
	for name, not := range map[string]func(r *linkRig){
		"on":         func(r *linkRig) { r.turnOn(); r.does(r.toAll(linkID)) },
		"unreadable": func(r *linkRig) { r.does(r.toAll(linkID)); r.writes(gate.File, "{") },
		"joining": func(r *linkRig) {
			r.does(r.toAll(linkID))
			l := locktest.New(r.cp.owner.Subject, r.passkey, r.browser, r.now(), time.Hour, r.other)
			if err := gate.Join(r.dir, l.ID, l.Head()); err != nil {
				r.t.Fatal(err)
			}
			r.restart()
		},
	} {
		t.Run(name, func(t *testing.T) {
			parallel(t)
			r := newLinkRig(t, false, harnessOpts{})
			r.networkIs(r.device)
			not(r)
			r.admitsNot("a machine it listed before", r.device.asks(linkID))
			r.session().send(networkOf([]device{r.device}))
			r.barrier()
			r.admitsNot("a machine it lists", r.device.asks(linkID))
		})
	}
}

func (r *linkRig) writes(name, s string) {
	r.t.Helper()
	if err := r.dir.WriteFile(name, []byte(s)); err != nil {
		r.t.Fatal(err)
	}
}

// The fake control plane passes on whatever asks, so the machine alone refuses here.
func TestAMachineThatWasOffRefusesOneRemovedMeanwhileAtItsFirstRequest(t *testing.T) {
	bothWays(t, func(t *testing.T, locked bool) {
		r := newLinkRig(t, locked, harnessOpts{})
		d, other := r.device, newDevice(t).named("m_other")
		r.does(r.toAll(linkID))
		r.networkIs(d, other)
		r.establish(d.asks(linkID))
		r.restart()
		r.networkIs(other)
		r.admitsNot("its first request", d.asks(linkID))
		r.establish(other.asks(linkID))
	})
}

func TestAConnectionOnTheControlPlanesListOutlivesItsAbsenceForALease(t *testing.T) {
	parallel(t)
	var away atomic.Bool
	back := make(chan struct{})
	r := newLinkRig(t, false, harnessOpts{hooks: hooks{beforeServe: func() {
		if away.Load() {
			<-back
		}
	}}})
	r.does(r.toAll(linkID))
	r.networkIs(r.device)
	b := r.establish(r.device.asks(linkID))

	r.clock.Advance(protocol.LeaseDuration - 10*time.Second)
	r.session().close(wire.CloseReauth)
	r.nextSession()
	r.session().send(&wire.LeaseExtend{Envelope: env(), CID: b.cid})
	r.barrier()
	r.clock.Advance(20 * time.Second)
	if !r.isLive(b) {
		t.Fatal("a control session that ended and came back in time ended it")
	}

	away.Store(true)
	r.session().close(wire.CloseReauth)
	r.nextSession()
	r.clock.Advance(protocol.LeaseDuration - 30*time.Second)
	if !r.isLive(b) {
		t.Fatal("it ended before its lease")
	}
	r.clock.Advance(30 * time.Second)
	r.ends("with no control plane for as long as a lease", b)
	close(back)
}

func TestTwoMachinesThatFillAServiceLeaveTheThirdItsPlace(t *testing.T) {
	parallel(t)
	r := newLinkRig(t, false, harnessOpts{})
	r.does(r.toAll(linkID))
	ds := []device{r.device, newDevice(t).named("m_2"), newDevice(t).named("m_3")}
	r.networkIs(ds...)
	for i, d := range ds {
		for n := range maxConnsOfGrant + 1 {
			o := d.unproven(linkID)
			o.noAnswer = true
			b := r.newBrowser(o)
			waitFor(t, func() bool { return len(r.sent(b.cid)) > 0 }, "an answer")
			want := "offer"
			if n == maxConnsOfGrant {
				want = "error:lease"
			}
			if got := r.sent(b.cid)[0]; got != want {
				t.Fatalf("machine %d, connection %d: %q, want %q", i+1, n+1, got, want)
			}
		}
	}
}

func (r *linkRig) setListed(id string, until time.Time) made {
	return r.make(protocol.ActLinkSet, fmt.Sprintf(`{"rev":%q,"link_id":%q,"host":{"machine":%q},"resource":%q,"name":"postgres","machine_name":"devbox","not_after":%d}`,
		r.res.AccessRev(), id, hostID, svcFar, until.UnixMilli()))
}

// openedToAll has the other machine's grant be to the whole network, and tells that machine who is in it.
func (m *twoMachines) openedToAll() {
	m.t.Helper()
	if err := m.far.res.store.Update(func(st *state.State) error {
		st.MachineGrants[0].Grantee = state.MachineGrantee{Kind: state.GranteeNetwork}
		return nil
	}); err != nil {
		m.t.Fatal(err)
	}
	m.farListed(m.asker, m.linkRig.host)
}

func (m *twoMachines) farListed(ds ...device) {
	m.far.session().send(networkOf(ds))
	m.far.barrier()
}

func TestAMachineReachesAServiceOpenToAllUnderTheKeyItsOwnListHas(t *testing.T) {
	bothWays(t, func(t *testing.T, locked bool) {
		m := newTwoMachines(t, locked, harnessOpts{})
		m.openedToAll()
		m.refuses("with no list", m.setListed(aLinkID, m.hour()), "invalid_argument")
		far := m.linkRig.host
		m.networkIs(m.asker, far)
		m.does(m.setListed(aLinkID, m.hour()))
		m.reaches()
		cid := m.farCID()

		m.farListed(far)
		m.far.expectClosed(cid)
		waitFor(t, func() bool { return m.state() == dial.Idle }, "the end at the one that asked")
	})
}

func TestAConnectionEndsWhereItWasAskedForWhenTheOtherMachineLeaves(t *testing.T) {
	for name, c := range map[string]struct {
		locked bool
		leaves func(m *twoMachines, far device)
	}{
		"the control plane's list drops it":                      {false, func(m *twoMachines, _ device) { m.networkIs(m.asker) }},
		"the control plane's list has it under another key":      {false, func(m *twoMachines, far device) { m.networkIs(m.asker, far.keyed(newDevice(m.t))) }},
		"the control plane's list has it at another key version": {false, func(m *twoMachines, far device) { m.networkIs(m.asker, far.at(2)) }},
		"the owner's list drops it":                              {true, func(m *twoMachines, _ device) { m.networkIs(m.asker) }},
		"the owner's list has it under another key":              {true, func(m *twoMachines, far device) { m.networkIs(m.asker, far.keyed(newDevice(m.t))) }},
		"a new epoch":        {true, func(m *twoMachines, _ device) { m.change(m.passkey, locktest.NewEpoch) }},
		"Lock is turned off": {true, func(m *twoMachines, _ device) { m.change(m.passkey, locktest.TurnOff) }},
	} {
		t.Run(name, func(t *testing.T) {
			parallel(t)
			m := newTwoMachines(t, c.locked, harnessOpts{})
			m.openedToAll()
			far := m.linkRig.host
			m.networkIs(m.asker, far)
			m.does(m.setListed(aLinkID, m.hour()))
			m.reaches()
			cid := m.farCID()
			c.leaves(m, far)
			m.far.expectClosed(cid)
			waitFor(t, func() bool { return m.state() != dial.Connected }, "the end at the one that asked")
		})
	}
}

func TestAMachineIsNotReachedUnderAnotherKeyThanTheLists(t *testing.T) {
	bothWays(t, func(t *testing.T, locked bool) {
		m := newTwoMachines(t, locked, harnessOpts{})
		m.openedToAll()
		m.networkIs(m.asker, m.linkRig.host.keyed(newDevice(t)))
		m.does(m.setListed(aLinkID, m.hour()))
		if err := m.fails(); !errors.Is(err, dial.ErrChanged) {
			t.Errorf("the other machine answers under a key that is not the list's: %v", err)
		}
		m.networkIs(m.asker)
		times := len(m.asked())
		if err := m.fails(); !errors.Is(err, dial.ErrEnded) || len(m.asked()) != times {
			t.Errorf("one that is not in the list: %v, asked for %d times", err, len(m.asked())-times)
		}
	})
}

// The owner gave its key with the access, so no list takes it away or puts another in its place.
func TestAMachineHeldToAKeyOfItsOwnIsNotJudgedByTheNetwork(t *testing.T) {
	bothWays(t, func(t *testing.T, locked bool) {
		m := newTwoMachines(t, locked, harnessOpts{})
		m.networkIs(m.asker, m.linkRig.host)
		m.does(m.set(aLinkID, "postgres", 0, m.hour()))
		m.reaches()
		m.networkIs(m.asker, m.linkRig.host.keyed(newDevice(t)))
		m.reaches()
		m.networkIs(m.asker)
		m.reaches()
		if n := len(m.asked()); n != 1 {
			t.Errorf("asked %d times", n)
		}
	})
}

// Each condition by itself, for a link that names a key and for one that names none.
func TestAnothersServiceIsAskedForWhileEveryConditionHolds(t *testing.T) {
	for _, listed := range []bool{false, true} {
		name := "by a key"
		if listed {
			name = "by the list"
		}
		t.Run(name, func(t *testing.T) {
			bothWays(t, func(t *testing.T, locked bool) {
				var waits atomic.Bool
				on := make(chan struct{})
				r := newLinkRig(t, locked, harnessOpts{hooks: hooks{beforeServe: func() {
					if waits.Load() {
						<-on
					}
				}}})
				good := func(what string, want bool) {
					t.Helper()
					rec, again, ok := r.engine.reaches(aLinkID)
					if ok != want {
						t.Errorf("%s: %v", what, ok)
					}
					if ok && (rec.KeyID != r.host.key || rec.Machine != hostID || rec.KeyVersion != 1 || rec.Resource != svcFar || again <= 0 || again > lockRecheck) {
						t.Errorf("%s: %+v, again in %v", what, rec, again)
					}
				}
				r.host = r.host.named(hostID)
				good("not held", false)
				r.networkIs(r.device, r.host)
				until := r.hour()
				if listed {
					r.does(r.setListed(aLinkID, until))
				} else {
					r.does(r.set(aLinkID, "postgres", 0, until))
				}
				good("held", true)
				r.networkIs(r.device)
				good("the list without it", !listed)
				r.networkIs(r.device, r.host)
				good("the list with it", true)

				waits.Store(true)
				r.restart()
				good("before the control plane gave the time", false)
				waits.Store(false)
				close(on)
				r.barrier()
				if listed {
					r.networkIs(r.device, r.host)
				}
				good("once it has", true)

				r.back(0, time.Hour+time.Minute)
				if listed && !locked {
					r.networkIs(r.device, r.host)
				}
				good("ended by the control plane's time", false)
				r.back(0, 0)
				if listed && !locked {
					r.networkIs(r.device, r.host)
				}
				if locked {
					r.ahead.Store(int64(time.Hour + time.Minute))
					good("ended by its own clock", false)
					r.ahead.Store(0)
					r.change(r.passkey, locktest.NewEpoch)
					good("a new epoch", false)
				} else {
					good("in time again", true)
					r.turnOn()
					good("Lock turned on", false)
				}
			})
		})
	}
}
