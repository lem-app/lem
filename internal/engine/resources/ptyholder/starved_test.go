// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"fmt"
	"io"
	"net"
	"testing"
	"time"
)

// ended says whether the holder has ended c's subscription: what it was sent before that is
// read first.
func ended(c net.Conn, wait time.Duration) bool {
	_ = c.SetReadDeadline(time.Now().Add(wait))
	_, err := io.Copy(io.Discard, c)
	return err == nil
}

// A subscriber that never reads holds a whole snapshot, and the typist, who reads, falls
// behind. The typist is given the screen long before the stalled one's write runs out, and
// what the holder holds stays within its bound.
func TestATypistThatFallsBehindWaitsForNoOneWhoDoesNotRead(t *testing.T) {
	for _, role := range []string{roleView, roleType} {
		t.Run(role, func(t *testing.T) {
			lim := Limits{SubQueue: 128 << 10, TerminalQueue: 256 << 10, MachineQueue: 400 << 10, Snapshots: 4 << 20,
				ViewerSnapshotGap: time.Millisecond, StallWait: time.Second}
			h := realHolder(t, func(tc *testConfig) { tc.Limits = lim })
			id := termID()
			h.create(id)
			ty, f := h.typist(id)
			want := flood(t, ty, 20000)
			h.settled(id, want, f)
			hello(t, h.cfg.Socket, role, id)
			waitFor(t, "the stalled subscriber to hold a whole snapshot", func() bool { return snapshotsHeld(t, h) > 1<<20 })
			f.rest.Store(int64(50 * time.Millisecond))
			want += flood(t, ty, 20000)
			waitFor(t, "the second flood", func() bool { return h.status(id).Output >= want })
			f.rest.Store(0)
			from := time.Now()
			for c, _ := f.state(); c < want; c, _ = f.state() {
				if time.Since(from) > writeTimeout/2 {
					t.Fatalf("after %v the typist has %d bytes of %d", time.Since(from), c, want)
				}
				time.Sleep(10 * time.Millisecond)
			}
			t.Logf("the typist waited %v", time.Since(from))
			st, err := h.c.Stats(ctx(t))
			if err != nil {
				t.Fatal(err)
			}
			if st.SnapshotsPeak > 2*lim.Snapshots {
				t.Errorf("snapshots on their way: at most %d, bound %d", st.SnapshotsPeak, lim.Snapshots)
			}
		})
	}
}

