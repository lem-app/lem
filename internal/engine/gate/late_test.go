// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package gate

import (
	"crypto/ed25519"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
)

// A machine that was off while its owner turned Lock on, took a passkey away and unlocked a second
// browser. Whoever stole the removed passkey's device still holds a pass made before.
type lateRig struct {
	*rig
	l *locktest.Lock
	// The lock as it was while the stolen passkey was good.
	before locktest.Lock
	stolen *locktest.Browser
	second *locktest.Browser
}

func newLateRig(t *testing.T) *lateRig {
	t.Helper()
	r := &lateRig{rig: newRig(t), stolen: locktest.NewBrowser(), second: locktest.NewBrowser()}
	// Later than the pass that was signed when Lock was turned on lasts.
	now := r.now
	r.now = now.Add(-31 * 24 * time.Hour)
	r.l = r.newLock()
	r.now = now
	r.l.Grant(r.other, r.stolen, r.now, 30*24*time.Hour)
	r.l.Change(r.passkey, locktest.Add(locktest.NewPasskey()))
	r.before = *r.l
	r.l.Change(r.passkey, locktest.Remove(1))
	r.l.Grant(r.passkey, r.second, r.now, time.Hour)
	return r
}

func (r *lateRig) offer() {
	r.t.Helper()
	if got := r.g.Take(r.l.JoinTake(r.l.Head(), r.l.Changes...)); got != "" {
		r.t.Fatalf("the chain handed over: %q", got)
	}
}

// startAt asks for l at the head it has, with b's pass.
func (r *lateRig) startAt(l *locktest.Lock, b *locktest.Browser) error {
	o := r.opened("late")
	r.lock = l
	return r.g.Start(l.StartArgs(), o, r.operation(b, o))
}

func (r *lateRig) stillOff(what string) {
	r.t.Helper()
	if !r.g.Off() {
		r.t.Fatalf("%s: Lock is on", what)
	}
	if rep := r.report(0); rep.State != "off" || rep.LockID != "" {
		r.t.Errorf("%s: reported %+v", what, rep)
	}
}

func (r *lateRig) onAtTheHead(what string) {
	r.t.Helper()
	if r.g.Off() || r.g.Problem() != nil {
		r.t.Fatalf("%s: not on: %v", what, r.g.Problem())
	}
	head := r.l.Head()
	if rep := r.report(0); rep.State != "on" || rep.Seq != 3 || rep.Head != protocol.EncodeBase64URL(head[:]) || len(rep.Changes) != 2 {
		r.t.Errorf("%s: reported %+v", what, rep)
	}
	r.lock = r.l
	r.mustEnter(r.second)
	_, err := r.enter(r.stolen)
	r.want(err, PassRequired, what+": the removed passkey's browser")
}

// Any browser of the lock starts it on a machine that missed it, long after it was turned on, and
// the machine is at the present head from its first moment.
func TestALateStartIsAtTheHead(t *testing.T) {
	r := newLateRig(t)
	secrets := len(r.secrets)
	r.offer()
	r.stillOff("a chain handed over")
	if _, err := r.g.Connection(conn(), "", ""); err != nil {
		t.Errorf("a chain handed over keeps the owner out: %v", err)
	}
	if err := r.guest(); err != nil {
		t.Errorf("a chain handed over keeps a guest out: %v", err)
	}
	if _, err := os.Stat(filepath.Join(r.dir.Path(), File)); !os.IsNotExist(err) {
		t.Error("a chain nobody started is on disk")
	}
	if err := r.startAt(r.l, r.second); err != nil {
		t.Fatalf("a second browser's start: %v", err)
	}
	r.onAtTheHead("at once")
	if len(r.secrets) != secrets+1 {
		t.Errorf("%d new secrets, want 1", len(r.secrets)-secrets)
	}
	r.open()
	r.onAtTheHead("after a restart")
}

