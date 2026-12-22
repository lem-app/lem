// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"net"
	"os"
	"testing"
	"time"
)

// slowSnapshot makes its first snapshot only once let go.
type slowSnapshot struct {
	standIn
	making, letGo chan struct{}
}

func (s *slowSnapshot) Snapshot() []byte {
	select {
	case s.making <- struct{}{}:
	default:
	}
	<-s.letGo
	return s.standIn.Snapshot()
}

// The reader is kept from the program's output by a snapshot made for one subscriber, for far
// longer than a program that has stopped is silent. Another that is behind is not given that
// snapshot, too soon after its last; once the output is taken and the program has stopped, it
// is given the next, though the gap is far from over.
func TestAReaderKeptWaitingIsNotAProgramThatStopped(t *testing.T) {
	out, program, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	scr := &slowSnapshot{standIn: standIn{cols: 80, rows: 24, hash: fnvInit, groundHash: fnvInit},
		making: make(chan struct{}, 1), letGo: make(chan struct{})}
	tm := &term{srv: &Server{lim: Limits{ResyncGap: time.Hour}.withDefaults()}, subs: map[*sub]struct{}{},
		scr: scr, cols: 80, rows: 24, pty: out, running: true, readDone: make(chan struct{})}
	go tm.read()
	t.Cleanup(func() { _ = program.Close(); <-tm.readDone; _ = out.Close() })
	write := func(line string) {
		if _, err := program.WriteString(line); err != nil {
			t.Fatal(err)
		}
	}
	join := func(as func(*sub)) *follower {
		here, there := net.Pipe()
		s, e := tm.subscribe(there, false, false, as)
		if e != nil {
			t.Fatal(e)
		}
		go s.run()
		t.Cleanup(func() { _ = here.Close(); s.close() })
		return follow(&View{conn: here, r: here})
	}

	const first, second = "before the snapshot\n", "while it is made\n"
	write(first)
	waitFor(t, "the first output", func() bool {
		tm.mu.Lock()
		defer tm.mu.Unlock()
		return tm.total == uint64(len(first))
	})
	fresh := join(nil)
	<-scr.making
	write(second)
	waitFor(t, "the reader to have the output", tm.feeding.Load)
	tm.mu.Lock()
	tm.lastFeed = time.Now().Add(-5 * dryWait)
	tm.mu.Unlock()
	behind := join(func(s *sub) { s.synced, s.lastSnap = true, time.Now() })
	close(scr.letGo)

	waitFor(t, "the new subscriber's snapshot", func() bool { return fresh.snapshots() == 1 })
	waitFor(t, "the snapshot after the program stopped", func() bool { return behind.snapshots() > 0 })
	behind.mu.Lock()
	defer behind.mu.Unlock()
	if want := uint64(len(first) + len(second)); behind.first != want || behind.snaps != 1 {
		t.Errorf("the subscriber behind has %d snapshots, its first at %d of %d bytes: output waited then", behind.snaps, behind.first, want)
	}
}

// Output the reader has not come to yet, on a machine too busy to run it, is not a program that
// stopped either; a terminal with nothing in it is.
func TestOutputNotYetReadIsNotAProgramThatStopped(t *testing.T) {
	out, program, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer out.Close()
	defer program.Close()
	now := time.Now()
	tm := &term{pty: out, lastFeed: now.Add(-dryWait)}
	if !tm.stopped(now) {
		t.Error("silent for dryWait with nothing to read: not taken for stopped")
	}
	if _, err := program.WriteString("x"); err != nil {
		t.Fatal(err)
	}
	if tm.stopped(now) {
		t.Error("taken for stopped while its output waits")
	}
}
