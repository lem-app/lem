// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package gate

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func text(b [32]byte) string { return protocol.EncodeBase64URL(b[:]) }

func fromCopy(id [32]byte, t wire.LockTake) *wire.LockChanges {
	return &wire.LockChanges{LockID: text(id), Head: t.Head, First: t.First, Genesis: t.Genesis, Changes: t.Changes}
}

func (r *rig) onDisk() string {
	r.t.Helper()
	b, err := r.dir.ReadFile(File, maxFile)
	if err != nil && !errors.Is(err, devstate.ErrNotExist) {
		r.t.Fatal(err)
	}
	return string(b)
}

// takesNone gives the machine what a lying control plane has: nothing on the disk or in memory changes.
func (r *rig) takesNone(what, refused string, m *wire.LockChanges) {
	r.t.Helper()
	before, at := r.onDisk(), r.g.Place()
	if got := r.g.TakeCopy(m); got != refused {
		r.t.Errorf("%s: refused %q, want %q", what, got, refused)
	}
	if r.onDisk() != before || !reflect.DeepEqual(r.g.Place(), at) {
		r.t.Errorf("%s: it changed the lock: %+v, was %+v", what, r.g.Place(), at)
	}
}

func (r *rig) at(what string, want wire.LockPlace) {
	r.t.Helper()
	if got := r.g.Place(); !reflect.DeepEqual(got, want) {
		r.t.Errorf("%s: says %+v, want %+v", what, got, want)
	}
}

func placeIn(state string, l *locktest.Lock) wire.LockPlace {
	return wire.LockPlace{State: state, LockID: text(l.ID), Head: text(l.Head()), Seq: 1 + len(l.Changes), Roster: &wire.RosterPlace{}}
}

func TestAMachineWithLockOffTakesNothingFromTheCopy(t *testing.T) {
	for what, off := range map[string]func(*rig){
		"Lock never on": func(r *rig) { r.lock = r.newLock() },
		"turned off by a Change": func(r *rig) {
			r.turnOn()
			r.take(r.lock, "", r.lock.Change(r.passkey, locktest.TurnOff))
		},
		"lem lock off": func(r *rig) {
			r.turnOn()
			if err := Forget(r.dir); err != nil {
				r.t.Fatal(err)
			}
		},
		"lem lock off while it waits for its turn": func(r *rig) {
			r.turnOn()
			r.g.beforeTurn = func() {
				r.g.beforeTurn = nil
				if err := Forget(r.dir); err != nil {
					r.t.Fatal(err)
				}
			}
			if got := r.g.TakeCopy(fromCopy(r.lock.ID, r.lock.JoinTake(r.lock.Head()))); got != refusedBad {
				r.t.Errorf("refused %q", got)
			}
		},
	} {
		r := newRig(t)
		off(r)
		others := locktest.New(account, locktest.NewPasskey(), locktest.NewBrowser(), r.now, time.Hour)
		for whose, l := range map[string]*locktest.Lock{"its own lock": r.lock, "another lock": others} {
			r.takesNone(what+", "+whose, refusedBad, fromCopy(l.ID, l.JoinTake(l.Head(), l.Changes...)))
			if r.g.offer != nil {
				t.Errorf("%s, %s: a chain is on offer", what, whose)
			}
		}
		if !r.g.Off() {
			t.Errorf("%s: Lock came on", what)
		}
	}
}

func TestTheCopyOfAnotherLockIsNotTaken(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	stranger := locktest.NewPasskey()
	others := locktest.New(account, stranger, locktest.NewBrowser(), r.now, time.Hour)
	theirs := others.Change(stranger, locktest.NewEpoch)
	mine := r.lock.Next(r.passkey, locktest.NewEpoch)
	next := *r.lock
	next.Adopt(mine)
	r.takesNone("this lock's Change under another's ID", refusedBad, fromCopy(others.ID, locktest.Take(next.Head(), mine)))
	r.takesNone("another's Change under this lock's ID", refusedGap, fromCopy(r.lock.ID, locktest.Take(others.Head(), theirs)))
	if got := r.g.TakeCopy(fromCopy(r.lock.ID, locktest.Take(next.Head(), mine))); got != "" {
		t.Errorf("this lock's Change under its ID: %q", got)
	}
}