// The control plane brings less than the browser signed for, or something else.
func TestALateStartWithTheChangesWithheld(t *testing.T) {
	for what, bring := range map[string]func(*lateRig){
		"nothing": func(*lateRig) {},
		"the chain up to before the removal": func(r *lateRig) {
			r.g.Take(r.before.JoinTake(r.before.Head(), r.before.Changes...))
		},
		"a branch": func(r *lateRig) {
			b := r.before
			b.Changes = b.Changes[:len(b.Changes):len(b.Changes)]
			b.Change(r.other, locktest.NewEpoch)
			r.g.Take(b.JoinTake(b.Head(), b.Changes...))
		},
		"another lock, over the right one": func(r *lateRig) {
			r.offer()
			theirs := locktest.New(account, locktest.NewPasskey(), locktest.NewBrowser(), r.now, time.Hour)
			r.g.Take(theirs.JoinTake(theirs.Head()))
		},
		"the chain, before the machine restarted": func(r *lateRig) { r.offer(); r.open() },
	} {
		t.Run(what, func(t *testing.T) {
			r := newLateRig(t)
			bring(r)
			r.want(r.startAt(r.l, r.second), MachineBehind, "the start")
			r.stillOff("after it")
			r.offer()
			if err := r.startAt(r.l, r.second); err != nil {
				t.Fatalf("handed over again: %v", err)
			}
			r.onAtTheHead("handed over again")
		})
	}
}

// The browser that turned Lock on still has the pass it made then, and has added a passkey since.
func TestALateStartWithTheFirstAsThePass(t *testing.T) {
	r := newRig(t)
	l := r.newLock()
	l.Change(r.passkey, locktest.Add(locktest.NewPasskey()))
	r.want(r.start(l), MachineBehind, "a start with the First alone, for a later head")
	if got := r.g.Take(l.JoinTake(l.Head(), l.Changes...)); got != "" {
		t.Fatal(got)
	}
	if err := r.start(l); err != nil {
		t.Fatal(err)
	}
	if rep := r.report(0); rep.Seq != 2 {
		t.Errorf("reported %+v", rep)
	}
}

func TestAChainIsNotOnOfferForEver(t *testing.T) {
	r := newLateRig(t)
	r.offer()
	r.now = r.now.Add(offerLife + time.Second)
	r.want(r.startAt(r.l, r.second), MachineBehind, "a start long after the hand-over")
	r.stillOff("after it")
}

// A part that brings no Changes goes with the offer only if it names its head.
func TestAPartForAnotherHeadIsNotTheOffers(t *testing.T) {
	r := newLateRig(t)
	r.offer()
	if got := r.g.Take(locktest.Take(r.before.Head())); got != refusedGap {
		t.Errorf("a part for another head: %q", got)
	}
	if got := r.g.Take(locktest.Take(r.l.Head())); got != "" {
		t.Errorf("a part for the offer's: %q", got)
	}
}

// Else a machine whose lock was turned off again would judge what comes next by the old offer.
func TestAnOfferIsGoneOnceStarted(t *testing.T) {
	r := newLateRig(t)
	r.offer()
	if err := r.startAt(r.l, r.second); err != nil {
		t.Fatal(err)
	}
	branch := *r.l
	branch.Changes = branch.Changes[:len(branch.Changes):len(branch.Changes)]
	r.take(r.l, "", r.l.Change(r.passkey, locktest.TurnOff))
	if !r.g.Off() {
		t.Fatal("Lock is on")
	}
	r.take(&branch, refusedFork, branch.Change(r.passkey, locktest.NewEpoch))
}

func TestALateStartNeedsAPassGoodAtTheHead(t *testing.T) {
	r := newLateRig(t)
	r.offer()
	r.want(r.startAt(r.l, r.stolen), PassRequired, "the removed passkey's pass")
	thief := locktest.NewBrowser()
	thief.Pass = r.second.Pass
	r.want(r.startAt(r.l, thief), PassRequired, "a pass without its key")
	r.want(r.startAt(r.l, r.browser), PassRequired, "the pass of the epoch before")
	over := locktest.NewBrowser()
	r.l.Grant(r.passkey, over, r.now.Add(-2*time.Hour), time.Hour)
	r.want(r.startAt(r.l, over), PassEnded, "a pass that is over")
	r.lock = r.l
	o := r.opened("late")
	r.want(r.g.Start(r.l.StartArgs(), o, r.operation(r.second, r.opened("another"))), PassRequired, "a proof for another request")
	args, before := r.l.StartArgs(), r.before.Head()
	args.Head = protocol.EncodeBase64URL(before[:])
	if err := r.g.Start(args, o, r.operation(r.second, o)); err == nil {
		t.Error("started at another head than the browser signed for")
	}
	r.stillOff("after all of them")

	// A start the control plane kept back.
	shown := r.operation(r.second, o)
	r.now = r.now.Add(time.Minute + 31*time.Second)
	r.want(r.g.Start(r.l.StartArgs(), o, shown), Clock, "a start past its end")
	r.stillOff("after a start past its end")
}

