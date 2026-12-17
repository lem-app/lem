// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"bytes"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/screen"
)

// lagTerm is a terminal with no program and no screen, and its subscribers, for what offer
// does with what each has waiting.
func lagTerm(lim Limits, views ...bool) (*term, []*sub) {
	t := &term{srv: &Server{lim: lim.withDefaults()}, subs: map[*sub]struct{}{}}
	var subs []*sub
	for _, v := range views {
		s := &sub{t: t, view: v, synced: true, wake: make(chan struct{}, 1)}
		t.subs[s] = struct{}{}
		subs = append(subs, s)
	}
	return t, subs
}

// No subscriber, a guest's no more than the owner's, has more than its lag of output waiting,
// however much the program writes and however little it takes: past the lag it falls behind,
// what waited is freed, and the terminal's and the machine's counts come back to nothing.
func TestOutputWaitingIsBoundedByTheLag(t *testing.T) {
	const lag = 16 << 10
	tm, subs := lagTerm(Limits{Lag: lag, SubQueue: 1 << 20, TerminalQueue: 4 << 20, MachineQueue: 8 << 20}, false, true, true)
	f := frame(msgOutput, bytes.Repeat([]byte("y\r\n"), 1000))
	behind := 0
	tm.mu.Lock()
	defer tm.mu.Unlock()
	for i := 0; i < 200; i++ {
		for _, s := range subs {
			if s.stale {
				// Given its snapshot, at once: it is in step again, and nothing was taken.
				s.stale = false
				behind++
			}
			tm.offer(s, f, false)
			if s.queued > lag {
				t.Fatalf("a subscriber (view %v) has %d bytes waiting, its lag is %d", s.view, s.queued, lag)
			}
		}
		if tm.queued > int64(len(subs))*lag {
			t.Fatalf("%d bytes wait for the terminal's %d subscribers, at most %d", tm.queued, len(subs), len(subs)*lag)
		}
	}
	if behind < len(subs) {
		t.Fatalf("subscribers fell behind %d times: the test shows nothing", behind)
	}
	for _, s := range subs {
		s.fallBehind()
	}
	if tm.queued != 0 || tm.viewQueued != 0 || tm.srv.used.Load() != 0 {
		t.Errorf("after every subscriber fell behind: the terminal counts %d (viewers %d), the machine %d", tm.queued, tm.viewQueued, tm.srv.used.Load())
	}
}

// A copy is never what makes a typist fall behind: one that is not behind is told of every
// copy, though its lag is all but full, and only output past the lag makes it fall behind.
func TestACopyNeverMakesATypistFallBehind(t *testing.T) {
	const lag = 4 << 10
	tm, subs := lagTerm(Limits{Lag: lag}, false)
	s := subs[0]
	tm.mu.Lock()
	defer tm.mu.Unlock()
	out := frame(msgOutput, bytes.Repeat([]byte("x"), lag-64))
	tm.offer(s, out, false)
	tm.offer(s, frame(msgCopy, bytes.Repeat([]byte("c"), 200)), true)
	if s.stale || len(s.q) != 2 {
		t.Fatalf("a typist within its lag lost a copy: behind %v, %d frames waiting", s.stale, len(s.q))
	}
	tm.offer(s, frame(msgOutput, []byte("more")), false)
	if !s.stale {
		t.Errorf("output past the lag did not make the typist fall behind: %d bytes waiting, lag %d", s.queued, lag)
	}
}

// A subscriber whose connection takes its bytes slowly lags by what it takes in lagTime, not
// by the whole of Limits.Lag: at the end of a slow link a fixed amount is seconds behind.
func TestASlowConnectionLagsByTimeNotBytes(t *testing.T) {
	const lag = 128 << 10
	tm, subs := lagTerm(Limits{Lag: lag}, false)
	s := subs[0]
	tm.mu.Lock()
	defer tm.mu.Unlock()
	if s.lag() != lag {
		t.Fatalf("before its pace is known a subscriber lags by %d, not %d", s.lag(), lag)
	}
	// 400 KB a second, each write waiting for the link.
	for range 20 {
		s.drained(4000, 10*time.Millisecond)
	}
	if want := int64(400_000 * lagTime.Seconds()); s.lag() > want+1 || s.lag() < minLag {
		t.Errorf("at 400 KB a second a subscriber lags by %d bytes, %d is %v of it", s.lag(), want, lagTime)
	}
	tm.offer(s, frame(msgOutput, bytes.Repeat([]byte("y"), 30<<10)), false)
	if !s.stale {
		t.Errorf("30 KiB waiting for a subscriber at 400 KB a second did not make it fall behind")
	}
	// Writes the kernel takes at once: no measure of a pace, and the whole lag again.
	for range fastBytes*lag/4000 + 1 {
		s.drained(4000, 0)
	}
	if s.lag() != lag {
		t.Errorf("a connection that takes all at once lags by %d, not %d", s.lag(), lag)
	}
}

