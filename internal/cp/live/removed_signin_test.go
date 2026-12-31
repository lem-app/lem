// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"context"
	"fmt"
	"net/http"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func slowSignIn(s *cptest.Setup) {
	s.Server.Timing.AckDeadline, s.Server.Timing.Hello, s.Server.Timing.AuthTotal = time.Hour, time.Hour, time.Hour
}

func toldRemoved(t *testing.T, w *world, ctl *cptest.Socket) {
	t.Helper()
	if d := cptest.Expect[wire.Disconnect](t, ctl, wait); d.Code != wire.CloseRevoked {
		t.Errorf("the machine was told %+v, want 4010", d)
	}
	if code := ctl.CloseCode(wait); code != wire.CloseRevoked {
		t.Errorf("its session closed with %d, want 4010", code)
	}
	eventually(t, "its session to end", func() bool { return w.h.Core.Hub.LiveSockets() == 0 })
	m := cptest.Body[wire.MachineListResponse](t, w.b.Do(http.MethodGet, "/v1/machines", nil), "machine.list.response").Machines[0]
	if m.Status != "revoked" || m.Online {
		t.Errorf("listed %+v, want removed and offline", m)
	}
}

// signedInButHello is a machine whose key was accepted, with nothing left to write before its hello.
func signedInButHello(t *testing.T, w *world) *cptest.Socket {
	t.Helper()
	s, ch := challenge(t, w)
	s.Send(w.m.AuthResponse(t, ch, w.m.A.Priv))
	cptest.Expect[wire.AuthOK](t, s, wait)
	s.Send(&wire.ContinuityAck{Envelope: cptest.Env()})
	eventually(t, "the last write before its hello", func() bool {
		m, err := w.h.Core.DB.MachineByID(t.Context(), w.m.ID)
		return err == nil && m.ContinuityPendingHash == nil
	})
	return s
}

// Its key was accepted while it was still the owner's machine.
func TestMachineRemovedBeforeItsSignInEnds(t *testing.T) {
	parallel(t)
	for name, query := range map[string]string{"whatever was seen": "", "unless seen since": "?last_seen=0"} {
		t.Run(name, func(t *testing.T) {
			w := enrolled(t, noLeaseRounds, slowSignIn)
			s := signedInButHello(t, w)
			if r := w.b.Do(http.MethodPost, revokePath(w.m.ID)+query, nil); r.Status != http.StatusNoContent {
				t.Fatalf("revoke: %d %s", r.Status, r.Body)
			}
			s.Send(w.m.Hello())
			cptest.Expect[wire.HelloAck](t, s, wait)
			toldRemoved(t, w, s)
		})
	}
}

// An engine that keeps a lock is signed in and not online until it has said where it stands.
func TestMachineRemovedOnceSignedInAndNotOnline(t *testing.T) {
	parallel(t)
	for name, says := range map[string]bool{"waiting for lock.place": false, "lock.place handled": true} {
		t.Run(name, func(t *testing.T) {
			w := enrolled(t, noLeaseRounds, placeWait(time.Hour))
			w.m.Proto = []int{wire.Version, wire.VersionLockCopy}
			reached, attach := make(chan struct{}), make(chan struct{})
			free := sync.OnceFunc(func() { close(attach) })
			defer free()
			w.h.Core.Hub.BeforeAttach(func() {
				close(reached)
				<-attach
			})
			ctl := w.m.Connect(t, w.h)
			if says {
				ctl.Send(&wire.LockPlace{Envelope: cptest.Env(), State: wire.LockNone})
				select {
				case <-reached:
				case <-time.After(wait):
					t.Fatal("lock.place was not handled")
				}
			}
			if w.h.Core.Hub.Online(w.m.ID) {
				t.Fatal("online already")
			}
			if r := w.b.Do(http.MethodPost, revokePath(w.m.ID), nil); r.Status != http.StatusNoContent {
				t.Fatalf("revoke: %d %s", r.Status, r.Body)
			}
			free()
			toldRemoved(t, w, ctl)
		})
	}
}

