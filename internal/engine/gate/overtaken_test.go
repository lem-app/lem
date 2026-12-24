// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package gate

import (
	"errors"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/protocol/lock/locktest"
)

// A machine that a browser starts at the head it was handed, while that browser itself removes a passkey.
type overtaken struct {
	*lateRig
	presser *locktest.Browser
	start   func() error
}

func newOvertaken(t *testing.T) *overtaken {
	r := &overtaken{lateRig: newLateRig(t), presser: locktest.NewBrowser()}
	r.before.Grant(r.passkey, r.presser, r.now, time.Hour)
	if got := r.g.Take(r.before.JoinTake(r.before.Head(), r.before.Changes...)); got != "" {
		t.Fatalf("the chain handed over: %q", got)
	}
	r.lock = &r.before
	o := r.opened("press")
	args, shown := r.before.StartArgs(), r.operation(r.presser, o)
	r.start = func() error { return r.g.Start(args, o, shown) }
	return r
}

func TestAStartThatARemovalOvertook(t *testing.T) {
	r := newOvertaken(t)
	if err := r.start(); err != nil {
		t.Fatalf("a start at the head it was handed: %v", err)
	}
	if r.g.Off() {
		t.Fatal("the permit alone still decides")
	}
	if _, err := r.g.Connection(conn(), "", ""); CodeOf(err) != PassRequired {
		t.Errorf("a permit without a pass: %v", err)
	}
	// As at any machine that a removal has not reached: until it comes, the removed passkey counts here.
	session, err := r.enter(r.stolen)
	if err != nil {
		t.Fatalf("before the removal comes: %v", err)
	}
	r.lock = r.l
	_, err = r.enter(r.second)
	r.want(err, MachineBehind, "a browser that has the removal, while it is withheld")

	secrets := len(r.secrets)
	r.take(r.l, "", r.l.Changes[1])
	r.onAtTheHead("once the removal came")
	if len(r.secrets) != secrets+1 {
		t.Errorf("%d new secrets, want 1", len(r.secrets)-secrets)
	}
	if err := r.g.Holds(session); err == nil {
		t.Error("the removed passkey's session goes on")
	}
	_, err = r.enter(r.presser)
	r.want(err, PassRequired, "the pass of the start, which the removal ended")
	if err := r.start(); !errors.Is(err, ErrOn) {
		t.Errorf("the same start once more: %v", err)
	}
	if err := Forget(r.dir); err != nil {
		t.Fatal(err)
	}
	if err := r.start(); !errors.Is(err, ErrEnded) {
		t.Errorf("the same start after the lock was taken off by hand: %v", err)
	}
}

// Nothing of that needs the owner's start: at a machine with Lock off, whoever holds the removed passkey and
// gets a permit starts the lock there at the state before the removal.
func TestARemovedPasskeyStartsAnOffMachineByItself(t *testing.T) {
	r := newOvertaken(t)
	if err := r.startAt(&r.before, r.stolen); err != nil {
		t.Fatalf("%v", err)
	}
	r.take(r.l, "", r.l.Changes[1])
	r.onAtTheHead("once the removal came")
}

// What a withheld removal can cost, with either start: a branch by the removed passkey.
func TestARemovedPasskeyBranchesWhileTheRemovalIsWithheld(t *testing.T) {
	for _, own := range []bool{false, true} {
		r := newOvertaken(t)
		err := error(nil)
		if own {
			err = r.startAt(&r.before, r.stolen)
		} else {
			err = r.start()
		}
		if err != nil {
			t.Fatal(err)
		}
		branch := r.before
		branch.Changes = nil
		c := branch.Change(r.other, locktest.NewEpoch)
		r.take(&branch, "", c)
		r.take(r.l, refusedFork, r.l.Changes[1])
	}
}

func TestAStartHeldBackPastItsMinute(t *testing.T) {
	r := newOvertaken(t)
	r.now = r.now.Add(time.Minute + 31*time.Second)
	r.want(r.start(), Clock, "a start held back")
	r.stillOff("after it")
}
