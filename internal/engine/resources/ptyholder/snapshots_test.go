// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"encoding/json"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// A guest who can type decides how large a shared terminal's snapshots are, and attachments
// that take none of theirs keep them in the holder. Eight of one terminal's, each of a
// snapshot larger than the holder's whole bound, cost one snapshot between them, and another
// terminal's attachment is drawn at once all the same.
func TestOneTerminalsSnapshotsKeepNoOtherWaiting(t *testing.T) {
	const pad = 3 << 20
	lim := Limits{Snapshots: 2 << 20}
	h := startHolder(t, func(tc *testConfig) { tc.Limits, tc.SnapshotPad = lim, pad })
	big := h.create(termID()).ID
	ty, f := h.typist(big)
	run(t, ty, f, `echo up$((1))`, "up1")
	// Eight attachments of it, typists' and viewers', that take nothing after their first frame.
	var stalled []net.Conn
	for i := range 8 {
		role := roleType
		if i%2 == 1 {
			role = roleView
		}
		stalled = append(stalled, hello(t, h.cfg.Socket, role, big))
	}
	// Their snapshots are made, or refused, before the other terminal is attached to.
	time.Sleep(500 * time.Millisecond)
	other := h.create(termID()).ID
	_, of := h.typist(other)
	soon(t, "another terminal's attachment to be given its snapshot", func() bool { return of.snapshots() == 1 })
	for i, c := range stalled {
		_ = c.SetReadDeadline(time.Now().Add(10 * time.Second))
		if typ, _, err := readFrame(c); err != nil || typ != msgSnap {
			t.Fatalf("attachment %d of the large terminal was not given its snapshot: type %d, %v", i, typ, err)
		}
	}
	st, err := h.c.Stats(ctx(t))
	if err != nil {
		t.Fatal(err)
	}
	if st.Snapshots > pad+(64<<10) {
		t.Errorf("eight attachments owed a snapshot at one moment hold %d bytes of snapshots: more than one (%d)", st.Snapshots, pad)
	}
	if st, _ := h.c.Stats(ctx(t)); st.SnapshotsPeak > 2*lim.Snapshots {
		t.Errorf("snapshots on their way: %d at most, past twice the bound %d", st.SnapshotsPeak, lim.Snapshots)
	}
}

// Attaching costs the holder a snapshot. One who attaches and leaves again in a loop, while the
// program keeps changing the screen, has one made no more often than a share of the time it
// takes to make: the holder's time is not theirs to take.
func TestAttachingInALoopBuysNoEndOfSnapshots(t *testing.T) {
	const making = 20 * time.Millisecond
	var made atomic.Int64
	h, _ := serveHere(t, func(cfg *Config) {
		cfg.NewScreen = func(cols, rows uint16) (Screen, error) {
			return &hooked{standIn: newStandIn(cols, rows), snapshot: func() { made.Add(1); time.Sleep(making) }}, nil
		}
	})
	id := h.create(termID()).ID
	ty, f := h.typist(id)
	run(t, ty, f, `while :; do echo tick; sleep 0.005; done & echo loop$((1))`, "loop1")
	before := made.Load()
	const spell = 2 * time.Second
	var wg sync.WaitGroup
	var attached atomic.Int64
	end := time.Now().Add(spell)
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for time.Now().Before(end) {
				g, err := h.c.Type(ctx(t), id)
				if err != nil {
					continue
				}
				_ = g.SetReadDeadline(time.Now().Add(5 * time.Second))
				if ev, err := g.Next(); err == nil && ev.Kind == EventSnapshot {
					attached.Add(1)
				}
				_ = g.Close()
			}
		}()
	}
	wg.Wait()
	n := made.Load() - before
	most := int64(spell/((composeShare+1)*making)) + 4
	t.Logf("%d attaches, %d snapshots made in %v", attached.Load(), n, spell)
	if attached.Load() < 8 {
		t.Fatalf("only %d attaches were given a snapshot: the test shows nothing", attached.Load())
	}
	if n > most {
		t.Errorf("%d snapshots were made in %v for attaches in a loop: more than %d", n, spell, most)
	}
}