func TestALateStartOfAChainThatEndsOff(t *testing.T) {
	r := newLateRig(t)
	r.l.Change(r.passkey, locktest.TurnOff)
	r.offer()
	if err := r.startAt(r.l, r.second); !errors.Is(err, ErrNotGood) {
		t.Errorf("a lock that was turned off: %v", err)
	}
	r.stillOff("a lock that was turned off")
}

func TestAnotherAccountsChainIsNotKept(t *testing.T) {
	r := newRig(t)
	l := locktest.New("u_other", r.passkey, r.browser, r.now, time.Hour)
	if got := r.g.Take(l.JoinTake(l.Head())); got != refusedBad {
		t.Errorf("another account's lock: %q", got)
	}
}

// A chain longer than one message.
func TestALateStartInParts(t *testing.T) {
	r := newLateRig(t)
	part := func(want string, n int, first bool) {
		t.Helper()
		at := *r.l
		at.State = stateAt(t, r.l, n)
		take := locktest.Take(at.Head(), r.l.Changes[n-1:n]...)
		if first {
			take = r.l.JoinTake(at.Head(), r.l.Changes[:n]...)
		}
		if got := r.g.Take(take); got != want {
			t.Errorf("up to Change %d: %q, want %q", n, got, want)
		}
	}
	part("", 1, true)
	r.want(r.startAt(r.l, r.second), MachineBehind, "a start before the last part")
	r.stillOff("a part")
	part("", 2, false)
	part("", 2, false) // brought twice
	if err := r.startAt(r.l, r.second); err != nil {
		t.Fatal(err)
	}
	r.onAtTheHead("in two parts")
}

// A machine keeps the chain of a lock that was turned off, for the owner's other machines. A new lock
// handed over beside it is another chain: each Change goes on from the one it was made for.
func TestALateStartBesideALockTurnedOff(t *testing.T) {
	r := newLateRig(t)
	old := r.newLock()
	if err := r.start(old); err != nil {
		t.Fatal(err)
	}
	r.take(old, "", old.Change(r.passkey, locktest.Add(locktest.NewPasskey())))
	r.take(old, "", old.Change(r.passkey, locktest.TurnOff))
	oldHead := old.Head()

	part := *r.l
	part.State = stateAt(t, r.l, 1)
	if got := r.g.Take(r.l.JoinTake(part.Head(), r.l.Changes[0])); got != "" {
		t.Fatalf("the new lock's first part: %q", got)
	}
	r.take(old, "", old.Changes...)
	if rep := r.report(0); rep.State != "off" || rep.Head != protocol.EncodeBase64URL(oldHead[:]) {
		t.Errorf("an offer took the place of the chain it keeps: %+v", rep)
	}
	r.take(r.l, "", r.l.Changes[1])
	if err := r.startAt(r.l, r.second); err != nil {
		t.Fatal(err)
	}
	r.onAtTheHead("after another lock")
}

// The person at the machine took the lock off. It does not come back over the network, from any
// browser, and another one starts there.
func TestALateStartAfterUnlock(t *testing.T) {
	r := newLateRig(t)
	r.offer()
	if err := r.startAt(r.l, r.second); err != nil {
		t.Fatal(err)
	}
	if err := Forget(r.dir); err != nil {
		t.Fatal(err)
	}
	for _, again := range []string{"at once", "after a restart"} {
		if got := r.g.Take(r.l.JoinTake(r.l.Head(), r.l.Changes...)); got != "ended" {
			t.Errorf("%s: the old lock handed over: %q", again, got)
		}
		if err := r.startAt(r.l, r.second); !errors.Is(err, ErrEnded) {
			t.Errorf("%s: the old lock started: %v", again, err)
		}
		r.stillOff(again)
		r.open()
	}
	r.browser = locktest.NewBrowser()
	r.turnOn()
	r.mustEnter(r.browser)
}

