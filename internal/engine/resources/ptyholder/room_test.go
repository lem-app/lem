// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"fmt"
	"net"
	"strings"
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
	h := realHolder(t, func(tc *testConfig) { tc.Limits = lim })
	type terminal struct {
		id string
		ty *Typist
		f  *follower
	}
	var all []terminal
	for range 12 {
		id, ty, f := h.painted(120, 60)
		all = append(all, terminal{id, ty, f})
	}
	peak := func() int64 {
		st, err := h.c.Stats(ctx(t))
		if err != nil {
			t.Fatal(err)
		}
		return st.SnapshotsPeak
	}
	var conns []net.Conn
	// Each is given its own, where there is room, before its terminal moves on.
	crowd := func(attach func(t *testing.T, sock, role, id string) net.Conn) (held int64) {
		before := snapshotsHeld(t, h)
		for i := range 4 {
			for _, o := range all {
				c := attach(t, h.cfg.Socket, roleView, o.id)
				firstFrame(t, c, 300*time.Millisecond)
				conns = append(conns, c)
				run(t, o.ty, o.f, fmt.Sprintf("echo on$((%d))on", i), fmt.Sprintf("on%don", i))
			}
		}
		return snapshotsHeld(t, h) - before
	}
	owners := crowd(hello)
	t.Logf("48 stalled of the owner's hold %d, bound %d", owners, lim.Snapshots)
	if owners <= lim.Snapshots || peak() > 2*lim.Snapshots {
		t.Errorf("the owner's held %d, at most %d: past the bound %d, and never past twice it, is what was to be seen", owners, peak(), lim.Snapshots)
	}
	guests := crowd(guestHello)
	t.Logf("48 stalled guests hold %d, bound %d", guests, lim.GuestSnapshots)
	if guests <= lim.GuestSnapshots || peak() > 2*lim.Snapshots+2*lim.GuestSnapshots {
		t.Errorf("guests held %d, all at most %d: the owner's took their room, or they passed twice their bound %d", guests, peak(), lim.GuestSnapshots)
	}
	for _, c := range conns {
		_ = c.Close()
	}
	for _, o := range all {
		_ = o.ty.Close()
	}
	waitFor(t, "every byte to be given back", func() bool { return snapshotsHeld(t, h) == 0 })
}

// Attachments of one terminal take nothing, each of a snapshot of its own, as the terminal has
// moved on between them. Another terminal is drawn at once all the same, at the size of the
// first's: one terminal's crowd has no more of the room than its first and a part.
func TestOneTerminalsCrowdKeepsNoOtherWaiting(t *testing.T) {
	small := Limits{Snapshots: 2 << 20, GuestSnapshots: 2 << 20, ViewerSnapshotGap: time.Millisecond}
	scant := small
	scant.GuestSnapshots = 900 << 10
	for _, c := range []struct {
		name       string
		attach     func(t *testing.T, sock, role, id string) net.Conn
		n          int
		lim        Limits
		cols, rows uint16
		wait       time.Duration
	}{
		{"the owner's", hello, 12, small, 300, 120, 500 * time.Millisecond},
		{"guests'", guestHello, 12, small, 300, 120, 500 * time.Millisecond},
		{"one guest's two", guestHello, 2, scant, 300, 120, 500 * time.Millisecond},
		{"guests' at the holder's own limits", guestHello, 13, Limits{}, 600, 500, 2 * time.Second},
	} {
		t.Run(c.name, func(t *testing.T) {
			h := realHolder(t, func(tc *testConfig) { tc.Limits = c.lim })
			id, ty, f := h.painted(c.cols, c.rows)
			other, _, _ := h.painted(c.cols, c.rows)
			for i := range c.n {
				firstFrame(t, c.attach(t, h.cfg.Socket, roleType, id), c.wait)
				run(t, ty, f, fmt.Sprintf("echo on$((%d))on", i), fmt.Sprintf("on%don", i))
			}
			from := time.Now()
			if !firstFrame(t, c.attach(t, h.cfg.Socket, roleType, other), 10*time.Second) {
				t.Fatalf("the stalled of one terminal hold %d, and another terminal is not drawn", snapshotsHeld(t, h))
			}
			t.Logf("the stalled of one terminal hold %d; another is drawn after %v", snapshotsHeld(t, h), time.Since(from))
		})
	}
}

