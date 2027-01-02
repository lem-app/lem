// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/gate"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func machinesOf(ids ...string) (out []lock.RosterMachine) {
	for _, id := range ids {
		out = append(out, lock.RosterMachine{ID: id, KeyVersion: 2, KeyAlg: protocol.KeyAlgEd25519, KeyID: protocol.KeyID{1}})
	}
	return out
}

func TestABrowserBringsARosterAndReadsIt(t *testing.T) {
	parallel(t)
	var logs syncBuffer
	r := newLinkRig(t, true, harnessOpts{logTo: &logs})
	take := locktest.Take(r.lock.Head())
	bring := func(s lock.Signed) wire.LockReport {
		take.Roster = locktest.Text(s)
		return r.ask(1, &take)
	}
	one := r.lock.Roster(r.passkey, 1, machinesOf("m_a", "m_b")...)
	if rep := bring(one); rep.Refused != "" || rep.RosterRefused != "" || rep.RosterSeq != nil || rep.RosterHead != "" || rep.Roster != "" {
		t.Fatalf("to a browser that asks for no roster: %+v", rep)
	}
	r.roster = &wire.RosterPlace{}
	rep := r.ask(1, nil)
	if rep.RosterSeq == nil || *rep.RosterSeq != 1 || rep.Roster != locktest.Text(one) {
		t.Fatalf("to one that holds none: %+v", rep)
	}
	r.roster = &wire.RosterPlace{Seq: 1, Head: rep.RosterHead}
	if rep := bring(r.lock.Roster(r.passkey, 1, machinesOf("m_a")...)); rep.Refused != "" || rep.RosterRefused != "fork" || rep.RosterHead != r.roster.Head || rep.Roster != "" {
		t.Errorf("another with its number: %+v", rep)
	}
	if rep := bring(r.lock.Roster(locktest.NewPasskey(), 2, machinesOf("m_a")...)); rep.Refused != "" || rep.RosterRefused != "refused" || *rep.RosterSeq != 1 {
		t.Errorf("by a stranger's passkey: %+v", rep)
	}
	said := logs.String()
	for _, want := range []string{"list of machines taken: true", "list of machines taken: false fork", "list of machines taken: false refused"} {
		if !strings.Contains(said, want) {
			t.Errorf("the log does not say %q", want)
		}
	}
	if strings.Contains(said, "changes taken: false") {
		t.Error("the log says of the Changes what happened to the roster")
	}
}

// A control plane from before it may still be there, and a lock file with a roster is one that no earlier release reads.
func TestNoRosterBelowItsVersion(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{cp: beforeMachinesCP})
	r.turnOn()
	if v := r.session().proto.Load(); v != beforeMachines {
		t.Fatalf("a session of version %d", v)
	}
	change := r.lock.Next(r.passkey, locktest.Add(locktest.NewPasskey()))
	next := *r.lock
	next.Adopt(change)
	take := locktest.Take(next.Head(), change)
	take.Roster = locktest.Text(r.lock.Roster(r.passkey, 1, lock.RosterMachine{ID: "m_a", KeyVersion: 1, KeyAlg: protocol.KeyAlgEd25519, KeyID: protocol.KeyID{1}}))
	if rep := r.ask(1, &take); rep.Refused != "refused" || rep.RosterRefused != "" || rep.Seq != 1 {
		t.Errorf("a take with a roster: %+v", rep)
	}
	if raw, err := os.ReadFile(filepath.Join(r.dir.Path(), gate.File)); err != nil || strings.Contains(string(raw), `"roster"`) {
		t.Errorf("the lock file: %s %v", raw, err)
	}
	take.Roster = ""
	if rep := r.ask(1, &take); rep.Refused != "" || rep.Seq != 2 {
		t.Errorf("the same Changes with none: %+v", rep)
	}

	// The one other way to be told of a roster is in the clear, where the codec holds the version.
	m := &wire.LockRequestMsg{Envelope: env(), Request: protocol.EncodeBase64URL(make([]byte, 69)), Permit: r.cp.opPermit(t, nil, "l", nil), Roster: &wire.RosterPlace{}}
	b, err := wire.EncodeV(wire.ChanControl, wire.VersionMachines, m)
	if err != nil {
		t.Fatal(err)
	}
	s := r.session()
	s.sendRaw(1, []byte(strings.Replace(string(b), `"v":17`, `"v":16`, 1)))
	select {
	case <-s.closed:
	case <-time.After(waitLong):
		t.Error("a lock.request that asks for a roster was taken below the version for it")
	}
}