// The chain was on offer when the person at the machine took the same lock off.
func TestUnlockBeatsAChainOnOffer(t *testing.T) {
	r := newLateRig(t)
	r.offer()
	if err := errors.Join(Join(r.dir, r.l.ID, r.l.Head()), Forget(r.dir)); err != nil {
		t.Fatal(err)
	}
	if err := r.startAt(r.l, r.second); !errors.Is(err, ErrEnded) {
		t.Errorf("the old lock started: %v", err)
	}
	r.stillOff("after lem lock off")
}

// Only a machine with Lock off keeps a chain on offer: once it has one of its own, is waiting for one
// or cannot read it, what is handed over is judged against that and nothing else.
func TestNoOfferBesideALock(t *testing.T) {
	for what, c := range map[string]struct {
		put  func(*lateRig)
		want string
	}{
		"on":      {func(r *lateRig) { r.turnOn() }, refusedGap},
		"joining": {func(r *lateRig) { r.join(r.newLock()) }, refusedBad},
		"unreadable": {func(r *lateRig) {
			if err := r.dir.WriteFile(File, []byte("{")); err != nil {
				r.t.Fatal(err)
			}
		}, string(Unreadable)},
	} {
		t.Run(what, func(t *testing.T) {
			r := newLateRig(t)
			c.put(r)
			if got := r.g.Take(r.l.JoinTake(r.l.Head(), r.l.Changes...)); got != c.want {
				t.Errorf("a chain handed over: %q, want %q", got, c.want)
			}
			if err := Forget(r.dir); err != nil || !r.g.Off() {
				t.Fatalf("lem lock off: %v", err)
			}
			r.want(r.startAt(r.l, r.second), MachineBehind, "a start once Lock is off")
			r.stillOff("after it")
		})
	}
}

// The browser that starts the lock may say with it whose key the machine has, so that closing it
// right after leaves no machine that other browsers cannot believe.
func TestAnEndorsementWithALateStart(t *testing.T) {
	other := identity()
	other.Key = [32]byte(ed25519.NewKeyFromSeed(append(make([]byte, 31), 1)).Public().(ed25519.PublicKey))
	for what, c := range map[string]struct {
		by    func(*lateRig) *locktest.Browser
		of    lock.MachineIdentity
		wait  time.Duration
		taken string
		kept  bool
	}{
		"its own":              {func(r *lateRig) *locktest.Browser { return r.second }, identity(), 0, "", true},
		"another key's":        {func(r *lateRig) *locktest.Browser { return r.second }, other, 0, refusedEndorsement, false},
		"by a removed passkey": {func(r *lateRig) *locktest.Browser { return r.stolen }, identity(), 0, refusedEndorsement, false},
		"over before the start": {func(r *lateRig) *locktest.Browser {
			b := locktest.NewBrowser()
			r.l.Grant(r.passkey, b, r.now, time.Minute)
			return b
		}, identity(), 2 * time.Minute, "", false},
	} {
		t.Run(what, func(t *testing.T) {
			r := newLateRig(t)
			e := protocol.EncodeBase64URL(r.l.Endorse(c.by(r), c.of))
			take := r.l.JoinTake(r.l.Head(), r.l.Changes...)
			take.Endorsement = e
			if got := r.g.Take(take); got != c.taken {
				t.Errorf("refused %q, want %q", got, c.taken)
			}
			if rep := r.report(0); rep.Endorsement != "" {
				t.Error("shown with Lock off")
			}
			r.now = r.now.Add(c.wait)
			if err := r.startAt(r.l, r.second); err != nil {
				t.Fatal(err)
			}
			if got := r.g.content.Endorsement; (got == e) != c.kept || got != "" && !c.kept {
				t.Errorf("the machine keeps %q", got)
			}
		})
	}
}