// "Unless seen since" is about being online: a machine that signs in again and again and leaves before
// that is still as its owner's list says.
func TestMachineThatNeverComesOnlineIsNotSeen(t *testing.T) {
	parallel(t)
	w := enrolled(t, noLeaseRounds, placeWait(time.Hour))
	w.m.Proto = []int{wire.Version, wire.VersionLockCopy}
	var ctl *cptest.Socket
	for range 3 {
		next := w.m.Connect(t, w.h)
		if ctl != nil {
			ctl.Close()
			eventually(t, "the session before to end", func() bool { return w.h.Core.Hub.LiveSockets() == 1 })
		}
		ctl = next
		w.h.Clock.Advance(3 * time.Second)
	}
	m := cptest.Body[wire.MachineListResponse](t, w.b.Do(http.MethodGet, "/v1/machines", nil), "machine.list.response").Machines[0]
	if m.Online || m.LastSeen != nil {
		t.Errorf("listed %+v, want offline and never seen", m)
	}
	if r := w.b.Do(http.MethodPost, revokePath(w.m.ID)+"?last_seen=0", nil); r.Status != http.StatusNoContent {
		t.Fatalf("revoke: %d %s", r.Status, r.Body)
	}
	toldRemoved(t, w, ctl)
}

// The status is put back, so that only the removal's own close can end the session, not the second read.
func TestMachineRemovedAsItComesOnlineIsFoundByTheRemoval(t *testing.T) {
	parallel(t)
	w := enrolled(t, noLeaseRounds)
	db := w.h.Core.DB
	w.h.Core.Hub.BeforeAttach(func() {
		if _, err := db.RevokeMachine(t.Context(), w.m.ID, w.h.Clock.Now(), audit.Event{Type: audit.MachineRevoked}); err != nil {
			t.Error(err)
		}
		w.h.Core.Hub.MachineChanged(t.Context(), w.m.ID)
		if _, err := db.SQL().Exec(`UPDATE machines SET status = 'active' WHERE id = ?`, w.m.ID); err != nil {
			t.Error(err)
		}
	})
	if code := w.m.Greet(t, w.h).CloseCode(wait); code != wire.CloseRevoked {
		t.Fatalf("closed with %d, want 4010", code)
	}
}

// An engine that is told 4010 never tries again.
func TestMachineThatCannotBeReadIsNotToldItWasRemoved(t *testing.T) {
	parallel(t)
	w := enrolled(t, slowSignIn)
	s := signedInButHello(t, w)
	if _, err := w.h.Core.DB.SQL().Exec(`ALTER TABLE machines RENAME TO machines_away`); err != nil {
		t.Fatal(err)
	}
	s.Send(w.m.Hello())
	if code := s.CloseCode(wait); code != wire.CloseReauth {
		t.Fatalf("closed with %d, want %d: it is to sign in again", code, wire.CloseReauth)
	}
}