// painted is a terminal with no two cells of one colour side by side: its screen alone is
// described in some 20 bytes a cell, more than a connection takes unread.
func (h *holderProc) painted(cols, rows uint16) (id string, ty *Typist, f *follower) {
	h.t.Helper()
	id = termID()
	if _, _, err := h.c.Create(ctx(h.t), id, "", cols, rows); err != nil {
		h.t.Fatal(err)
	}
	ty, f = h.typist(id)
	paint := h.script("paint.sh", `awk -v R="$1" -v C="$2" 'BEGIN { for (r = 1; r < R; r++) { for (c = 1; c < C; c++) printf "\033[38;2;%d;%d;%dm#", 100 + r % 9, 100 + c % 9, 100 + (r + c) % 9; printf "\n" } }'`)
	run(h.t, ty, f, fmt.Sprintf("%s %d %d; echo painted$((1))", paint, rows, cols), "painted1")
	return id, ty, f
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
	h := realHolder(t, func(tc *testConfig) {
		tc.Limits = Limits{Snapshots: 3 << 19, ViewerSnapshotGap: time.Millisecond}
	})
	id, ty, f := h.painted(80, 60)
	h.settled(id, h.status(id).Output+flood(t, ty, 20000), f)
	run(t, ty, f, "sh "+h.root+"/home/paint.sh 60 80; echo again$((1))", "again1")
	waitFor(t, "the typist's history", f.owesNothing)
	whole := hello(t, h.cfg.Socket, roleView, id)
	if !firstFrame(t, whole, 10*time.Second) {
		t.Fatal("no first snapshot")
	}
	held := snapshotsHeld(t, h)
	if held <= 3<<18 {
		t.Fatalf("a whole snapshot takes %d, no more than half the bound: the test shows nothing", held)
	}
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

// A screen large when it was last sent has since been cleared to a prompt: room is asked for at
// the size it has now.
func TestAClearedScreenNeedsLittleRoom(t *testing.T) {
	h := realHolder(t, func(tc *testConfig) {
		tc.Limits = Limits{Snapshots: 1 << 20, ViewerSnapshotGap: time.Millisecond}
	})
	id, ty, f := h.painted(300, 120)
	other, _, _ := h.painted(300, 120)
	if !firstFrame(t, hello(t, h.cfg.Socket, roleView, id), 10*time.Second) {
		t.Fatal("no first snapshot")
	}
	run(t, ty, f, `echo on$((1))`, "on1")
	// Refused, once its size is known: the terminal's last screen is a large one.
	if firstFrame(t, hello(t, h.cfg.Socket, roleView, id), time.Second) {
		t.Fatal("there was room for a painted screen: the test shows nothing")
	}
	if !firstFrame(t, hello(t, h.cfg.Socket, roleView, other), 10*time.Second) {
		t.Fatal("another terminal was not drawn")
	}
	run(t, ty, f, `printf '\033[H\033[2J\033[3J'; echo clear$((1))`, "clear1")
	soonLive(t, h, id, h.come(id))
}

// aloneScreen is a stand-in that can describe its screen without the scrollback, and counts how
// often it was asked to.
type aloneScreen struct {
	*standIn
	text string
	made int
}

func (a *aloneScreen) ComposedScreen() []byte {
	a.made++
	return []byte(a.text)
}

// A whole snapshot took long to make, and another is not to be made for three times as long. Who
// comes meanwhile is drawn the screen at once and has the history when the whole may be made;
// screens rest by what screens take, and one that may have the whole soon waits for it.
func TestTheLiveScreenWaitsForNoWholeOnesRest(t *testing.T) {
	tm, subs := lagTerm(Limits{}, false, false)
	scr := &aloneScreen{standIn: newStandIn(80, 24), text: "a screen"}
	tm.scr = scr
	comes := func(s *sub, rest time.Duration) {
		s.stale, s.synced = true, false
		tm.nextWhole[owners], tm.nextScreen[owners] = time.Now().Add(rest), time.Time{}
	}
	cut := func(s *sub) bool {
		tm.scrMu.Lock()
		defer tm.scrMu.Unlock()
		return tm.cut(s, false)
	}
	s, late := subs[0], subs[1]
	comes(s, time.Hour)
	if !cut(s) || !s.shot.screen {
		t.Fatal("not drawn the screen while the whole may not be made")
	}
	tm.mu.Lock()
	s.letGo()
	kept := time.Now().Add(2 * keptUp)
	if s.wholeDue(kept) {
		t.Error("the whole is due before it may be made: what is live would wait for it")
	}
	tm.nextWhole[owners] = time.Time{}
	if !s.wholeDue(kept) {
		t.Error("the whole may be made, and is not due")
	}
	tm.mu.Unlock()

	comes(late, time.Hour)
	tm.nextScreen[owners] = time.Now().Add(time.Hour)
	if cut(late) {
		t.Error("a screen was made though the last screen's rest is not over")
	}
	comes(late, keptUp/2)
	if cut(late) && late.shot.screen {
		t.Error("drawn twice, for a whole one that was to come as soon")
	}
	if scr.made != 1 {
		t.Errorf("the screen was made %d times", scr.made)
	}
}

// One that is live with the screen alone is owed the whole only once it may be made for it: a
// guest is made one a second, and viewers one in ViewerSnapshotGap between them.
func TestTheWholeIsOwedOnlyWhenItMayBeMade(t *testing.T) {
	const gap = 500 * time.Millisecond
	for _, c := range []struct {
		name        string
		view, guest bool
		// Since it was sent its screen, and since a viewer of its class was last made one.
		sent, viewer time.Duration
		want         bool
	}{
		{"a typist", false, false, keptUp, 0, true},
		{"a guest within its second", false, true, guestResyncGap - time.Millisecond, time.Hour, false},
		{"a guest after its second", false, true, guestResyncGap, 0, true},
		{"a viewer soon after another", true, false, keptUp, gap - time.Millisecond, false},
		{"a viewer long after another", true, false, keptUp, gap, true},
	} {
		tm, subs := lagTerm(Limits{ViewerSnapshotGap: gap}, c.view)
		s, now := subs[0], time.Now()
		s.guest, s.screenOnly, s.lastSnap = c.guest, true, now.Add(-c.sent)
		tm.viewSnap[s.class()] = now.Add(-c.viewer)
		if got := s.wholeDue(now); got != c.want {
			t.Errorf("%s: owed the whole %v", c.name, got)
		}
	}
}

// The size of a screen there was no room for is known while the screen is as it was: it is not
// made again to be refused again. Once the terminal has another size it is.
func TestAScreensSizeIsKnownWhileItStands(t *testing.T) {
	tm, subs := lagTerm(Limits{Snapshots: 8000}, false)
	s, scr := subs[0], &aloneScreen{standIn: newStandIn(80, 24), text: strings.Repeat("x", 5000)}
	tm.scr, tm.cols, tm.rows = scr, 80, 24
	tm.shots[owners].wholes, tm.srv.snapAll[owners] = 7000, 15000
	s.stale = true
	cut := func() bool {
		tm.scrMu.Lock()
		defer tm.scrMu.Unlock()
		tm.nextScreen = [2]time.Time{}
		return tm.cut(s, false)
	}
	for range 3 {
		if cut() {
			t.Fatal("a screen was given past the room there is")
		}
	}
	if scr.made != 1 {
		t.Errorf("a screen that stood still was made %d times to be refused", scr.made)
	}
	for _, size := range [][2]uint16{{40, 24}, {40, 12}} {
		scr.text, tm.cols, tm.rows = "x", size[0], size[1]
		if !cut() {
			t.Fatalf("at %dx%d a small screen was asked room for at the size it had before", size[0], size[1])
		}
		tm.mu.Lock()
		s.letGo()
		s.stale, tm.last = true, nil
		tm.screenSize = 5000
		tm.mu.Unlock()
	}
}

// Terminals that each have a first snapshot and an eighth of the bound in screens on their way
// leave a newcomer its first until twice the bound is full of theirs, and not after.
func TestTheEighthsOfManyTerminalsAddUp(t *testing.T) {
	srv := &Server{lim: Limits{Snapshots: 800}.withDefaults()}
	crowd := func() bool {
		tm := &term{srv: srv}
		return srv.admit(tm, owners, 20, false, false) && srv.admit(tm, owners, 100, false, true)
	}
	newcomer := func() bool { return srv.room(&term{srv: srv}, owners, 50) }
	for n := range 12 {
		if !crowd() || !newcomer() {
			t.Fatalf("with %d terminals' firsts and screens on their way, %d in all, a newcomer has no room for its first", n+1, srv.snapAll[owners])
		}
	}
	if !crowd() || newcomer() {
		t.Errorf("13 terminals hold %d of twice 800, and there was room for 50 more", srv.snapAll[owners])
	}
}

// What a snapshot took of its kind's room it gives back to that kind: when it is made, for the
// guess it was let through at, and when its last subscriber has let go of it.
func TestASnapshotGivesBackWhatItTook(t *testing.T) {
	for _, screen := range []bool{true, false} {
		tm, subs := lagTerm(Limits{}, false)
		s := subs[0]
		tm.scr = &aloneScreen{standIn: newStandIn(80, 24), text: "a screen"}
		s.stale, s.synced = true, screen
		tm.scrMu.Lock()
		given := tm.cut(s, false)
		tm.scrMu.Unlock()
		if !given || s.shot == nil || s.shot.screen != screen {
			t.Fatalf("screen %v: not given", screen)
		}
		var want held
		want.add(s.shot.size, screen)
		if got := tm.shots[owners]; got != want {
			t.Errorf("screen %v: with it on its way the terminal holds %+v, not %+v", screen, got, want)
		}
		tm.mu.Lock()
		s.letGo()
		tm.mu.Unlock()
		if got := tm.shots[owners]; got != (held{}) {
			t.Errorf("screen %v: let go of, the terminal still holds %+v", screen, got)
		}
	}
}

// What a terminal may have, by what it and all terminals have already: its first passes the
// bound of 800, and so do small screens, a hundred of them in all; the rest is as it always was.
func TestWhatATerminalMayTakePastTheBound(t *testing.T) {
	for _, c := range []struct {
		name   string
		has    held
		others int64
		n      int64
		screen bool
		want   bool
	}{
		{"a first whole one", held{}, 1000, 600, false, true},
		{"a first screen, a large one", held{}, 1000, 600, true, true},
		{"a first past twice the bound", held{}, 1000, 601, false, false},
		{"a whole one beside small screens", held{screens: 100}, 900, 600, false, true},
		{"a whole one beside a large screen", held{screens: 101}, 900, 200, false, false},
		{"a small screen beside a whole one", held{wholes: 700}, 700, 100, true, true},
		{"a small screen past twice the bound", held{wholes: 700}, 801, 100, true, false},
		{"a large screen beside a whole one", held{wholes: 700}, 700, 101, true, false},
		{"one small screen too many", held{wholes: 700, screens: 60}, 700, 41, true, false},
		{"a second whole one within the bound", held{wholes: 200}, 400, 200, false, true},
		{"a second whole one, past half the bound", held{wholes: 200, screens: 1}, 0, 200, false, false},
	} {
		tm, _ := lagTerm(Limits{Snapshots: 800})
		tm.shots[owners] = c.has
		tm.srv.snapAll[owners] = c.others + c.has.wholes + c.has.screens
		if got := tm.srv.admit(tm, owners, c.n, false, c.screen); got != c.want {
			t.Errorf("%s: let through %v", c.name, got)
		}
	}
}
