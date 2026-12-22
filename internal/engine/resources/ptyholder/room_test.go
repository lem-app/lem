// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"fmt"
	"net"
	"testing"
	"time"
)

// A whole snapshot of a terminal with flood's 20000 lines behind it is over a megabyte, and a
// terminal's part of this room is two: there is room for one of them.
var roomForOne = Limits{Snapshots: 4 << 20, GuestSnapshots: 4 << 20, ViewerSnapshotGap: time.Millisecond}

// filled is a holder with a terminal that has scrollback, and a typist that has all of it.
func filled(t *testing.T, lim Limits) (h *holderProc, id string, ty *Typist, f *follower) {
	t.Helper()
	h = realHolder(t, func(tc *testConfig) { tc.Limits = lim })
	id = termID()
	h.create(id)
	ty, f = h.typist(id)
	h.settled(id, flood(t, ty, 20000), f)
	waitFor(t, "the typist's history", f.owesNothing)
	return h, id, ty, f
}

// stall is a subscriber that takes nothing of the whole snapshot it was given.
func (h *holderProc) stall(role, id string) *View {
	h.t.Helper()
	held := snapshotsHeld(h.t, h)
	var v *View
	if role == roleType {
		ty, err := h.c.Type(ctx(h.t), id)
		if err != nil {
			h.t.Fatal(err)
		}
		v = &ty.View
	} else {
		var err error
		if v, err = h.c.View(ctx(h.t), id); err != nil {
			h.t.Fatal(err)
		}
	}
	h.t.Cleanup(func() { _ = v.Close() })
	waitFor(h.t, "the stalled subscriber to hold a whole snapshot", func() bool { return snapshotsHeld(h.t, h) > held+1<<20 })
	return v
}

// A subscriber takes nothing of the whole snapshot it holds, and there is no room for another.
// A typist beside it, who fell behind or has just come, is drawn the screen and sent what the
// program writes all the same. The stalled one is still attached: it has all of its snapshot
// once it reads, and the typist then has the scrollback too.
func TestTheLiveScreenWaitsForNoOnesHistory(t *testing.T) {
	for _, stalled := range []string{roleView, roleType} {
		t.Run("fell behind, beside a stalled "+stalled, func(t *testing.T) {
			h, id, ty, f := filled(t, roomForOne)
			v := h.stall(stalled, id)
			f.rest.Store(int64(50 * time.Millisecond))
			want := h.status(id).Output + flood(t, ty, 20000)
			waitFor(t, "the second flood", func() bool { return h.status(id).Output >= want })
			f.rest.Store(0)
			live(t, h, id, ty, f, v)
		})
		t.Run("just come, beside a stalled "+stalled, func(t *testing.T) {
			h, id, ty, f := filled(t, roomForOne)
			v := h.stall(stalled, id)
			run(t, ty, f, `echo on$((1))`, "on1")
			ty, err := h.c.Type(ctx(t), id)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = ty.Close() })
			live(t, h, id, ty, follow(&ty.View), v)
		})
	}
}

// live checks that ty, followed by f, has the screen and what is written next though v holds
// all the room for history, and that both have everything once v reads.
func live(t *testing.T, h *holderProc, id string, ty *Typist, f *follower, v *View) {
	t.Helper()
	from := time.Now()
	soonLive(t, h, id, f)
	drawn := f.snapshots()
	// Longer than a subscriber sent the screen alone keeps up before the whole is due.
	for i := range 5 {
		run(t, ty, f, fmt.Sprintf("sleep 0.1; echo live$((%d))live", i), fmt.Sprintf("live%dlive", i))
	}
	if took := time.Since(from); took > writeTimeout/2 {
		t.Errorf("the typist had the screen and five lines after %v", took)
	}
	if n := f.snapshots() - drawn; n != 0 {
		t.Errorf("the typist, live and owed only the history there was no room for, was drawn %d times more", n)
	}
	if f.owesNothing() || snapshotsHeld(t, h) < 1<<20 {
		t.Error("there was room for the history: the test shows nothing")
	}
	fv := follow(v)
	waitFor(t, "both to have the same whole terminal", func() bool {
		n, a := f.state()
		m, b := fv.state()
		return n == m && a == b && n == h.status(id).Output && f.owesNothing() && fv.owesNothing()
	})
}