// Whether it was removed is not known, so it signs in again and hears it then.
func TestMachineRemovedAndNotReadSignsInAgain(t *testing.T) {
	parallel(t)
	w := setup(t, noLeaseRounds)
	db := w.h.Core.DB
	if _, err := db.RevokeMachine(t.Context(), w.m.ID, w.h.Clock.Now(), audit.Event{Type: audit.MachineRevoked}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.SQL().Exec(`ALTER TABLE machines RENAME TO machines_away`); err != nil {
		t.Fatal(err)
	}
	w.h.Core.Hub.MachineChanged(t.Context(), w.m.ID)
	if _, err := db.SQL().Exec(`ALTER TABLE machines_away RENAME TO machines`); err != nil {
		t.Fatal(err)
	}
	if code := w.ctl.CloseCode(wait); code != wire.CloseReauth {
		t.Fatalf("closed with %d, want %d", code, wire.CloseReauth)
	}
	s, ch := challenge(t, w)
	s.Send(w.m.AuthResponse(t, ch, w.m.A.Priv))
	if code := s.CloseCode(wait); code != wire.CloseRevoked {
		t.Fatalf("signed in again and closed with %d, want %d", code, wire.CloseRevoked)
	}
}

func TestMachineRemovedAgainIsCut(t *testing.T) {
	parallel(t)
	w := setup(t, noLeaseRounds)
	if _, err := w.h.Core.DB.RevokeMachine(t.Context(), w.m.ID, w.h.Clock.Now(), audit.Event{Type: audit.MachineRevoked}); err != nil {
		t.Fatal(err)
	}
	if r := w.b.Do(http.MethodPost, revokePath(w.m.ID), nil); r.Status != http.StatusNoContent {
		t.Fatalf("revoke: %d %s", r.Status, r.Body)
	}
	toldRemoved(t, w, w.ctl)
}

// waiting is a session of an engine that keeps a lock, signed in and not online.
func waiting(t *testing.T, w *world) *cptest.Socket {
	t.Helper()
	w.m.Proto = []int{wire.Version, wire.VersionLockCopy}
	return w.m.Connect(t, w.h)
}

func TestARemovalClosesEverySessionOfTheMachine(t *testing.T) {
	parallel(t)
	w := enrolled(t, noLeaseRounds, placeWait(time.Hour))
	first, second := waiting(t, w), waiting(t, w)
	if r := w.b.Do(http.MethodPost, revokePath(w.m.ID), nil); r.Status != http.StatusNoContent {
		t.Fatalf("revoke: %d %s", r.Status, r.Body)
	}
	toldRemoved(t, w, first)
	toldRemoved(t, w, second)
}

func TestASessionThatDoesNotReadHoldsUpNoRemoval(t *testing.T) {
	parallel(t)
	w := enrolled(t, noLeaseRounds, placeWait(time.Hour))
	stuck := waiting(t, w)
	release := w.h.Core.Hub.HoldWrites()
	defer release()
	reads := waiting(t, w)
	answer := make(chan *cptest.Response, 1)
	go func() { answer <- w.b.Do(http.MethodPost, revokePath(w.m.ID), nil) }()
	if code := reads.CloseCode(wait); code != wire.CloseRevoked {
		t.Errorf("the session that reads closed with %d, want 4010", code)
	}
	select {
	case r := <-answer:
		if r.Status != http.StatusNoContent {
			t.Errorf("revoke: %d %s", r.Status, r.Body)
		}
	case <-time.After(wait):
		t.Error("the owner's answer waits for the session that does not read")
	}
	release()
	toldRemoved(t, w, stuck)
}

func TestNoMachineIsOnlineOnceItsRemovalReturns(t *testing.T) {
	parallel(t)
	w := enrolled(t, noLeaseRounds)
	const machines = 20
	online := 0
	for i := range machines {
		m := cptest.EnrollMachine(t, w.b, w.h.NewEngine(fmt.Sprintf("198.51.%d.10", i)))
		m.Snapshot(t, m.Connect(t, w.h), 1)
		if !w.h.Core.Hub.Online(m.ID) {
			t.Fatal("not online before its removal")
		}
		if _, err := w.h.Core.DB.RevokeMachine(t.Context(), m.ID, w.h.Clock.Now(), audit.Event{Type: audit.MachineRevoked}); err != nil {
			t.Fatal(err)
		}
		w.h.Core.Hub.MachineChanged(t.Context(), m.ID)
		if w.h.Core.Hub.Online(m.ID) {
			online++
		}
	}
	if online != 0 {
		t.Errorf("%d of %d are online after their removal", online, machines)
	}
}

// Not parallel: it counts goroutines.
func TestRemovingAgainAddsNoWaitForASessionThatDoesNotRead(t *testing.T) {
	w := enrolled(t, noLeaseRounds, placeWait(time.Hour))
	for range 4 {
		waiting(t, w)
	}
	release := w.h.Core.Hub.HoldWrites()
	defer release()
	if _, err := w.h.Core.DB.RevokeMachine(t.Context(), w.m.ID, w.h.Clock.Now(), audit.Event{Type: audit.MachineRevoked}); err != nil {
		t.Fatal(err)
	}
	w.h.Core.Hub.MachineChanged(t.Context(), w.m.ID)
	before := runtime.NumGoroutine()
	for range 20 {
		w.h.Core.Hub.MachineChanged(t.Context(), w.m.ID)
	}
	eventually(t, "the removals after the first to leave nothing waiting", func() bool { return runtime.NumGoroutine() <= before })
}

func TestAMachineThatLeavesOnceRemovedIsCut(t *testing.T) {
	parallel(t)
	w := setup(t, noLeaseRounds)
	body := leaveBody(t, w.m.A.Priv, w.m.ID, 1, leaveChallenge(t, w.m.A, w.m.ID))
	if _, err := w.h.Core.DB.RevokeMachine(t.Context(), w.m.ID, w.h.Clock.Now(), audit.Event{Type: audit.MachineRevoked}); err != nil {
		t.Fatal(err)
	}
	if r := w.m.A.Post(leavePath(w.m.ID), body); r.Status != http.StatusNoContent {
		t.Fatalf("leave: %d %s", r.Status, r.Body)
	}
	toldRemoved(t, w, w.ctl)
}

func TestALeaseRoundEndsTheSessionsOfAMachineAnAdminRemoved(t *testing.T) {
	parallel(t)
	for name, connect := range map[string]func(*testing.T, *world) *cptest.Socket{
		"online": func(t *testing.T, w *world) *cptest.Socket {
			ctl := w.m.Connect(t, w.h)
			w.m.Snapshot(t, ctl, 1, cptest.Terminal(trm))
			return ctl
		},
		"signed in and not online": waiting,
	} {
		t.Run(name, func(t *testing.T) {
			w := enrolled(t, placeWait(time.Hour))
			other := cptest.EnrollMachine(t, w.b, w.h.NewEngine("192.0.2.21"))
			kept := other.Connect(t, w.h)
			other.Snapshot(t, kept, 1, cptest.Terminal(trm))
			ctl := connect(t, w)
			w.h.MustAdmin("revoke-machine", w.m.ID)
			if d := cptest.Expect[wire.Disconnect](t, ctl, wait); d.Code != wire.CloseRevoked {
				t.Errorf("the machine was told %+v, want 4010", d)
			}
			if code := ctl.CloseCode(wait); code != wire.CloseRevoked {
				t.Errorf("its session closed with %d, want 4010", code)
			}
			for _, m := range cptest.Body[wire.MachineListResponse](t, w.b.Do(http.MethodGet, "/v1/machines", nil), "machine.list.response").Machines {
				if want := m.MachineID == other.ID; m.Online != want || (m.Status == "active") != want {
					t.Errorf("listed %+v, want only %s active and online", m, other.ID)
				}
			}
			other.Snapshot(t, kept, 2, cptest.Terminal(trm))
		})
	}
}

// The socket of a session that was ended is read until the machine has heard of it.
func TestARemovedMachinesInventoryIsNotStored(t *testing.T) {
	parallel(t)
	w := setup(t)
	release := w.h.Core.Hub.HoldWrites()
	defer release()
	w.h.MustAdmin("revoke-machine", w.m.ID)
	eventually(t, "its session to be ended", func() bool { return !w.h.Core.Hub.Online(w.m.ID) })
	w.ctl.Send(&wire.InventorySnapshot{Envelope: cptest.Env(), StateID: w.m.StateID, Seq: 2, Resources: []wire.InventoryItem{}})
	w.ctl.Close()
	release()
	eventually(t, "all it sent to be read", func() bool { return w.h.Core.Hub.LiveSockets() == 0 })
	if inv, err := w.h.Core.DB.InventoryOf(t.Context(), w.m.ID); err != nil || inv.Seq != 1 {
		t.Errorf("inventory %d is stored, %v, want the one from before the removal", inv.Seq, err)
	}
}

func TestARemovalLooksAtNoSessionThatEnded(t *testing.T) {
	parallel(t)
	w := setup(t)
	if n := w.h.Core.Hub.SignedIn(); n != 1 {
		t.Fatalf("%d sessions signed in, want 1", n)
	}
	w.ctl.Close()
	eventually(t, "the session to end", func() bool { return w.h.Core.Hub.LiveSockets() == 0 })
	if n := w.h.Core.Hub.SignedIn(); n != 0 {
		t.Errorf("%d sessions kept after the only one ended", n)
	}
}

// A page with a connection to the machine and a guest's tab, neither of which reads.
func TestAPageThatDoesNotReadHoldsUpNoRemoval(t *testing.T) {
	parallel(t)
	for name, remove := range map[string]func(*sworld){
		"the owner's": func(w *sworld) {
			if r := w.alice.Do(http.MethodPost, revokePath(w.m.ID), nil); r.Status != http.StatusNoContent {
				w.t.Errorf("revoke: %d %s", r.Status, r.Body)
			}
		},
		"an admin's": func(w *sworld) {
			w.h.MustAdmin("revoke-machine", w.m.ID)
			w.h.Core.Hub.ExtendLeases()
		},
	} {
		t.Run(name, func(t *testing.T) {
			w := tabWorld(t, noLeaseRounds)
			s := w.share(trm3, "terminal.viewer")
			land(t, w.h, mint(t, w.bob, w.bobID, w.m.ID, trm3, s.ID, "")).socket()
			eventually(t, "the guest's tab to have its socket", func() bool { return w.h.Core.Hub.TabSockets() == 1 })
			w.own(w.alice.Signal(), "auto")
			w.ctl.Drain()
			w.h.Core.Hub.HoldFullPages(t)
			done := make(chan struct{})
			go func() {
				defer close(done)
				remove(w)
			}()
			if code := w.ctl.CloseCode(wait); code != wire.CloseRevoked {
				t.Errorf("the machine's session closed with %d, want 4010", code)
			}
			select {
			case <-done:
			case <-time.After(wait):
				t.Error("the removal waits for a page that does not read")
			}
		})
	}
}

func TestARemovalEndsTheMachinesSessionBeforeItTellsAnyone(t *testing.T) {
	parallel(t)
	w := tabWorld(t, noLeaseRounds)
	w.own(w.alice.Signal(), "auto")
	told, open := w.h.Core.Hub.OpenWhenTold(t, w.m.ID)
	db := w.h.Core.DB
	if _, err := db.RevokeMachine(t.Context(), w.m.ID, w.h.Clock.Now(), audit.Event{Type: audit.MachineRevoked}); err != nil {
		t.Fatal(err)
	}
	// The end of its tabs waits for this write, and what comes before that does not.
	tx, err := db.SQL().Begin()
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		w.h.Core.Hub.MachineChanged(t.Context(), w.m.ID)
	}()
	if code := w.ctl.CloseCode(wait); code != wire.CloseRevoked {
		t.Errorf("the machine's session closed with %d before its tabs were ended, want 4010", code)
	}
	if err := tx.Rollback(); err != nil {
		t.Error(err)
	}
	<-done
	if told.Load() == 0 || open.Load() != 0 {
		t.Errorf("a page was told %d times, %d of them before the machine's session had ended", told.Load(), open.Load())
	}
}

