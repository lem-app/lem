// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/gate"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
)

// newsTold returns once the news there is so far has been told.
func (r *lockRig) newsTold() {
	r.mu.Lock()
	a := r.engine
	r.mu.Unlock()
	a.lockNews()
}

// The machine's journal names each change to the lock once, and one it refused not at all.
func TestLockNewsIsLogged(t *testing.T) {
	parallel(t)
	var logs syncBuffer
	r := newLockRig(t, harnessOpts{logTo: &logs})
	r.turnOn()
	third := locktest.NewPasskey()
	r.change(r.passkey, locktest.Add(third))
	again := locktest.Take(r.lock.Head(), r.lock.Changes...)
	r.ask(1, &again)
	stranger := locktest.NewPasskey()
	forged := locktest.Take(r.lock.Head(), r.lock.Next(stranger, locktest.Add(stranger)))
	if rep := r.ask(1, &forged); rep.Refused == "" {
		t.Fatalf("a stranger's Change: %+v", rep)
	}
	r.change(r.other, locktest.Remove(2))
	r.change(r.passkey, locktest.TurnOff)
	r.newsTold()
	mine, other, theirs := r.passkey.Entry().Name(), r.other.Entry().Name(), third.Entry().Name()
	for _, want := range []string{
		"lock: on, turned on with passkey " + mine + "; to turn it off for this machine: lem lock off\n",
		"lock: passkey " + theirs + " added, signed with passkey " + mine + "\n",
		"lock: passkey " + theirs + " removed, signed with passkey " + other + "\n",
		"lock: turned off, signed with passkey " + mine + "\n",
	} {
		if n := strings.Count(logs.String(), want); n != 1 {
			t.Errorf("%d times in the log: %s", n, want)
		}
	}
	if strings.Contains(logs.String(), stranger.Entry().Name()) {
		t.Error("a refused passkey is in the log as if it were added")
	}
}

// A Change can be on disk before the engine has read it, as after a read that failed. Whoever makes
// it read the file next, the news is told then.
func TestLockNewsNeedsNoLockRequest(t *testing.T) {
	parallel(t)
	var logs syncBuffer
	r := newLockRig(t, harnessOpts{logTo: &logs})
	r.turnOn()
	g, err := gate.Open(gate.Config{Dir: r.dir, Account: r.cp.owner.Subject, Now: r.now, Machine: r.machine()})
	if err != nil {
		t.Fatal(err)
	}
	third := locktest.NewPasskey()
	c := r.lock.Change(r.passkey, locktest.Add(third))
	if refused := g.Take(locktest.Take(r.lock.Head(), c)); refused != "" {
		t.Fatal(refused)
	}
	r.enter(r.browser)
	want := "lock: passkey " + third.Entry().Name() + " added"
	for end := time.Now().Add(waitLong); !strings.Contains(logs.String(), want); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("a connection was let in at the new state, and the log has not %q", want)
		}
	}
}