// What a control plane can make of a true chain without a passkey of it.
func TestTheCopyMovesNoLockBackOrAside(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	start := *r.lock
	rival := start
	fork := rival.Change(r.other, locktest.NewEpoch)
	one := r.lock.Change(r.passkey, locktest.Add(locktest.NewPasskey()))
	at1 := *r.lock
	two := r.lock.Change(r.passkey, locktest.Remove(1))
	three := r.lock.Next(r.passkey, locktest.NewEpoch)
	at3 := *r.lock
	at3.Adopt(three)
	four := at3.Next(r.passkey, locktest.NewEpoch)
	at4 := at3
	at4.Adopt(four)
	r.take(r.lock, "", one, two)

	id := r.lock.ID
	r.takesNone("its First again", "", fromCopy(id, start.JoinTake(start.Head())))
	r.takesNone("an old prefix", "", fromCopy(id, locktest.Take(at1.Head(), one)))
	r.takesNone("an old prefix from the First on", "", fromCopy(id, start.JoinTake(at1.Head(), one)))
	r.takesNone("what it has", "", fromCopy(id, locktest.Take(r.lock.Head(), one, two)))
	r.takesNone("a fork", refusedFork, fromCopy(id, locktest.Take(rival.Head(), fork)))
	r.takesNone("a fork from the First on", refusedFork, fromCopy(id, start.JoinTake(rival.Head(), fork)))
	r.takesNone("one left out", refusedGap, fromCopy(id, locktest.Take(at4.Head(), four)))
	r.takesNone("two in the wrong order", refusedGap, fromCopy(id, locktest.Take(at3.Head(), four, three)))
	r.takesNone("one twice", refusedBad, fromCopy(id, locktest.Take(at3.Head(), three, three)))
	r.takesNone("another head than it makes", refusedBad, fromCopy(id, locktest.Take(at1.Head(), three)))
	stranger := locktest.NewPasskey()
	r.takesNone("one that no passkey of the lock signed", refusedBad, fromCopy(id, locktest.Take(at3.Head(),
		lock.Signed{Statement: three.Statement, Assertion: stranger.Sign(three.Statement).Assertion})))
	r.takesNone("one good Change, and one that is not", refusedBad, fromCopy(id, locktest.Take(at4.Head(), three, two)))
	if got := r.g.TakeCopy(fromCopy(id, locktest.Take(at4.Head(), three, four))); got != "" {
		t.Errorf("the two it lacks: %q", got)
	}
	r.at("with all of them", placeIn(wire.LockOn, &at4))
}

// The control plane has every true Change, and picks what it hands over: the machine waits for the head
// that came with it.
func TestAMachineJoinsFromTheCopyAtItsHeadAlone(t *testing.T) {
	r := newRig(t)
	l := r.newLock()
	rival := *l
	fork := rival.Change(r.passkey, locktest.Add(locktest.NewPasskey()))
	stolen := locktest.NewBrowser()
	l.Grant(r.other, stolen, r.now, time.Hour)
	l.Change(r.passkey, locktest.Add(locktest.NewPasskey()))
	at1 := *l
	l.Change(r.passkey, locktest.Remove(1))
	r.join(l)
	waiting := wire.LockPlace{State: wire.LockJoining, LockID: text(l.ID), Head: text(l.Head()), Roster: &wire.RosterPlace{}}
	r.at("at first", waiting)
	r.waits("with nothing from the control plane")

	theirs := locktest.New(account, locktest.NewPasskey(), locktest.NewBrowser(), r.now, time.Hour)
	for what, m := range map[string]*wire.LockChanges{
		"another lock":                        fromCopy(theirs.ID, theirs.JoinTake(theirs.Head())),
		"another lock under the ID it awaits": fromCopy(l.ID, theirs.JoinTake(theirs.Head())),
	} {
		r.takesNone(what, refusedBad, m)
		r.waits("after " + what)
	}
	r.takesNone("a fork", refusedGap, fromCopy(l.ID, rival.JoinTake(rival.Head(), fork)))
	r.waits("after a fork")
	r.takesNone("a chain from before a removal", refusedGap, fromCopy(l.ID, l.JoinTake(at1.Head(), l.Changes[0])))
	r.waits("on a chain from before a removal")
	if _, err := r.enter(stolen); err == nil {
		t.Error("a removed passkey's browser came in")
	}
	if got := r.g.TakeCopy(fromCopy(l.ID, locktest.Take(l.Head(), l.Changes[1]))); got != "" {
		t.Fatalf("the rest: %q", got)
	}
	r.at("joined", placeIn(wire.LockOn, l))
	l.Grant(r.passkey, r.browser, r.now, time.Hour)
	r.mustEnter(r.browser)
}