// Who gives way when there is no room for one more snapshot, and to whom.
func TestWhoMakesRoomForASnapshot(t *testing.T) {
	const (
		pad       = 3 << 20
		stallWait = time.Second
	)
	start := func(t *testing.T, lim Limits) (h *holderProc, id string, ty *Typist, f *follower) {
		lim.StallWait = stallWait
		h = startHolder(t, func(tc *testConfig) { tc.Limits, tc.SnapshotPad = lim, pad })
		id = h.create(termID()).ID
		ty, f = h.typist(id)
		run(t, ty, f, `echo up$((1))`, "up1")
		return h, id, ty, f
	}
	stall := func(t *testing.T, c net.Conn) net.Conn {
		if !firstFrame(t, c, 10*time.Second) {
			t.Fatal("the stalled subscriber was not given its snapshot")
		}
		return c
	}
	// The stalled one's snapshot no longer describes the terminal: the next is another.
	moves := 0
	moveOn := func(t *testing.T, ty *Typist, f *follower) {
		moves++
		run(t, ty, f, fmt.Sprintf("echo on$((%d))on", moves), fmt.Sprintf("on%don", moves))
	}
	drawn := func(t *testing.T, c net.Conn) {
		if !firstFrame(t, c, writeTimeout/2) {
			t.Error("the typist was not given its snapshot")
		}
	}
	oneATerminal := Limits{Snapshots: 4 << 20, GuestSnapshots: 4 << 20}

	t.Run("a stalled viewer goes before a stalled typist", func(t *testing.T) {
		h, id, ty, f := start(t, Limits{Snapshots: 16 << 20})
		second := stall(t, hello(t, h.cfg.Socket, roleView, h.create(termID()).ID))
		typist := stall(t, hello(t, h.cfg.Socket, roleType, id))
		moveOn(t, ty, f)
		viewer := stall(t, hello(t, h.cfg.Socket, roleView, id))
		moveOn(t, ty, f)
		// wait-ok: the case is of two that have both been stalled for longer than StallWait
		time.Sleep(stallWait + stallWait/2)
		drawn(t, hello(t, h.cfg.Socket, roleType, id))
		if !ended(viewer, 5*time.Second) {
			t.Error("the stalled viewer kept its place")
		}
		if ended(second, 100*time.Millisecond) {
			t.Error("another terminal's viewer was ended for room it did not hold")
		}
		if ended(typist, 100*time.Millisecond) {
			t.Error("the stalled typist was ended, and the viewer's room was enough")
		}
	})
	t.Run("one stalled in another terminal", func(t *testing.T) {
		h, id, _, _ := start(t, Limits{Snapshots: 2 << 20})
		viewer := stall(t, hello(t, h.cfg.Socket, roleView, id))
		drawn(t, hello(t, h.cfg.Socket, roleType, h.create(termID()).ID))
		if !ended(viewer, 5*time.Second) {
			t.Error("the stalled viewer kept its place")
		}
	})
	t.Run("a viewer has nobody ended", func(t *testing.T) {
		h, id, ty, f := start(t, oneATerminal)
		viewer := stall(t, hello(t, h.cfg.Socket, roleView, id))
		moveOn(t, ty, f)
		if firstFrame(t, hello(t, h.cfg.Socket, roleView, id), 3*time.Second) {
			t.Error("there was room for the second viewer: the test shows nothing")
		}
		if ended(viewer, 100*time.Millisecond) {
			t.Error("the stalled viewer was ended for another")
		}
	})
	t.Run("one that reads slowly is left to finish", func(t *testing.T) {
		h, id, ty, f := start(t, oneATerminal)
		slow := stall(t, hello(t, h.cfg.Socket, roleView, id))
		moveOn(t, ty, f)
		hello(t, h.cfg.Socket, roleType, id)
		for from := time.Now(); time.Since(from) < 3*time.Second; time.Sleep(50 * time.Millisecond) {
			_ = slow.SetReadDeadline(time.Now().Add(10 * time.Second))
			if _, _, err := readFrame(slow); err != nil {
				t.Fatalf("after %v: %v", time.Since(from), err)
			}
		}
		if held := snapshotsHeld(t, h); held == 0 {
			t.Error("the slow viewer has it all already: the test shows nothing")
		}
	})
	t.Run("a guest who types has nobody of the owner's ended", func(t *testing.T) {
		h, id, ty, f := start(t, oneATerminal)
		owners := stall(t, hello(t, h.cfg.Socket, roleView, id))
		guests := stall(t, guestHello(t, h.cfg.Socket, roleType, id))
		moveOn(t, ty, f)
		drawn(t, guestHello(t, h.cfg.Socket, roleType, id))
		if !ended(guests, 5*time.Second) {
			t.Error("the stalled guest kept its place")
		}
		if ended(owners, 100*time.Millisecond) {
			t.Error("the owner's was ended for a guest")
		}
	})
	t.Run("one whose shell has exited keeps the last screen", func(t *testing.T) {
		h, id, ty, f := start(t, Limits{Snapshots: 2 << 20})
		stalled := stall(t, hello(t, h.cfg.Socket, roleType, id))
		if err := ty.Input([]byte("exit\n")); err != nil {
			t.Fatal(err)
		}
		<-f.done
		if firstFrame(t, hello(t, h.cfg.Socket, roleType, h.create(termID()).ID), 3*stallWait) {
			t.Error("there was room for the other terminal's: the test shows nothing")
		}
		if _, exited := shownAtExit(t, stalled); !exited {
			t.Error("the last screen of a shell that exited was taken from a subscriber that was being sent it")
		}
	})
}
