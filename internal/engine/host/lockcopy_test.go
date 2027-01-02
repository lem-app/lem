// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/gate"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// says waits until what the machine said last of its lock is want.
func (r *lockRig) says(what string, want wire.LockPlace) {
	r.t.Helper()
	var got wire.LockPlace
	for end := time.Now().Add(waitLong); !reflect.DeepEqual(got, want); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(end) {
			r.t.Fatalf("%s: said %+v, want %+v", what, got, want)
		}
		r.mu.Lock()
		for _, v := range r.log {
			if m, ok := v.(*wire.LockPlace); ok {
				got = *m
				got.Envelope = wire.Envelope{}
			}
		}
		r.mu.Unlock()
	}
}

func (r *lockRig) place(state string) wire.LockPlace {
	id, head := r.lock.ID, r.lock.Head()
	return wire.LockPlace{State: state, LockID: protocol.EncodeBase64URL(id[:]), Head: protocol.EncodeBase64URL(head[:]), Seq: 1 + len(r.lock.Changes),
		Roster: &wire.RosterPlace{}}
}

// gives is the control plane handing over what its copy has of l.
func (r *lockRig) gives(l *locktest.Lock, t wire.LockTake) {
	r.session().send(&wire.LockChanges{Envelope: env(), LockID: protocol.EncodeBase64URL(l.ID[:]), Head: t.Head, First: t.First,
		Genesis: t.Genesis, Changes: t.Changes})
}

// What the engine sent first once it had hello_ack, in its last session.
func (r *lockRig) firstSaid() any {
	r.t.Helper()
	var last any
	hello := false
	r.barrier()
	r.cp.mu.Lock()
	defer r.cp.mu.Unlock()
	for _, b := range r.cp.received {
		v, err := wire.Decode(wire.ChanControl, "", b)
		if err != nil {
			r.t.Fatal(err)
		}
		if hello {
			last = v
		}
		_, hello = v.(*wire.Hello)
	}
	return last
}

func TestTheMachineSaysWhereItsLockStands(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{hooks: hooks{pingInterval: 200 * time.Millisecond}})
	r.says("with no lock", wire.LockPlace{State: wire.LockNone, Roster: &wire.RosterPlace{}})
	r.turnOn()
	r.says("turned on", r.place(wire.LockOn))
	r.change(r.passkey, locktest.Add(locktest.NewPasskey()))
	r.says("after a browser's Change", r.place(wire.LockOn))

	r.restart()
	if m, ok := r.firstSaid().(*wire.LockPlace); !ok || m.State != wire.LockOn || m.Seq != 2 {
		t.Errorf("first in a session: %+v", r.firstSaid())
	}

	good, err := r.dir.ReadFile(gate.File, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	if err := r.dir.WriteFile(gate.File, []byte("{")); err != nil {
		t.Fatal(err)
	}
	r.says("with a lock file it cannot read", wire.LockPlace{State: wire.LockUnknown})
	if err := r.dir.WriteFile(gate.File, good); err != nil {
		t.Fatal(err)
	}
	r.says("with the file put back", r.place(wire.LockOn))

	r.change(r.passkey, locktest.TurnOff)
	r.says("turned off", r.place(wire.LockOff))
	if err := gate.Forget(r.dir); err != nil {
		t.Fatal(err)
	}
	r.says("after lem lock off, which tells the engine nothing", wire.LockPlace{State: wire.LockNone, Roster: &wire.RosterPlace{}})
}

// The machine was off when a passkey was removed, and no browser is there to tell it.
func TestARemovalFromTheCopyIsInForceAtOnce(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{})
	r.turnOn()
	stolen := locktest.NewBrowser()
	r.lock.Grant(r.other, stolen, r.now(), time.Hour)
	before := *r.lock
	in := r.enter(stolen)
	removal := r.lock.Change(r.passkey, locktest.Remove(1))
	// Another has the lock's file, so the removal takes a while.
	guard, err := os.OpenFile(filepath.Join(r.dir.Path(), "lock.guard"), os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := unix.Flock(int(guard.Fd()), unix.LOCK_EX); err != nil {
		t.Fatal(err)
	}
	time.AfterFunc(500*time.Millisecond, func() { _ = guard.Close() })
	r.gives(r.lock, locktest.Take(r.lock.Head(), removal))
	r.session().send(&wire.AgentView{Envelope: env(), On: true})
	waitFor(t, r.engine.AgentView, "the message after the removal")
	if st, err := gate.Inspect(r.dir, r.cp.owner.Subject); err != nil || st.Trust == nil || st.Trust.Seq != 2 {
		t.Fatalf("the message after the removal was read before it was in force: %+v %v", st, err)
	}
	r.closedFor(in, "pass_required")
	r.says("after it", r.place(wire.LockOn))
	after := r.lock
	r.lock = &before
	r.refused("the removed passkey's browser", browserOpts{lock: r.proves(stolen, nil)}, "browser_behind")
	r.lock = after
	r.refused("the removed passkey's browser, at the new head", browserOpts{lock: r.proves(stolen, nil)}, "pass_required")
	r.lock.Grant(r.passkey, r.browser, r.now(), time.Hour)
	r.enter(r.browser)
}

