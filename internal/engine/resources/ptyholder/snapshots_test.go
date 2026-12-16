// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"net"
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