// The page may go away between the commit and what follows from it.
func gone(t *testing.T) context.Context {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	return ctx
}

func TestMachineRemovedByAPageThatIsGone(t *testing.T) {
	parallel(t)
	w := setup(t, noLeaseRounds)
	if _, err := w.h.Core.DB.RevokeMachine(t.Context(), w.m.ID, w.h.Clock.Now(), audit.Event{Type: audit.MachineRevoked}); err != nil {
		t.Fatal(err)
	}
	w.h.Core.Hub.MachineChanged(gone(t), w.m.ID)
	toldRemoved(t, w, w.ctl)
}

func TestShareStoppedByAPageThatIsGone(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	s := w.share(trm3, "terminal.viewer")
	tab := land(t, w.h, mint(t, w.bob, w.bobID, w.m.ID, trm3, s.ID, "")).socket()
	eventually(t, "the guest's tab to have its socket", func() bool { return w.h.Core.Hub.TabSockets() == 1 })
	ended, err := w.h.Core.DB.StopSharing(t.Context(), s.ID, w.aliceID, w.h.Clock.Now(), store.From{})
	if err != nil {
		t.Fatal(err)
	}
	w.h.Core.Hub.SharesEnded(gone(t), []store.Share{ended})
	if code := tab.CloseCode(wait); code != wire.SignalingSessionEnded {
		t.Fatalf("the guest's tab closed with %d, want %d", code, wire.SignalingSessionEnded)
	}
}

