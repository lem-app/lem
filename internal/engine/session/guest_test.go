// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package session

import (
	"sync/atomic"
	"testing"

	"github.com/lem-app/lem/internal/engine/protocol"
)

type appSession struct {
	s        *Session
	h        *stuckHandler
	admitted *atomic.Int64
	resets   func() []protocol.StreamReset
}

func openAppSession(t *testing.T, engine, app *Budget, guest ...*Budget) *appSession {
	t.Helper()
	a := &appSession{h: newStuck(), admitted: &atomic.Int64{}}
	a.s, a.resets = limitedSession(t, a.h, engine, a.admitted)
	a.s.Resource = app
	a.s.Guest = guest
	t.Cleanup(a.s.Close)
	return a
}

func (a *appSession) open(t *testing.T, from uint32, n int) int {
	t.Helper()
	before, resetsBefore := a.admitted.Load(), len(a.resets())
	for i := 0; i < n; i++ {
		syn(a.s, from+uint32(2*i))
	}
	waitFor(t, func() bool {
		return int(a.admitted.Load()-before)+len(a.resets())-resetsBefore == n && a.h.syns.Load() == a.admitted.Load()
	})
	got := int(a.admitted.Load() - before)
	for _, r := range a.resets()[resetsBefore:] {
		if r.Code != BusyCode || r.Message != BusyMessage {
			t.Fatalf("a refused stream says more than busy: %+v", r)
		}
	}
	return got
}

func TestGuestStreamsLeaveTheOwnerHisReserve(t *testing.T) {
	engine, app := NewEngineBudget(), NewResourceBudget()
	guests, gApp := NewGuestEngineBudget(), NewGuestAppBudget()
	alice := NewGuestPersonBudget()
	a1 := openAppSession(t, engine, app, guests, gApp, alice)
	a2 := openAppSession(t, engine, app, guests, gApp, alice)
	if n := a1.open(t, 1, 40); n != 40 {
		t.Fatalf("a guest's first 40 streams: %d admitted", n)
	}
	if n := a2.open(t, 1, 40); n != GuestPersonMaxStreams-40 {
		t.Fatalf("one guest holds %d streams of one app over two connections, want %d", 40+n, GuestPersonMaxStreams)
	}
	bob := NewGuestPersonBudget()
	b1 := openAppSession(t, engine, app, guests, gApp, bob)
	if n := b1.open(t, 1, 40); n != GuestAppMaxStreams-GuestPersonMaxStreams {
		t.Fatalf("guests hold %d streams of one app, want %d", GuestPersonMaxStreams+n, GuestAppMaxStreams)
	}
	owner := openAppSession(t, engine, app)
	if n := owner.open(t, 1, ResourceMaxStreams-GuestAppMaxStreams); n != ResourceMaxStreams-GuestAppMaxStreams {
		t.Fatalf("with guests at their limit the owner got %d of his %d streams", n, ResourceMaxStreams-GuestAppMaxStreams)
	}
}

// The machines of one owner share one budget, whichever services they are on, and spend no other's.
func TestMachinesStreamsAreTheirOwn(t *testing.T) {
	machines, guests, engine := NewMachineBudget(), NewGuestEngineBudget(), NewEngineBudget()
	for i := range 2 {
		s := openAppSession(t, nil, NewResourceBudget(), machines)
		if n := s.open(t, 1, MaxStreams); n != MaxStreams {
			t.Fatalf("connection %d: %d of %d streams", i, n, MaxStreams)
		}
	}
	if n := openAppSession(t, nil, NewResourceBudget(), machines).open(t, 1, 1); n != 0 {
		t.Fatalf("machines hold %d streams, want %d", 2*MaxStreams+n, MachineMaxStreams)
	}
	guest := openAppSession(t, engine, NewResourceBudget(), guests, NewGuestAppBudget(), NewGuestPersonBudget())
	if n := guest.open(t, 1, 1); n != 1 {
		t.Fatal("machines at their limit refused a guest")
	}
	if n := openAppSession(t, engine, NewResourceBudget()).open(t, 1, MaxStreams); n != MaxStreams {
		t.Fatalf("with machines at their limit the owner got %d of %d streams", n, MaxStreams)
	}
	full := NewMachineBudget()
	if !full.guestBytes(32<<20, StreamFloorBytes) || full.guestBytes(1, StreamFloorBytes) {
		t.Error("machines queue more or less than 32 MiB")
	}
	if !full.guestBytes(StreamFloorBytes, 0) {
		t.Error("with that full a stream of theirs has no floor")
	}
}

