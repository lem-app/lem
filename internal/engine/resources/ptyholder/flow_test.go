// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// A typist that sends more input than the terminal has taken room for is refused: the holder
// reads a typist's connection without waiting, and this is all that bounds what it then holds.
func TestInputPastTheWindowIsRefused(t *testing.T) {
	h := startHolder(t, nil)
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	run(t, ty, f, `stty raw -echo; echo armed$((1)); sleep 600`, "armed1")
	c := hello(t, h.cfg.Socket, roleType, id)
	chunk := frame(msgInput, []byte(strings.Repeat("x", 64<<10)))
	for range 3 * InputWindow / (64 << 10) {
		if _, err := c.Write(chunk); err != nil {
			break
		}
	}
	_ = c.SetReadDeadline(time.Now().Add(10 * time.Second))
	for {
		typ, body, err := readFrame(c)
		if err != nil {
			t.Fatalf("three windows of input were taken from a typist that waited for nothing: %v", err)
		}
		if typ == msgErr {
			var e Error
			if json.Unmarshal(body, &e) != nil || e.Code != CodeInvalid {
				t.Errorf("the refusal: %s", body)
			}
			break
		}
	}
}

// Viewers that attach, take their snapshot, leave and attach again do not get a snapshot each
// time: making one holds the lock the program's reader needs. Between them all they are made
// one every ViewerSnapshotGap, and the program and the typist go on beside them.
func TestViewersComingAndGoingDoNotHoldTheTerminal(t *testing.T) {
	const making = 100 * time.Millisecond
	h, _ := serveHere(t, func(cfg *Config) {
		cfg.NewScreen = func(cols, rows uint16) (Screen, error) {
			return &hooked{standIn: newStandIn(cols, rows), snapshot: func() { time.Sleep(making) }}, nil
		}
	})
	gap := Limits{}.withDefaults().ViewerSnapshotGap
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	run(t, ty, f, `echo up$((1))`, "up1")

	// Without ctx's bound: past it each attach fails at once, and sixteen that try again at once leave
	// the terminal no time.
	coming, stop := context.WithCancel(t.Context())
	defer stop()
	var served atomic.Int64
	var wg sync.WaitGroup
	start := time.Now()
	for range 16 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for coming.Err() == nil {
				v, err := h.c.View(coming, id)
				if err != nil {
					continue
				}
				if ev, err := v.Next(); err == nil && ev.Kind == EventSnapshot {
					served.Add(1)
				}
				_ = v.Close()
			}
		}()
	}
	// The typist's keys are answered, and the program's output moves, all the while.
	var worst time.Duration
	for i := range 10 {
		at := time.Now()
		run(t, ty, f, `echo k`+string(rune('a'+i))+`$((1))`, "k"+string(rune('a'+i))+"1")
		worst = max(worst, time.Since(at))
		time.Sleep(100 * time.Millisecond)
	}
	at := time.Now()
	run(t, ty, f, `seq 1 100000; echo seq$((1))`, "seq1")
	flowed := time.Since(at)
	stop()
	wg.Wait()
	took := time.Since(start)
	st, err := h.c.Stats(ctx(t))
	if err != nil {
		t.Fatal(err)
	}
	if most := int64(took/gap) + 2; st.ViewerSnapshots > most {
		t.Errorf("%d snapshots were made for viewers in %v: more than one every %v", st.ViewerSnapshots, took, gap)
	}
	if served.Load() < 16 {
		t.Errorf("only %d viewers were given a snapshot in %v", served.Load(), took)
	}
	if worst > 5*time.Second {
		t.Errorf("a key of the typist's took %v to be answered beside viewers coming and going", worst)
	}
	t.Logf("%d snapshots made for %d attaches in %v; slowest key %v; 600 kB in %v", st.ViewerSnapshots, served.Load(), took, worst, flowed)
}

// A sequence the program has not ended, as long as a screen keeps one, does not keep a new
// subscriber from the terminal as it is: it is given the screen and the sequence so far.
func TestAttachDuringASequenceThatIsKept(t *testing.T) {
	h := startHolder(t, nil)
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	run(t, ty, f, `echo up$((1))`, "up1")
	if err := ty.Input([]byte("printf %0200000d 0; read x\n")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the long line", func() bool { return h.status(id).Output > 200000 })
	v := h.viewer(id)
	total := h.settled(id, 200000, f, v)
	_, fh := f.state()
	if c, hsh := v.state(); c != total || hsh != fh || v.isHeld() || v.snapshots() != 1 {
		t.Errorf("a viewer that came 200 kB into a sequence has %d of %d bytes, hash %x for %x, held %v, %d snapshots",
			c, total, hsh, fh, v.isHeld(), v.snapshots())
	}
}

// A screen that fails while a subscriber is still being sent a snapshot owes that subscriber
// the next one at once, not after the wait between two snapshots.
func TestFaultDuringASnapshotIsFollowedAtOnce(t *testing.T) {
	const gap = 6 * time.Second
	h := startHolder(t, func(tc *testConfig) {
		tc.SnapshotPad = 8 << 20
		tc.Limits.ResyncGap = gap
	})
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	run(t, ty, f, `echo up$((1))`, "up1")
	// A subscriber that takes nothing yet: its snapshot is larger than its connection holds.
	slow, err := h.c.Type(ctx(t), id)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = slow.Close() })
	time.Sleep(500 * time.Millisecond)
	if err := ty.Input([]byte("echo RESTART$((1))SCREEN\n")); err != nil {
		t.Fatal(err)
	}
	soon(t, "the screen to have begun again", func() bool { st, _ := h.c.Stats(ctx(t)); return st.ScreenRestarts == 1 })
	at := time.Now()
	sf := follow(&slow.View)
	waitFor(t, "the snapshot of the screen as it is now", func() bool { return sf.snapshots() >= 1 || sf.failed() != nil })
	if took := time.Since(at); took > gap/2 || sf.failed() != nil {
		t.Errorf("the snapshot after the fault came %v after the one it replaced (%v)", took, sf.failed())
	}
	total := h.settled(id, 1, f, sf)
	_, fh := f.state()
	if c, hsh := sf.state(); c != total || hsh != fh {
		t.Errorf("after it the subscriber has %d of %d bytes, hash %x for %x", c, total, hsh, fh)
	}
}

// What a screen hands on at once may be more than one frame carries: it goes out in several,
// whole and in order.
func TestOutputLargerThanAFrame(t *testing.T) {
	h := startHolder(t, nil)
	id := termID()
	h.create(id)
	ty, f := h.typist(id)
	v := h.viewer(id)
	run(t, ty, f, `echo GROW$((1))OUT; echo after$((1))`, "after1")
	total := h.settled(id, uint64(len(grown)), f, v)
	fresh := h.viewer(id)
	h.settled(id, total, fresh)
	_, want := fresh.state()
	for name, s := range map[string]*follower{"the typist": f, "a viewer": v} {
		if c, hsh := s.state(); c != total || hsh != want || s.failed() != nil || s.snapshots() != 1 {
			t.Errorf("%s has %d of %d bytes, hash %x for %x, %d snapshots (%v)", name, c, total, hsh, want, s.snapshots(), s.failed())
		}
	}
}