var inFlight = map[string]func(w *sworld, shareID string) *cptest.Response{
	"the owner's": func(w *sworld, _ string) *cptest.Response { return w.alice.Connections(w.m.ID, trm, "auto") },
	"a list":      func(w *sworld, _ string) *cptest.Response { return w.list(w.m.ID, "auto") },
	"a guest's": func(w *sworld, shareID string) *cptest.Response {
		return w.bob.GuestConnection(shareID, w.m.ID, trm, "auto")
	},
}

// notGiven asks for a connection that is allowed and minted before remove runs, and recorded after it.
func notGiven(t *testing.T, w *sworld, ask func(*sworld, string) *cptest.Response, remove func()) {
	t.Helper()
	s := w.share(trm, "terminal.viewer")
	w.ctl.Drain()
	var o once
	w.h.Core.Hub.OwnerMinted(o.fire(remove))
	w.h.Core.Hub.GuestMinted(o.fire(remove))
	o.armed.Store(true)
	if r := ask(w, s.ID); r.Status != http.StatusNotFound {
		t.Errorf("answered %d %s", r.Status, r.Body)
	}
	if o.armed.Load() {
		t.Error("nothing was minted")
	}
	if n := w.h.Core.Hub.Conns(); n != 0 {
		t.Errorf("%d connections kept", n)
	}
}