type machineShare struct{ all, here *Budget }

func newMachineShare() machineShare {
	return machineShare{NewOneMachineBudget(), NewOneMachineServiceBudget()}
}

func (s machineShare) elsewhere() machineShare {
	return machineShare{s.all, NewOneMachineServiceBudget()}
}

// One machine at its share, over services and connections, leaves the other machines theirs, and all of them come
// to no more than what machines have.
func TestOneMachineHoldsItsShareAlone(t *testing.T) {
	machines, service := NewMachineBudget(), NewResourceBudget()
	opens := func(at *Budget, of machineShare, n int) int {
		return openAppSession(t, nil, at, machines, of.all, of.here).open(t, 1, n)
	}
	one := newMachineShare()
	if n := opens(service, one, 40) + opens(NewResourceBudget(), one.elsewhere(), 40); n != 64 {
		t.Errorf("one machine holds %d streams over two services, want 64", n)
	}
	if n := opens(service, newMachineShare(), MaxStreams); n != MaxStreams {
		t.Errorf("a second machine beside it got %d of %d streams", n, MaxStreams)
	}
	if n := opens(NewResourceBudget(), newMachineShare(), 1); n != 0 {
		t.Error("a third got a stream past the 128 of all")
	}
}

func TestOneMachinesWaitingBytesAreItsShareAlone(t *testing.T) {
	machines, service := NewMachineBudget(), NewResourceBudget()
	waits := func(at *Budget, of machineShare, bytes int) bool {
		p := budgets{session: NewBudget(MaxStreams, MaxQueuedBytes), resource: at, guest: []*Budget{machines, of.all, of.here}}
		return p.takeBytes(bytes, StreamFloorBytes)
	}
	one, second := newMachineShare(), newMachineShare()
	if !waits(service, one, 8<<20) || waits(service, one, 1) {
		t.Error("one machine has more or less than 8 MiB wait at a service")
	}
	if !waits(service, second, 8<<20) || waits(service, newMachineShare(), 1) {
		t.Error("two machines have more or less than 16 MiB wait at a service")
	}
	if !waits(NewResourceBudget(), one.elsewhere(), 8<<20) || waits(NewResourceBudget(), one.elsewhere(), 1) {
		t.Error("one machine has more or less than 16 MiB wait over all services")
	}
	if !waits(NewResourceBudget(), second.elsewhere(), 8<<20) || waits(NewResourceBudget(), newMachineShare(), 1) {
		t.Error("the machines have more or less than 32 MiB wait")
	}
}

func TestGuestStreamsAcrossAppsLeaveTheOwnerHisReserve(t *testing.T) {
	engine, guests := NewEngineBudget(), NewGuestEngineBudget()
	total := 0
	for app := 0; total < GuestEngineMaxStreams; app++ {
		res, gApp := NewResourceBudget(), NewGuestAppBudget()
		for g := 0; g < 2 && total < GuestEngineMaxStreams; g++ {
			s := openAppSession(t, engine, res, guests, gApp, NewGuestPersonBudget())
			want := min(48, GuestEngineMaxStreams-total)
			if n := s.open(t, 1, want); n != want {
				t.Fatalf("precondition: %d of %d guest streams", n, want)
			}
			total += want
		}
	}
	late := openAppSession(t, engine, NewResourceBudget(), guests, NewGuestAppBudget(), NewGuestPersonBudget())
	if n := late.open(t, 1, 1); n != 0 {
		t.Fatalf("a guest stream past the guests' %d on the engine was admitted", GuestEngineMaxStreams)
	}
	owner := openAppSession(t, engine, NewResourceBudget())
	if n := owner.open(t, 1, 32); n != 32 {
		t.Fatalf("with guests at their engine limit the owner got %d of 32 streams", n)
	}
	if n, _ := guests.Held(); n != GuestEngineMaxStreams {
		t.Fatalf("guests hold %d streams", n)
	}
}