func TestPlace(t *testing.T) {
	r := newRig(t)
	none, unknown := wire.LockPlace{State: wire.LockNone, Roster: &wire.RosterPlace{}}, wire.LockPlace{State: wire.LockUnknown}
	r.at("with no lock", none)
	r.turnOn()
	r.at("turned on", placeIn(wire.LockOn, r.lock))
	r.take(r.lock, "", r.lock.Change(r.passkey, locktest.NewEpoch))
	r.at("after a Change", placeIn(wire.LockOn, r.lock))

	marker := filepath.Join(r.dir.Path(), markerFile)
	if err := os.Remove(marker); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(marker+".tmp", 0o700); err != nil {
		t.Fatal(err)
	}
	r.open()
	r.at("a lock it cannot write", unknown)
	if err := os.Remove(marker + ".tmp"); err != nil {
		t.Fatal(err)
	}
	r.at("once it can", placeIn(wire.LockOn, r.lock))

	r.take(r.lock, "", r.lock.Change(r.passkey, locktest.TurnOff))
	r.at("turned off", placeIn(wire.LockOff, r.lock))

	good := r.onDisk()
	for what, spoil := range map[string]func() error{
		"damaged": func() error { return r.dir.WriteFile(File, []byte("{")) },
		"gone":    func() error { return os.Remove(filepath.Join(r.dir.Path(), File)) },
	} {
		if err := spoil(); err != nil {
			t.Fatal(err)
		}
		r.at("a lock file that is "+what, unknown)
		if m := r.g.CopyAfter(&wire.LockAsk{LockID: text(r.lock.ID)}); m != nil {
			t.Errorf("a lock file that is %s: handed over %+v", what, m)
		}
		r.takesNone("a lock file that is "+what, string(Unreadable), fromCopy(r.lock.ID, r.lock.JoinTake(r.lock.Head(), r.lock.Changes...)))
		if err := r.dir.WriteFile(File, []byte(good)); err != nil {
			t.Fatal(err)
		}
	}
	if err := Forget(r.dir); err != nil {
		t.Fatal(err)
	}
	r.at("after lem lock off", none)
}

// One machine's chain, part by part as the copy asks for it, is another's.
func TestTheChainGoesOverInPartsThatFit(t *testing.T) {
	for what, c := range map[string]struct {
		passkey *locktest.Passkey
		others  int
		changes int
	}{
		"many Changes":  {locktest.NewPasskey(), 0, 130},
		"large Changes": {locktest.NewLongPasskey(), lock.MaxPasskeys - 1, 20},
	} {
		r, to := newRig(t), newRig(t)
		var others []*locktest.Passkey
		for range c.others {
			others = append(others, locktest.NewLongPasskey())
		}
		l := locktest.New(account, c.passkey, r.browser, r.now, time.Hour, others...)
		if err := r.start(l); err != nil {
			t.Fatal(err)
		}
		for range c.changes {
			l.Change(c.passkey, func(*lock.Trust) {})
		}
		r.take(l, "", l.Changes...)
		to.join(l)

		parts, ask := 0, &wire.LockAsk{LockID: text(l.ID)}
		for m := r.g.CopyAfter(ask); m != nil; m = r.g.CopyAfter(ask) {
			sent := *m
			sent.Envelope = wire.Envelope{ID: "01JDX5Q0Z8K3M4N5P6R7S8T9AA"}
			if _, err := wire.EncodeV(wire.ChanControl, wire.VersionLockCopy, &sent); err != nil {
				t.Fatalf("%s: part %d: %v", what, parts, err)
			}
			if got := to.g.TakeCopy(m); got != "" && got != refusedGap {
				t.Fatalf("%s: part %d: %q", what, parts, got)
			}
			if ask.Seq == 0 {
				ask.Seq = 1
			}
			ask.Seq, ask.Head = ask.Seq+len(m.Changes), m.Head
			parts++
		}
		if parts < 2 {
			t.Errorf("%s: all in %d part", what, parts)
		}
		to.at(what, placeIn(wire.LockOn, l))
	}
}

func TestOnlyWhatFollowsOnItsOwnChainIsHandedOver(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	first := *r.lock
	rival := first
	rival.Change(r.other, locktest.NewEpoch)
	one := r.lock.Change(r.passkey, locktest.NewEpoch)
	r.take(r.lock, "", one)
	ask := func(id [32]byte, seq int, head [32]byte) *wire.LockChanges {
		return r.g.CopyAfter(&wire.LockAsk{LockID: text(id), Seq: seq, Head: text(head)})
	}
	m := ask(r.lock.ID, 1, first.Head())
	if m == nil || m.LockID != text(r.lock.ID) || m.Head != text(r.lock.Head()) || m.First != "" || !slices.Equal(m.Changes, []string{locktest.Text(one)}) {
		t.Fatalf("what follows its First: %+v", m)
	}
	for what, m := range map[string]*wire.LockChanges{
		"another lock":            ask([32]byte{1}, 1, first.Head()),
		"a head it does not have": ask(r.lock.ID, 2, rival.Head()),
		"a head of another state": ask(r.lock.ID, 1, r.lock.Head()),
		"further than it is":      ask(r.lock.ID, 3, r.lock.Head()),
		"as far as it is":         ask(r.lock.ID, 2, r.lock.Head()),
	} {
		if m != nil {
			t.Errorf("a copy at %s: handed over %+v", what, m)
		}
	}
	joins := newRig(t)
	joins.join(r.lock)
	if got := joins.g.TakeCopy(fromCopy(first.ID, first.JoinTake(first.Head()))); got != refusedGap {
		t.Fatal(got)
	}
	if m := joins.g.CopyAfter(&wire.LockAsk{LockID: text(first.ID)}); m != nil {
		t.Errorf("a machine that waits for its lock handed over %+v", m)
	}
}