// guestHello attaches as the engine does for a guest's attachment: the hello says whose it is.
func guestHello(t *testing.T, sock, role, id string) net.Conn {
	t.Helper()
	c, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	if _, err := c.Write(jsonFrame(msgHello, map[string]any{"v": Version, "role": role, "id": id, "guest": true})); err != nil {
		t.Fatal(err)
	}
	return c
}

// firstFrame reads a stalled attachment's first frame, the header of its snapshot, and then
// nothing more: the rest of the snapshot stays on its way.
func firstFrame(t *testing.T, c net.Conn, wait time.Duration) bool {
	t.Helper()
	_ = c.SetReadDeadline(time.Now().Add(wait))
	typ, _, err := readFrame(c)
	return err == nil && typ == msgSnap
}

func snapshotsHeld(t *testing.T, h *holderProc) int64 {
	t.Helper()
	st, err := h.c.Stats(ctx(t))
	if err != nil {
		t.Fatal(err)
	}
	return st.Snapshots
}

// An attachment that falls behind while its snapshot is still on its way is owed another, and
// the shell's exit makes it its last one. The snapshot it was being sent is let go all the
// same: the holder's account of what it holds comes back to nothing once everybody has gone.
// An account that kept it would reach the bound after a few exits, and no terminal would be
// drawn again.
func TestASnapshotOnItsWayAtTheShellsExitIsLetGo(t *testing.T) {
	const pad = 4 << 20
	h := startHolder(t, func(tc *testConfig) { tc.SnapshotPad = pad })
	id := h.create(termID()).ID
	ty, f := h.typist(id)
	run(t, ty, f, `echo up$((1))`, "up1")
	stalled := hello(t, h.cfg.Socket, roleView, id)
	if !firstFrame(t, stalled, 10*time.Second) {
		t.Fatal("the stalled viewer was not given its snapshot")
	}
	// More output than may wait for one subscriber: the viewer falls behind, its snapshot
	// still on its way.
	// The stand-in's snapshot carries no text: what came by snapshot is known by its count.
	from, _ := f.state()
	if err := ty.Input([]byte("head -c 3000000 /dev/zero | tr '\\0' x; echo; echo flooded$((2))\n")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the flood", func() bool { n, _ := f.state(); return n >= from+3000000 })
	if err := ty.Input([]byte("exit\n")); err != nil {
		t.Fatal(err)
	}
	select {
	case <-f.done:
	case <-time.After(20 * time.Second):
		t.Fatal("the shell did not exit")
	}
	_ = stalled.Close()
	_ = ty.Close()
	deadline := time.Now().Add(15 * time.Second)
	for n := snapshotsHeld(t, h); n != 0; n = snapshotsHeld(t, h) {
		if time.Now().After(deadline) {
			t.Fatalf("every attachment has gone, and the holder still counts %d bytes of snapshots", n)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// A guest's viewer takes its snapshot of a shared terminal as slowly as it may. The owner
// types, so that snapshot no longer describes the terminal, and opens it again: the owner's
// new attachment is drawn at once. What only a guest still holds is never the owner's to wait
// for.
func TestAGuestsSlowSnapshotKeepsNoOwnersNextOneWaiting(t *testing.T) {
	const pad = 3 << 19
	lim := Limits{Snapshots: 4 << 20}
	h := startHolder(t, func(tc *testConfig) { tc.Limits, tc.SnapshotPad = lim, pad })
	id := h.create(termID()).ID
	ty, f := h.typist(id)
	run(t, ty, f, `echo up$((1))`, "up1")
	g := guestHello(t, h.cfg.Socket, roleView, id)
	if !firstFrame(t, g, 10*time.Second) {
		t.Fatal("the guest's viewer was not given its snapshot")
	}
	run(t, ty, f, `echo typed$((2))`, "typed2")
	again, err := h.c.Type(ctx(t), id)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = again.Close() })
	fa := follow(&again.View)
	soon(t, "the owner's new attachment to be given its snapshot", func() bool { return fa.snapshots() == 1 })
}

// Guests of several shared terminals take their snapshots as slowly as they may, as many as
// the holder lets through. The owner's new terminal is drawn at once all the same.
func TestGuestsCannotKeepTheOwnersNewTerminalFromItsFirstSnapshot(t *testing.T) {
	const pad = 3 << 19
	lim := Limits{Snapshots: 4 << 20}
	h := startHolder(t, func(tc *testConfig) { tc.Limits, tc.SnapshotPad = lim, pad })
	for range 5 {
		id := h.create(termID()).ID
		g := guestHello(t, h.cfg.Socket, roleView, id)
		// As many as are given theirs: the rest wait, and hold nothing.
		firstFrame(t, g, time.Second)
	}
	id := h.create(termID()).ID
	ty, err := h.c.Type(ctx(t), id)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ty.Close() })
	f := follow(&ty.View)
	soon(t, "the owner's new terminal to be given its first snapshot", func() bool { return f.snapshots() == 1 })
}