// A guest whose app never reads cannot close the owner's apps.
func TestGuestBytesStopNewGuestStreamsOnly(t *testing.T) {
	engine, guests := NewEngineBudget(), NewGuestEngineBudget()
	var held []*appSession
	for app := 0; app < 3; app++ {
		s := openAppSession(t, engine, NewResourceBudget(), guests, NewGuestAppBudget(), NewGuestPersonBudget())
		if n := s.open(t, 1, 11); n != 11 {
			t.Fatalf("precondition: %d of 11 guest streams", n)
		}
		fill(s.s, ids2(1, 11))
		held = append(held, s)
	}
	floor := openAppSession(t, engine, NewResourceBudget(), guests, NewGuestAppBudget(), NewGuestPersonBudget())
	chunk := make([]byte, StreamFloorBytes/4)
	for id := uint32(1); ; id += 2 {
		if _, b := guests.Held(); b >= GuestEngineMaxQueuedBytes {
			break
		}
		if id > 2*MaxStreams {
			t.Fatal("precondition: guests never reached their bytes")
		}
		if n := floor.open(t, id, 1); n != 1 {
			t.Fatalf("precondition: a guest stream refused under the limit (%d bytes)", func() int { _, b := guests.Held(); return b }())
		}
		floor.s.HandleMessage(protocol.BuildFrame(id, protocol.FlagDAT, chunk))
		floor.s.HandleMessage(protocol.BuildFrame(id, protocol.FlagDAT, chunk))
		waitFor(t, func() bool { return floor.h.syns.Load() == floor.admitted.Load() })
	}
	if _, b := guests.Held(); b > GuestEngineMaxQueuedBytes+GuestEngineMaxStreams*StreamFloorBytes {
		t.Fatalf("guests hold %d bytes", b)
	}
	late := openAppSession(t, engine, NewResourceBudget(), guests, NewGuestAppBudget(), NewGuestPersonBudget())
	if n := late.open(t, 1, 1); n != 0 {
		t.Fatal("a new guest stream was admitted with guests holding their bytes")
	}
	owner := openAppSession(t, engine, NewResourceBudget())
	if n := owner.open(t, 1, 4); n != 4 {
		t.Fatalf("guests' bytes refused the owner's new streams: %d of 4", n)
	}
	_ = held
}

func TestGuestBytesOnOneAppLeaveTheOwnersFrames(t *testing.T) {
	engine, app := NewEngineBudget(), NewResourceBudget()
	g := openAppSession(t, engine, app, NewGuestEngineBudget(), NewGuestAppBudget(), NewGuestPersonBudget())
	if n := g.open(t, 1, 16); n != 16 {
		t.Fatalf("precondition: %d of 16 guest streams", n)
	}
	fill(g.s, ids2(1, 16)) // 16 windows, over the app's 16 MiB
	owner := openAppSession(t, engine, app)
	if n := owner.open(t, 1, 2); n != 2 {
		t.Fatalf("guests' bytes refused the owner's streams: %d of 2", n)
	}
	fill(owner.s, []uint32{1, 3})
	waitFor(t, func() bool {
		_, b := owner.s.budget.Held()
		return b >= 2*(protocol.InitialStreamWindow-protocol.MaxChunkSize) || len(owner.resets()) > 0
	})
	if r := owner.resets(); len(r) != 0 {
		t.Fatalf("the owner's frames were refused with guests filling the app: %+v", r)
	}
	if _, b := app.Held(); b > ResourceMaxQueuedBytes {
		t.Fatalf("the app holds %d bytes", b)
	}
	if len(g.resets()) == 0 {
		t.Fatal("precondition: the guests' frames never reached their limit")
	}
}

func TestGuestLimitsLeaveAReserve(t *testing.T) {
	if !(GuestAppMaxStreams < ResourceMaxStreams && GuestPersonMaxStreams <= GuestAppMaxStreams &&
		GuestEngineMaxStreams < EngineMaxStreams && GuestAppMaxQueuedBytes < ResourceMaxQueuedBytes &&
		GuestEngineMaxQueuedBytes+GuestEngineMaxStreams*StreamFloorBytes < EngineMaxQueuedBytes) {
		t.Fatal("a guest limit leaves the owner no reserve")
	}
}

func ids2(from uint32, n int) []uint32 {
	out := make([]uint32, n)
	for i := range out {
		out[i] = from + uint32(2*i)
	}
	return out
}
