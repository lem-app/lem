// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

package session

import (
	"sync/atomic"
	"testing"

	"github.com/lem-app/lem/internal/engine/protocol"
)

// appSession is one connection to an app as hostConn.newSession wires it:
// the app's budget, the engine's, and for a guest the guest budgets.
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

// open sends n SYNs from stream id from and waits until each is admitted
// or reset; it returns how many were admitted.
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
			t.Fatalf("SECURE: a refused stream says more than busy: %+v", r)
		}
	}
	return got
}

// The guest limits keep the owner's reserve (ADR-0013 §8, SA-06): every
// guest of an app together holds at most 96 of its 128 streams, so the
// owner opens his 32 with guests at their limit; one guest holds at most
// 64 on one app, over all his connections, so a second guest still gets
// his. Each refusal is a plain busy reset before admission.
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
		t.Fatalf("SECURE: one guest holds %d streams of one app over two connections, want %d", 40+n, GuestPersonMaxStreams)
	}
	bob := NewGuestPersonBudget()
	b1 := openAppSession(t, engine, app, guests, gApp, bob)
	if n := b1.open(t, 1, 40); n != GuestAppMaxStreams-GuestPersonMaxStreams {
		t.Fatalf("SECURE: guests hold %d streams of one app, want %d", GuestPersonMaxStreams+n, GuestAppMaxStreams)
	}
	owner := openAppSession(t, engine, app)
	if n := owner.open(t, 1, ResourceMaxStreams-GuestAppMaxStreams); n != ResourceMaxStreams-GuestAppMaxStreams {
		t.Fatalf("SECURE: with guests at their limit the owner got %d of his %d streams", n, ResourceMaxStreams-GuestAppMaxStreams)
	}
}

// Every guest of the engine together holds at most 256 of its 512 app
// streams (SA-06): with guests of five apps at that limit, a guest of a
// sixth is refused and the owner still opens his.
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
		t.Fatalf("SECURE: a guest stream past the guests' %d on the engine was admitted", GuestEngineMaxStreams)
	}
	owner := openAppSession(t, engine, NewResourceBudget())
	if n := owner.open(t, 1, 32); n != 32 {
		t.Fatalf("SECURE: with guests at their engine limit the owner got %d of 32 streams", n)
	}
	if n, _ := guests.Held(); n != GuestEngineMaxStreams {
		t.Fatalf("guests hold %d streams", n)
	}
}

// While guests hold GuestEngineMaxQueuedBytes received and not yet taken,
// no new guest stream is admitted, and the owner's still are (SA-06): a
// guest whose app never reads cannot close the owner's apps.
func TestGuestBytesStopNewGuestStreamsOnly(t *testing.T) {
	engine, guests := NewEngineBudget(), NewGuestEngineBudget()
	var held []*appSession
	// Three apps' guests, 11 streams each filled to a window less a frame:
	// about 33 MiB offered, the ceiling refusing what passes it.
	for app := 0; app < 3; app++ {
		s := openAppSession(t, engine, NewResourceBudget(), guests, NewGuestAppBudget(), NewGuestPersonBudget())
		if n := s.open(t, 1, 11); n != 11 {
			t.Fatalf("precondition: %d of 11 guest streams", n)
		}
		fill(s.s, ids2(1, 11))
		held = append(held, s)
	}
	// New guest streams each queue their floor, past the ceiling, until
	// guests hold the limit.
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
		t.Fatalf("SECURE: guests hold %d bytes", b)
	}
	late := openAppSession(t, engine, NewResourceBudget(), guests, NewGuestAppBudget(), NewGuestPersonBudget())
	if n := late.open(t, 1, 1); n != 0 {
		t.Fatal("SECURE: a new guest stream was admitted with guests holding their bytes")
	}
	owner := openAppSession(t, engine, NewResourceBudget())
	if n := owner.open(t, 1, 4); n != 4 {
		t.Fatalf("SECURE: guests' bytes refused the owner's new streams: %d of 4", n)
	}
	_ = held
}

// One app's guests hold at most three quarters of its queued bytes, so the
// owner's frames to it are still taken (SA-06).
func TestGuestBytesOnOneAppLeaveTheOwnersFrames(t *testing.T) {
	engine, app := NewEngineBudget(), NewResourceBudget()
	g := openAppSession(t, engine, app, NewGuestEngineBudget(), NewGuestAppBudget(), NewGuestPersonBudget())
	if n := g.open(t, 1, 16); n != 16 {
		t.Fatalf("precondition: %d of 16 guest streams", n)
	}
	fill(g.s, ids2(1, 16)) // 16 windows, over the app's 16 MiB
	owner := openAppSession(t, engine, app)
	if n := owner.open(t, 1, 2); n != 2 {
		t.Fatalf("SECURE: guests' bytes refused the owner's streams: %d of 2", n)
	}
	fill(owner.s, []uint32{1, 3})
	waitFor(t, func() bool {
		_, b := owner.s.budget.Held()
		return b >= 2*(protocol.InitialStreamWindow-protocol.MaxChunkSize) || len(owner.resets()) > 0
	})
	if r := owner.resets(); len(r) != 0 {
		t.Fatalf("SECURE: the owner's frames were refused with guests filling the app: %+v", r)
	}
	if _, b := app.Held(); b > ResourceMaxQueuedBytes {
		t.Fatalf("the app holds %d bytes", b)
	}
	if len(g.resets()) == 0 {
		t.Fatal("precondition: the guests' frames never reached their limit")
	}
}

// The limits are fixed and leave the owner a reserve on each budget a
// guest's stream counts in.
func TestGuestLimitsLeaveAReserve(t *testing.T) {
	if !(GuestAppMaxStreams < ResourceMaxStreams && GuestPersonMaxStreams <= GuestAppMaxStreams &&
		GuestEngineMaxStreams < EngineMaxStreams && GuestAppMaxQueuedBytes < ResourceMaxQueuedBytes &&
		GuestEngineMaxQueuedBytes+GuestEngineMaxStreams*StreamFloorBytes < EngineMaxQueuedBytes) {
		t.Fatal("SECURE: a guest limit leaves the owner no reserve")
	}
}

func ids2(from uint32, n int) []uint32 {
	out := make([]uint32, n)
	for i := range out {
		out[i] = from + uint32(2*i)
	}
	return out
}
