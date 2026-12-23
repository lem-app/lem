// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/protocol/lock/locktest"
)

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