func TestConnectionInFlightAcrossARemovalIsNotGiven(t *testing.T) {
	parallel(t)
	for name, ask := range inFlight {
		t.Run(name, func(t *testing.T) {
			w := listWorld(t, noLeaseRounds)
			notGiven(t, w, ask, func() {
				if r := w.alice.Do(http.MethodPost, revokePath(w.m.ID), nil); r.Status != http.StatusNoContent {
					t.Errorf("revoke: %d %s", r.Status, r.Body)
				}
			})
		})
	}
}

// The removal is in the database and its session not yet closed: the machine can still be reached with the permit.
func TestPermitInFlightAcrossARemovalIsRevoked(t *testing.T) {
	parallel(t)
	for name, ask := range inFlight {
		t.Run(name, func(t *testing.T) {
			w := listWorld(t, noLeaseRounds)
			notGiven(t, w, ask, func() {
				if _, err := w.h.Core.DB.RevokeMachine(t.Context(), w.m.ID, w.h.Clock.Now(), audit.Event{Type: audit.MachineRevoked}); err != nil {
					t.Error(err)
				}
			})
			if p := cptest.Expect[wire.PolicyRevoke](t, w.ctl, wait); len(p.PermitIDs) != 1 {
				t.Errorf("the machine was told %+v, want the one permit", p)
			}
		})
	}
}