// Attachments of the owner's and of guests', typists and viewers, that read or take nothing,
// come and go in any order while the terminals' programs flood and exit. Once all of them have
// gone, the holder counts no snapshot.
func TestSnapshotsAreAllLetGoWhenEverybodyHasGone(t *testing.T) {
	const pad = 1 << 19
	lim := Limits{Snapshots: 4 << 20}
	h := startHolder(t, func(tc *testConfig) { tc.Limits, tc.SnapshotPad = lim, pad })
	seed := uint64(time.Now().UnixNano())
	t.Logf("seed %d", seed)
	rng := rand.New(rand.NewPCG(seed, seed))
	type terminal struct {
		id string
		ty *Typist
	}
	open := func() *terminal {
		id := h.create(termID()).ID
		ty, _ := h.typist(id)
		return &terminal{id: id, ty: ty}
	}
	terms := []*terminal{open(), open(), open()}
	var conns []net.Conn
	for range 60 {
		tm := terms[rng.IntN(len(terms))]
		switch rng.IntN(6) {
		case 0, 1:
			role := []string{roleType, roleView}[rng.IntN(2)]
			var c net.Conn
			if rng.IntN(2) == 0 {
				c = guestHello(t, h.cfg.Socket, role, tm.id)
			} else {
				c = hello(t, h.cfg.Socket, role, tm.id)
			}
			if rng.IntN(2) == 0 {
				go func() { _, _ = io.Copy(io.Discard, c) }()
			}
			conns = append(conns, c)
		case 2:
			_ = tm.ty.Input([]byte(fmt.Sprintf("head -c %d /dev/zero | tr '\\0' x; echo\n", 1+rng.IntN(3<<20))))
		case 3:
			_ = tm.ty.Input([]byte("echo $RANDOM\n"))
		case 4:
			if len(conns) > 0 {
				i := rng.IntN(len(conns))
				_ = conns[i].Close()
				conns = slices.Delete(conns, i, i+1)
			}
		case 5:
			_ = tm.ty.Input([]byte("exit\n"))
			*tm = *open()
		}
		time.Sleep(time.Duration(rng.IntN(100)) * time.Millisecond)
	}
	for _, c := range conns {
		_ = c.Close()
	}
	for _, tm := range terms {
		_ = tm.ty.Input([]byte("exit\n"))
	}
	deadline := time.Now().Add(40 * time.Second)
	for n := snapshotsHeld(t, h); n != 0; n = snapshotsHeld(t, h) {
		if time.Now().After(deadline) {
			t.Fatalf("every attachment has gone, and the holder still counts %d bytes of snapshots (seed %d)", n, seed)
		}
		time.Sleep(50 * time.Millisecond)
	}
	st, err := h.c.Stats(ctx(t))
	if err != nil {
		t.Fatal(err)
	}
	if most := 2*lim.Snapshots + 2*(lim.Snapshots/4); st.SnapshotsPeak > most {
		t.Errorf("snapshots on their way: %d at most, past twice the owner's and twice the guests' bound, %d (seed %d)", st.SnapshotsPeak, most, seed)
	}
}