func soonLive(t *testing.T, h *holderProc, id string, f *follower) {
	t.Helper()
	deadline := time.Now().Add(writeTimeout / 2)
	for c, _ := f.state(); c == 0 || c < h.status(id).Output; c, _ = f.state() {
		if time.Now().After(deadline) {
			t.Fatalf("the typist has %d bytes of %d, and no more comes", c, h.status(id).Output)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// Four that take nothing share one snapshot with one that reads. None of them is ended for a
// typist there is no room for, who is live without.
func TestThoseThatShareASnapshotAreAllKept(t *testing.T) {
	h, id, ty, f := filled(t, roomForOne)
	views := []*View{h.stall(roleView, id)}
	for range 4 {
		v, err := h.c.View(ctx(t), id)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = v.Close() })
		views = append(views, v)
	}
	reader := follow(views[4])
	waitFor(t, "the one that reads to have its history", func() bool { return reader.snapshots() == 1 })
	run(t, ty, f, `echo on$((1))`, "on1")
	late, err := h.c.Type(ctx(t), id)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = late.Close() })
	fl := follow(&late.View)
	soonLive(t, h, id, fl)
	fs := []*follower{f, fl, reader}
	for _, v := range views[:4] {
		fs = append(fs, follow(v))
	}
	h.settled(id, 1, fs...)
	for i, o := range fs {
		waitFor(t, "everyone's history", o.owesNothing)
		if o.err != nil {
			t.Errorf("subscriber %d: %v", i, o.err)
		}
	}
}

// Screens let through past the bound are let through up to twice it and no further, a guest's
// never take the owner's room or the owner's a guest's, and all of it is given back once.
func TestScreensPastTheBoundStayWithinTwiceIt(t *testing.T) {
	lim := Limits{Snapshots: 2 << 20, GuestSnapshots: 2 << 20, ViewerSnapshotGap: time.Millisecond}
	h, id, ty, f := painted(t, lim)
	peak := func() int64 {
		st, err := h.c.Stats(ctx(t))
		if err != nil {
			t.Fatal(err)
		}
		return st.SnapshotsPeak
	}
	var conns []net.Conn
	// Each is given its own, where there is room, before the terminal moves on.
	crowd := func(attach func(t *testing.T, sock, role, id string) net.Conn) (held int64) {
		before := snapshotsHeld(t, h)
		for i := range 10 {
			c := attach(t, h.cfg.Socket, roleView, id)
			firstFrame(t, c, time.Second)
			conns = append(conns, c)
			run(t, ty, f, fmt.Sprintf("echo on$((%d))on", i), fmt.Sprintf("on%don", i))
		}
		return snapshotsHeld(t, h) - before
	}
	owners := crowd(hello)
	t.Logf("10 stalled of the owner's hold %d, bound %d", owners, lim.Snapshots)
	if owners <= lim.Snapshots || peak() > 2*lim.Snapshots {
		t.Errorf("the owner's held %d, at most %d: past the bound %d, and never past twice it, is what was to be seen", owners, peak(), lim.Snapshots)
	}
	guests := crowd(guestHello)
	t.Logf("10 stalled guests hold %d, bound %d", guests, lim.GuestSnapshots)
	if guests <= lim.GuestSnapshots || guests > 2*lim.GuestSnapshots || peak() > 2*lim.Snapshots+2*lim.GuestSnapshots {
		t.Errorf("guests held %d, all at most %d: the owner's took their room, or they passed twice their bound %d", guests, peak(), lim.GuestSnapshots)
	}
	for _, c := range conns {
		_ = c.Close()
	}
	_ = ty.Close()
	waitFor(t, "every byte to be given back", func() bool { return snapshotsHeld(t, h) == 0 })
}