func TestALyingCopyChangesNothing(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{})
	theirs := locktest.New(r.cp.owner.Subject, locktest.NewPasskey(), locktest.NewBrowser(), r.now(), time.Hour)
	r.gives(theirs, theirs.JoinTake(theirs.Head()))
	r.barrier()
	if rep := r.ask(0, nil); rep.State != "off" || rep.LockID != "" {
		t.Fatalf("with Lock off: reported %+v", rep)
	}

	r.turnOn()
	first := *r.lock
	rival := first
	fork := rival.Change(r.other, locktest.NewEpoch)
	r.change(r.passkey, locktest.Remove(1))
	want := r.ask(1, nil)
	r.gives(theirs, theirs.JoinTake(theirs.Head()))
	r.gives(r.lock, first.JoinTake(first.Head()))
	r.gives(r.lock, locktest.Take(rival.Head(), fork))
	r.barrier()
	if got := r.ask(1, nil); got.State != "on" || got.Head != want.Head || got.Seq != 2 || got.LockID != want.LockID {
		t.Errorf("after another lock, an old state and a fork: %+v, was %+v", got, want)
	}
}

func TestAMachineWaitsForTheHeadItWasAddedWith(t *testing.T) {
	parallel(t)
	r := &lockRig{passkey: locktest.NewPasskey(), other: locktest.NewPasskey(), browser: locktest.NewBrowser()}
	r.harness = newHarness(t, harnessOpts{wall: r.now, fakeClock: true, cpDir: func(cp *fakeCP, d *devstate.Dir) {
		r.lock = locktest.New(cp.owner.Subject, r.passkey, r.browser, r.now(), time.Hour, r.other)
		r.lock.Change(r.passkey, locktest.Remove(1))
		if err := gate.Join(d, r.lock.ID, r.lock.Head()); err != nil {
			t.Fatal(err)
		}
	}})
	waiting := r.place(wire.LockJoining)
	waiting.Seq = 0
	r.says("at first", waiting)
	r.refused("a permit, with nothing from the copy", browserOpts{lock: knows}, "machine_behind")
	c, err := lock.DecodeChange(r.lock.Changes[0].Statement)
	if err != nil {
		t.Fatal(err)
	}
	r.gives(r.lock, r.lock.JoinTake(c.Prev))
	r.barrier()
	r.refused("a permit, on a chain from before a removal", browserOpts{lock: knows}, "machine_behind")
	r.gives(r.lock, r.lock.JoinTake(r.lock.Head(), r.lock.Changes...))
	r.says("joined", r.place(wire.LockOn))
	r.lock.Grant(r.passkey, r.browser, r.now(), time.Hour)
	r.enter(r.browser)
}

// Refused as it is read: the sound Change at its front is not taken either.
func TestACopyOverItsCapEndsTheSession(t *testing.T) {
	parallel(t)
	for name, more := range map[string][]string{
		"bytes":      slices.Repeat([]string{strings.Repeat("A", 30720)}, 5),
		"statements": slices.Repeat([]string{strings.Repeat("A", 16)}, 64),
	} {
		r := newLockRig(t, harnessOpts{})
		r.turnOn()
		next := *r.lock
		sound := locktest.Text(next.Change(r.passkey, locktest.NewEpoch))
		at := r.place(wire.LockOn)
		s := r.session()
		s.sendRaw(websocket.TextMessage, []byte(fmt.Sprintf(`{"type":"lock.changes","v":%d,"id":%q,"lock_id":%q,"head":%q,"changes":["%s"]}`,
			wire.VersionLockCopy, env().ID, at.LockID, at.Head, strings.Join(append([]string{sound}, more...), `","`))))
		select {
		case <-s.closed:
		case <-time.After(waitLong):
			t.Fatalf("too many %s: the session goes on", name)
		}
		if code := s.code.Load(); code != wire.CloseProtocol {
			t.Errorf("too many %s: closed %d", name, code)
		}
		r.nextSession()
		if rep := r.ask(1, nil); rep.Seq != 1 {
			t.Errorf("too many %s: at %d", name, rep.Seq)
		}
	}
}