// A program that has stopped has the scrollback owed sent: once it has been silent for longer
// than the last whole snapshot took, and for wholeSilentMost whatever that took, as when the
// reader slept in the middle of it, though the wait after falling behind again is not over.
func TestASilentProgramHasTheScrollbackSent(t *testing.T) {
	tm, subs := lagTerm(Limits{}, false)
	s := subs[0]
	now := time.Now()
	s.screenOnly, s.backoff = true, 3
	s.lastSnap = now.Add(-time.Second)
	s.wholeBegan, s.wholeDone = now.Add(-40*time.Second), now.Add(-10*time.Second)
	s.wholeTook = 30 * time.Second
	tm.lastFeed = now.Add(-wholeSilentMost + 100*time.Millisecond)
	if s.wholeDue(now) {
		t.Fatalf("silent for %v, with the wait not over and the last whole taking %v: sent", wholeSilentMost-100*time.Millisecond, s.wholeTook)
	}
	tm.lastFeed = now.Add(-wholeSilentMost)
	if !s.wholeDue(now) {
		t.Errorf("silent for %v: the scrollback is still held back", wholeSilentMost)
	}
	s.wholeTook = 2 * time.Second
	tm.lastFeed = now.Add(-2100 * time.Millisecond)
	if !s.wholeDue(now) {
		t.Errorf("silent for longer than the last whole took (%v): the scrollback is still held back", s.wholeTook)
	}
	tm.lastFeed = now.Add(-1900 * time.Millisecond)
	if s.wholeDue(now) {
		t.Errorf("silent for less than the last whole took: sent, though the wait is not over")
	}
}

// A subscriber of frames is one from the moment any other can see it: an exit that comes at
// once never finds it owed a snapshot.
func TestAFramesSubscriberIsNeverOwedASnapshot(t *testing.T) {
	tm, _ := lagTerm(Limits{})
	tm.scr = &standIn{cols: 80, rows: 24}
	seen := make(chan bool, 1)
	stop := make(chan struct{})
	go func() {
		bad := false
		for {
			select {
			case <-stop:
				seen <- bad
				return
			default:
			}
			tm.mu.Lock()
			for s := range tm.subs {
				if s.stale {
					bad = true
				}
			}
			tm.mu.Unlock()
		}
	}()
	for range 2000 {
		s, e := tm.subscribe(nil, false, false, func(s *sub) { s.stale, s.synced = false, true })
		if e != nil {
			t.Fatal(e)
		}
		tm.mu.Lock()
		delete(tm.subs, s)
		tm.mu.Unlock()
	}
	close(stop)
	if <-seen {
		t.Error("a subscriber of frames was seen owed a snapshot")
	}
}

// An answer of history or find is sent whole or not begun: a subscriber of frames that falls
// behind, or a viewer dropped for others' room, keeps the answers it has waiting, whose
// pieces may already be on their way, and loses only the rest.
func TestFallingBehindCutsNoAnswer(t *testing.T) {
	tm, subs := lagTerm(Limits{}, true)
	s := subs[0]
	s.rows = newRowPump(true, 0, 0)
	tm.mu.Lock()
	defer tm.mu.Unlock()
	answer := [][]byte{frame(msgRowsAnswer, []byte{0, 1, 2}), frame(msgRowsAnswer, []byte{1, 3})}
	s.enqueue(frame(msgCopy, []byte("a copy")))
	for _, f := range answer {
		s.enqueue(f)
	}
	s.fallBehind()
	if len(s.q) != len(answer) || s.queued != int64(len(answer[0])+len(answer[1])) {
		t.Fatalf("after falling behind %d waits, %d bytes", len(s.q), s.queued)
	}
	if tm.dropViewer() {
		t.Fatal("a viewer with nothing but answers was dropped")
	}
	s.enqueue(frame(msgCopy, []byte("a copy")))
	if !tm.dropViewer() {
		t.Fatal("no viewer to drop")
	}
	if len(s.q) != len(answer) {
		t.Fatalf("a viewer dropped for room lost an answer: %d wait", len(s.q))
	}
}

// Answers waiting for a reader that takes none are bounded: past historyHeld an answer is not
// queued.
func TestAnswersWaitingAreBounded(t *testing.T) {
	tm, subs := lagTerm(Limits{}, true)
	s := subs[0]
	s.rows = newRowPump(true, 0, 0)
	a := &asker{s: s}
	line := screen.Line{Runs: []screen.Run{{Text: []byte(strings.Repeat("x", 990))}}}
	ans := screen.Answer{Kind: screen.AskPage, ID: 1, Cols: 1000, Layout: 0, Newest: 300, First: 0}
	for range 256 {
		ans.Lines = append(ans.Lines, line)
	}
	for range 10 {
		a.answer(ans)
	}
	tm.mu.Lock()
	defer tm.mu.Unlock()
	if s.queued > historyHeld {
		t.Errorf("%d bytes of answers wait, past %d", s.queued, historyHeld)
	}
	if s.queued == 0 {
		t.Error("no answer queued")
	}
}