func (r *lockRig) placeWith(t *testing.T, state string, roster *lock.Signed) wire.LockPlace {
	t.Helper()
	at := wire.LockPlace{State: state}
	if state != wire.LockNone {
		at = r.place(state)
	}
	at.Roster = &wire.RosterPlace{}
	if roster != nil {
		list, err := lock.DecodeRoster(roster.Statement)
		if err != nil {
			t.Fatal(err)
		}
		head, err := list.Head()
		if err != nil {
			t.Fatal(err)
		}
		at.Roster = &wire.RosterPlace{Seq: list.Seq, Head: protocol.EncodeBase64URL(head[:])}
	}
	return at
}

func (r *lockRig) givesRoster(s lock.Signed) {
	r.session().send(&wire.LockRoster{Envelope: env(), Roster: locktest.Text(s)})
}

func (r *lockRig) knows(what string, ids ...string) {
	r.t.Helper()
	if got, want := r.engine.gate.InNetwork(), machinesOf(ids...); !slices.Equal(got, want) {
		r.t.Fatalf("%s: in the network %+v, want %v", what, got, ids)
	}
}

func (r *lockRig) saidPlaces() (n int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, v := range r.log {
		if _, ok := v.(*wire.LockPlace); ok {
			n++
		}
	}
	return n
}

// The machine was off when another was removed from the network, and no browser is there to tell it.
func TestARemovalFromTheNetworkReachesAMachineWithNoBrowser(t *testing.T) {
	parallel(t)
	r := newLinkRig(t, true, harnessOpts{})
	one := r.lock.Roster(r.passkey, 1, machinesOf("m_a", "m_b")...)
	take := locktest.Take(r.lock.Head())
	take.Roster = locktest.Text(one)
	if rep := r.ask(1, &take); rep.RosterRefused != "" {
		t.Fatal(rep.RosterRefused)
	}
	r.says("with a roster", r.placeWith(t, wire.LockOn, &one))
	r.restart()
	if m, ok := r.firstSaid().(*wire.LockPlace); !ok || m.Roster == nil || m.Roster.Seq != 1 {
		t.Fatalf("first in a session: %+v", r.firstSaid())
	}
	r.knows("before it is told", "m_a", "m_b")
	two := r.lock.Roster(r.passkey, 2, machinesOf("m_a")...)
	r.givesRoster(two)
	r.session().send(&wire.AgentView{Envelope: env(), On: true})
	waitFor(t, r.engine.AgentView, "the message after the roster")
	r.knows("by the message after it", "m_a")
	r.says("after it", r.placeWith(t, wire.LockOn, &two))
}

// The control plane sends nothing, or what no owner signed: the machine holds what it held, and says so.
func TestALyingHostChangesNoRoster(t *testing.T) {
	parallel(t)
	var logs syncBuffer
	r := newLinkRig(t, true, harnessOpts{logTo: &logs})
	theirs := locktest.New(r.cp.owner.Subject, r.passkey, locktest.NewBrowser(), r.now(), time.Hour)
	stale := r.lock.Roster(r.passkey, 9, machinesOf("m_x")...)
	four := r.lock.Roster(r.passkey, 4, machinesOf("m_a")...)
	r.givesRoster(four)
	r.says("with a roster", r.placeWith(t, wire.LockOn, &four))
	refused := map[string]lock.Signed{
		"an older one":               r.lock.Roster(r.passkey, 3, machinesOf("m_x")...),
		"another with its number":    r.lock.Roster(r.passkey, 4, machinesOf("m_x")...),
		"one that a stranger signed": r.lock.Roster(locktest.NewPasskey(), 5, machinesOf("m_x")...),
		"another lock's":             theirs.Roster(r.passkey, 5, machinesOf("m_x")...),
	}
	for what, s := range refused {
		r.givesRoster(s)
		r.barrier()
		r.knows(what, "m_a")
	}
	r.roster = &wire.RosterPlace{}
	if rep := r.ask(1, nil); rep.RosterSeq == nil || *rep.RosterSeq != 4 || rep.Roster != locktest.Text(four) {
		t.Errorf("the owner is told %+v", rep)
	}
	if n := strings.Count(logs.String(), "list of machines taken: false"); n != len(refused) {
		t.Errorf("%d refusals in the log, want %d", n, len(refused))
	}

	// The passkey that signed for the old epoch is still in the set: it is the epoch that is gone.
	r.change(r.passkey, locktest.Remove(1))
	r.knows("in a new epoch")
	r.givesRoster(stale)
	r.barrier()
	r.knows("one of the old epoch, with a higher number")
	r.says("in a new epoch", r.placeWith(t, wire.LockOn, nil))
}

