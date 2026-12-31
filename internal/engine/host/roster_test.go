// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/gate"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func TestABrowserBringsARosterAndReadsIt(t *testing.T) {
	parallel(t)
	var logs syncBuffer
	r := newLinkRig(t, true, harnessOpts{logTo: &logs})
	list := func(ids ...string) (out []lock.RosterMachine) {
		for _, id := range ids {
			out = append(out, lock.RosterMachine{ID: id, KeyVersion: 1, KeyAlg: protocol.KeyAlgEd25519, KeyID: protocol.KeyID{1}})
		}
		return out
	}
	take := locktest.Take(r.lock.Head())
	bring := func(s lock.Signed) wire.LockReport {
		take.Roster = locktest.Text(s)
		return r.ask(1, &take)
	}
	one := r.lock.Roster(r.passkey, 1, list("m_a", "m_b")...)
	if rep := bring(one); rep.Refused != "" || rep.RosterRefused != "" || rep.RosterSeq != nil || rep.RosterHead != "" || rep.Roster != "" {
		t.Fatalf("to a browser that asks for no roster: %+v", rep)
	}
	r.roster = &wire.RosterPlace{}
	rep := r.ask(1, nil)
	if rep.RosterSeq == nil || *rep.RosterSeq != 1 || rep.Roster != locktest.Text(one) {
		t.Fatalf("to one that holds none: %+v", rep)
	}
	r.roster = &wire.RosterPlace{Seq: 1, Head: rep.RosterHead}
	if rep := bring(r.lock.Roster(r.passkey, 1, list("m_a")...)); rep.Refused != "" || rep.RosterRefused != "fork" || rep.RosterHead != r.roster.Head || rep.Roster != "" {
		t.Errorf("another with its number: %+v", rep)
	}
	if rep := bring(r.lock.Roster(locktest.NewPasskey(), 2, list("m_a")...)); rep.Refused != "" || rep.RosterRefused != "refused" || *rep.RosterSeq != 1 {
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

// Nobody offers the version for it yet, and a lock file with a roster is one that no earlier release reads.
func TestNoRosterBelowItsVersion(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{})
	r.turnOn()
	if v := r.session().proto.Load(); v != wire.VersionMachines-1 {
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
