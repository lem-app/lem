// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agent

import (
	"reflect"
	"sync"
	"testing"
	"time"
)

// attn is a hub with a clock of the test's and a record of whom it attn.
type attn struct {
	t   *testing.T
	h   *Hub
	on  bool
	mu  sync.Mutex
	now time.Time
	// Timers not yet run or stopped, by when they are due.
	timers []*timer
	got    chan string
}

type timer struct {
	at      time.Time
	f       func()
	stopped bool
}

func newAttn(t *testing.T) *attn {
	w := &attn{t: t, on: true, now: time.Unix(1_800_000_000, 0), got: make(chan string, 16)}
	w.h = NewHub(func() bool { return w.on })
	w.h.now = func() time.Time {
		w.mu.Lock()
		defer w.mu.Unlock()
		return w.now
	}
	w.h.after = func(d time.Duration, f func()) func() {
		w.mu.Lock()
		defer w.mu.Unlock()
		tm := &timer{at: w.now.Add(d), f: f}
		w.timers = append(w.timers, tm)
		return func() {
			w.mu.Lock()
			defer w.mu.Unlock()
			tm.stopped = true
		}
	}
	w.h.OnAttention(func(term, why string) { w.got <- term + " " + why })
	return w
}

// pass moves the clock and runs what came due.
func (w *attn) pass(d time.Duration) {
	w.mu.Lock()
	w.now = w.now.Add(d)
	var due []*timer
	rest := w.timers[:0]
	for _, tm := range w.timers {
		if !tm.stopped && !tm.at.After(w.now) {
			due = append(due, tm)
		} else if !tm.stopped {
			rest = append(rest, tm)
		}
	}
	w.timers = rest
	w.mu.Unlock()
	for _, tm := range due {
		tm.f()
	}
}

func (w *attn) session(term string, live bool) *session {
	s := w.h.begin(term, nil, message{Session: &Session{}})
	if live {
		if err := s.goLive(); err != nil {
			w.t.Fatal(err)
		}
	}
	return s
}

func (w *attn) state(s *session, status string, queued ...Queued) {
	w.t.Helper()
	if err := s.event(Event{Kind: "state", Status: status, Queue: queued}); err != nil {
		w.t.Fatal(err)
	}
}

// heard is everything attn so far.
func (w *attn) heard() []string {
	out := []string{}
	for {
		select {
		case s := <-w.got:
			out = append(out, s)
		case <-time.After(50 * time.Millisecond):
			return out
		}
	}
}

func (w *attn) expect(what string, want ...string) {
	w.t.Helper()
	if want == nil {
		want = []string{}
	}
	if got := w.heard(); !reflect.DeepEqual(got, want) {
		w.t.Fatalf("%s: attn %v, want %v", what, got, want)
	}
}

func TestAttentionAfterAWaitOfTenSeconds(t *testing.T) {
	// The numbers the owner agreed to; the tests below go by the names.
	if WaitedBeforeAttention != 10*time.Second || TurnWorthAttention != 30*time.Second {
		t.Fatalf("thresholds %v and %v", WaitedBeforeAttention, TurnWorthAttention)
	}
	w := newAttn(t)
	s := w.session(termA, true)
	w.state(s, "busy")
	w.state(s, "waiting")
	w.pass(WaitedBeforeAttention - time.Second)
	w.expect("before the wait is long enough")
	w.pass(time.Second)
	w.expect("a wait of ten seconds", termA+" "+NeedsYou)
	// The same wait says so once.
	w.state(s, "waiting")
	w.pass(time.Minute)
	w.expect("the same wait, later")
}

func TestNoAttentionForAWaitAnsweredAtOnce(t *testing.T) {
	w := newAttn(t)
	s := w.session(termA, true)
	w.state(s, "waiting")
	w.pass(3 * time.Second)
	w.state(s, "busy")
	w.pass(time.Minute)
	w.expect("answered within moments")
	// A second wait counts from its own start, not from the first's.
	w.state(s, "waiting")
	w.pass(WaitedBeforeAttention - time.Second)
	w.expect("a second wait, not yet long")
	w.pass(time.Second)
	w.expect("a second wait", termA+" "+NeedsYou)
}

func TestAttentionWhenALongTurnEnds(t *testing.T) {
	w := newAttn(t)
	s := w.session(termA, true)
	w.state(s, "busy")
	w.pass(TurnWorthAttention)
	w.state(s, "idle")
	w.expect("a turn of thirty seconds exactly")
	w.state(s, "busy")
	w.pass(TurnWorthAttention + time.Second)
	// The work is not over while a message waits its turn.
	w.state(s, "idle", Queued{})
	w.expect("idle with a message queued")
	w.state(s, "busy")
	w.pass(time.Second)
	w.state(s, "idle")
	w.expect("the long turn's end", termA+" "+Done)
	// Idle again, with no turn between: nothing new ended.
	w.state(s, "idle")
	w.expect("idle twice")
}

func TestNoAttentionFromHistoryAnotherSessionOrWhenOff(t *testing.T) {
	w := newAttn(t)
	// A history being read in: what it tells of is long over.
	s := w.session(termA, false)
	w.state(s, "busy")
	w.pass(time.Hour)
	w.state(s, "waiting")
	w.pass(time.Hour)
	w.state(s, "idle")
	w.state(s, "busy")
	w.pass(time.Hour)
	w.expect("a history")
	if err := s.goLive(); err != nil {
		t.Fatal(err)
	}
	// The turn the history left under way ends: when it began is not known to be now's business.
	w.state(s, "idle")
	w.pass(time.Hour)
	w.expect("a history, once live")

	// A session the terminal's pages do not show: a newer one took its place.
	w.state(s, "waiting")
	w.session(termA, true)
	w.pass(time.Minute)
	w.expect("a session behind another")

	// One that ended while it waited.
	other := w.session(termB, true)
	w.state(other, "waiting")
	other.end()
	w.pass(time.Minute)
	w.expect("a session that ended")

	// The account may not have the agent view any more.
	off := w.session(termB, true)
	w.on = false
	w.state(off, "waiting")
	w.pass(time.Minute)
	w.state(off, "idle")
	w.expect("the agent view off")
}