func TestARosterWaitsForTheChangeThatBeganItsEpoch(t *testing.T) {
	parallel(t)
	r := newLinkRig(t, true, harnessOpts{})
	before := r.placeWith(t, wire.LockOn, nil)
	c := r.lock.Change(r.passkey, locktest.NewEpoch)
	one := r.lock.Roster(r.passkey, 1, machinesOf("m_a")...)
	r.givesRoster(one)
	r.barrier()
	r.knows("before the Change")
	r.says("before the Change", before)
	take := locktest.Take(r.lock.Head(), c)
	if rep := r.ask(1, &take); rep.Refused != "" {
		t.Fatal(rep.Refused)
	}
	// On this the control plane sends it again.
	r.says("after the Change", r.placeWith(t, wire.LockOn, nil))
	r.givesRoster(one)
	r.says("sent again", r.placeWith(t, wire.LockOn, &one))
	r.knows("sent again", "m_a")
}

func TestAMachineHandsItsRosterOverAfterItsChanges(t *testing.T) {
	parallel(t)
	r := newLinkRig(t, true, harnessOpts{})
	first := r.place(wire.LockOn)
	r.change(r.passkey, locktest.NewEpoch)
	one := r.lock.Roster(r.passkey, 1, machinesOf("m_a")...)
	r.givesRoster(one)
	handed := func(ask wire.LockAsk) (got []string) {
		t.Helper()
		r.mu.Lock()
		from := len(r.log)
		r.mu.Unlock()
		ask.Envelope, ask.LockID = env(), first.LockID
		r.session().send(&ask)
		r.barrier()
		r.mu.Lock()
		defer r.mu.Unlock()
		for _, v := range r.log[from:] {
			switch m := v.(type) {
			case *wire.LockChanges:
				got = append(got, "changes")
			case *wire.LockRoster:
				got = append(got, m.Roster)
			}
		}
		return got
	}
	behind := wire.LockAsk{Seq: first.Seq, Head: first.Head}
	if got := handed(behind); !slices.Equal(got, []string{"changes"}) {
		t.Errorf("to a control plane that knows of no roster: %v", got)
	}
	behind.Roster = &wire.RosterPlace{}
	if got := handed(behind); !slices.Equal(got, []string{"changes", locktest.Text(one)}) {
		t.Errorf("to one that has neither: %v", got)
	}
	now := r.place(wire.LockOn)
	if got := handed(wire.LockAsk{Seq: now.Seq, Head: now.Head, Roster: &wire.RosterPlace{}}); !slices.Equal(got, []string{locktest.Text(one)}) {
		t.Errorf("to one that has the Changes: %v", got)
	}
}

func (r *lockRig) hostLists(seq uint64, ids ...string) {
	m := &wire.NetworkRoster{Envelope: env(), Seq: seq, Machines: []wire.PinnedMachine{}}
	for _, x := range machinesOf(ids...) {
		m.Machines = append(m.Machines, wire.PinnedMachine{Machine: x.ID, KeyVersion: x.KeyVersion, Alg: x.KeyAlg, KeyID: protocol.EncodeBase64URL(x.KeyID[:])})
	}
	r.session().send(m)
	r.barrier()
}

func TestTheHostsListStandsUntilAnotherOrALock(t *testing.T) {
	parallel(t)
	r := newLinkRig(t, false, harnessOpts{hooks: hooks{pingInterval: 200 * time.Millisecond}})
	r.says("with no lock", r.placeWith(t, wire.LockNone, nil))
	r.knows("before it is told")
	r.hostLists(1, "m_a", "m_b")
	r.knows("told", "m_a", "m_b")
	r.session().ws.Close()
	r.nextSession()
	r.barrier()
	r.knows("in the next session, told nothing", "m_a", "m_b")
	r.hostLists(1, "m_a")
	r.knows("told again", "m_a")

	r.turnOn()
	r.knows("the moment Lock is on")
	r.says("turned on", r.placeWith(t, wire.LockOn, nil))
	n := r.saidPlaces()
	r.hostLists(2, "m_a", "m_liar")
	r.knows("a list with Lock on")
	// The control plane took it to be off, and is told again.
	waitFor(t, func() bool { return r.saidPlaces() > n }, "the machine's place, said again")
	if err := gate.Forget(r.dir); err != nil {
		t.Fatal(err)
	}
	r.says("after lem lock off", r.placeWith(t, wire.LockNone, nil))
	r.knows("after lem lock off")
	r.hostLists(3, "m_b")
	r.knows("told once Lock is off", "m_b")
}