// painted is a holder with a terminal whose every cell has a colour of its own: its screen
// alone is described in some hundreds of kilobytes, more than a connection takes unread.
func painted(t *testing.T, lim Limits) (h *holderProc, id string, ty *Typist, f *follower) {
	t.Helper()
	h = realHolder(t, func(tc *testConfig) { tc.Limits = lim })
	id = termID()
	if _, _, err := h.c.Create(ctx(t), id, "", 300, 120); err != nil {
		t.Fatal(err)
	}
	ty, f = h.typist(id)
	paint := h.script("paint.sh", `awk 'BEGIN { for (r = 0; r < 119; r++) { for (c = 0; c < 299; c++) printf "\033[38;2;%d;%d;%dm#", r, c % 256, (r * c) % 256; printf "\n" } }'`)
	run(t, ty, f, paint+`; echo painted$((1))`, "painted1")
	return h, id, ty, f
}

func (h *holderProc) come(id string) *follower {
	h.t.Helper()
	ty, err := h.c.Type(ctx(h.t), id)
	if err != nil {
		h.t.Fatal(err)
	}
	h.t.Cleanup(func() { _ = ty.Close() })
	return follow(&ty.View)
}

// Twice the bound is nearly full of what others hold: there is no room there for one whole
// snapshot more, and there is for a screen, which is asked room for at its own size.
func TestAScreenNeedsNoMoreRoomThanItsOwn(t *testing.T) {
	h, id, ty, f := filled(t, Limits{Snapshots: 3 << 19, ViewerSnapshotGap: time.Millisecond})
	h.stall(roleView, id)
	other := termID()
	h.create(other)
	oty, of := h.typist(other)
	h.settled(other, flood(t, oty, 20000), of)
	h.stall(roleView, other)
	run(t, ty, f, `echo on$((1))`, "on1")
	soonLive(t, h, id, h.come(id))
}

// A guest holds a whole snapshot of the terminal as it stands, and the owner's have no room for
// it: the owner's typist is drawn the screen, and is not kept trying for the guest's.
func TestAGuestsWholeSnapshotStandsInNoOwnersWay(t *testing.T) {
	h, id, ty, f := filled(t, roomForOne)
	h.stall(roleView, id)
	run(t, ty, f, `echo on$((1))`, "on1")
	h.settled(id, 1, f)
	if !firstFrame(t, guestHello(t, h.cfg.Socket, roleView, id), 10*time.Second) {
		t.Fatal("the guest was not given its snapshot")
	}
	soonLive(t, h, id, h.come(id))
}

// A screen on its way to one that takes nothing is no whole snapshot: the terminal's next whole
// one is still its first, and passes the bound as that does.
func TestAScreenOnItsWayTakesNoWholeOnesPlace(t *testing.T) {
	h, id, ty, f := painted(t, Limits{Snapshots: 2 << 20, ViewerSnapshotGap: time.Millisecond})
	whole := hello(t, h.cfg.Socket, roleView, id)
	if !firstFrame(t, whole, 10*time.Second) {
		t.Fatal("no whole snapshot")
	}
	held := snapshotsHeld(t, h)
	run(t, ty, f, `echo on$((1))`, "on1")
	if !firstFrame(t, hello(t, h.cfg.Socket, roleView, id), 10*time.Second) || snapshotsHeld(t, h) <= held {
		t.Fatal("no screen on its way beside it")
	}
	_ = whole.Close()
	waitFor(t, "the whole one to be let go", func() bool { return snapshotsHeld(t, h) < held })
	run(t, ty, f, `echo on$((2))`, "on2")
	late := h.come(id)
	soonLive(t, h, id, late)
	soon(t, "the typist that came to have its history", late.owesNothing)
}