// shownAtExit reads all a stalled subscription was sent, to its exit, and says how much of
// the shell's output it accounts for: the last snapshot's offset and the output after it.
func shownAtExit(t *testing.T, c net.Conn) (shown uint64, exited bool) {
	t.Helper()
	_ = c.SetReadDeadline(time.Now().Add(30 * time.Second))
	for {
		typ, body, err := readFrame(c)
		if err != nil {
			return shown, false
		}
		switch typ {
		case msgSnap:
			var m snapMsg
			if err := json.Unmarshal(body, &m); err != nil {
				t.Fatal(err)
			}
			shown = m.Offset
		case msgOutput:
			shown += uint64(len(body))
		case msgExit:
			return shown, true
		}
	}
}

// The owner's tab takes a large snapshot slowly, and the shell prints more than may wait for
// it, and exits. What the tab is sent ends with the shell's last output and then the exit:
// an exit is never sent to a subscriber that is owed the screen, room or none.
func TestTheLastScreenIsNeverLostAtTheShellsExit(t *testing.T) {
	for _, tc := range []struct {
		name string
		lim  Limits
	}{
		{"room", Limits{}},
		{"the owner's room full", Limits{Snapshots: 2 << 20}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const pad = 3 << 20
			h := startHolder(t, func(c *testConfig) { c.Limits, c.SnapshotPad = tc.lim, pad })
			id := h.create(termID()).ID
			ty, f := h.typist(id)
			run(t, ty, f, `echo up$((1))`, "up1")
			slow := hello(t, h.cfg.Socket, roleType, id)
			if !firstFrame(t, slow, 10*time.Second) {
				t.Fatal("the slow tab was not given its snapshot")
			}
			if err := ty.Input([]byte("head -c 3000000 /dev/zero | tr '\\0' x; echo; echo last$((5)); exit\n")); err != nil {
				t.Fatal(err)
			}
			select {
			case <-f.done:
			case <-time.After(30 * time.Second):
				t.Fatal("the shell did not exit")
			}
			shown, exited := shownAtExit(t, slow)
			total := h.status(id).Output
			if !exited || shown != total {
				t.Fatalf("the slow tab was sent the exit %v, with %d of the shell's %d bytes accounted for", exited, shown, total)
			}
		})
	}
}

// A holder from before guests' snapshots were kept apart counts a guest's as the owner's. A
// guest's snapshot is then read whole, at the engine's pace, and one too large for that ends
// the guest's subscription; the owner's are streamed as ever. A holder that keeps guests
// apart has guests' streamed too.
func TestAGuestsSnapshotFromAHolderThatMixesGuestsIsReadWhole(t *testing.T) {
	for _, tc := range []struct {
		name  string
		mixed bool
		pad   int
		guest string
	}{
		{"mixed, large", true, 3 * GuestWhole / 2, "refused"},
		{"mixed, small", true, 64 << 10, "whole"},
		{"apart, large", false, 3 * GuestWhole / 2, "streamed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := startHolder(t, func(c *testConfig) { c.SnapshotPad, c.MixedGuests = tc.pad, tc.mixed })
			p := &Provider{Client: h.c}
			id := h.create(termID()).ID
			first := func(guest bool) (Event, error) {
				v, err := p.View(ctx(t), id, guest)
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = v.Close() })
				v.Pieces()
				_ = v.SetReadDeadline(time.Now().Add(10 * time.Second))
				return v.Next()
			}
			if ev, err := first(false); err != nil || ev.Kind != EventSnapshot || len(ev.Data) != 0 || ev.Size < tc.pad {
				t.Fatalf("the owner's snapshot: %v, %d of %d bytes with its header", err, len(ev.Data), ev.Size)
			}
			ev, err := first(true)
			got := "streamed"
			switch {
			case err != nil:
				got = "refused"
			case ev.Kind != EventSnapshot:
				got = fmt.Sprintf("an event of kind %d", ev.Kind)
			case len(ev.Data) == ev.Size:
				got = "whole"
			}
			if got != tc.guest {
				t.Fatalf("a guest's snapshot of %d bytes was %s, not %s (%v)", ev.Size, got, tc.guest, err)
			}
		})
	}
}
