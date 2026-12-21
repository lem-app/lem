// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agent

import (
	"reflect"
	"strings"
	"testing"
	"time"
)

func (w *attn) named(term, id string) *session {
	return w.h.begin(term, nil, message{Session: &Session{ID: id, Cwd: "/w"}})
}

func (w *attn) goLive(s *session) {
	w.t.Helper()
	if err := s.goLive(); err != nil {
		w.t.Fatal(err)
	}
}

func woken(c <-chan struct{}) bool {
	select {
	case <-c:
		return true
	default:
		return false
	}
}

// The list says what each session does and since when, and wakes who watches when that changes,
// and only then.
func TestLiveSaysWhatASessionDoes(t *testing.T) {
	w := newAttn(t)
	began := w.now
	changed, stop := w.h.Watch()
	expect := func(what string, wake bool, want ...Live) {
		t.Helper()
		if got := w.h.Live(); len(got)+len(want) > 0 && !reflect.DeepEqual(got, want) {
			t.Fatalf("%s: %+v, not %+v", what, got, want)
		}
		if woken(changed) != wake {
			t.Fatalf("%s: woken is not %v", what, wake)
		}
	}
	s := w.named(termA, "s1")
	w.state(s, "busy")
	expect("its history on the way", false)
	w.goLive(s)
	expect("live", true, Live{termA, "s1", "", "/w", Working, began})
	w.pass(time.Minute)
	w.state(s, "busy")
	expect("still at it", false, Live{termA, "s1", "", "/w", Working, began})
	w.state(s, "waiting")
	expect("it waits", true, Live{termA, "s1", "", "/w", Blocked, began.Add(time.Minute)})
	if err := s.event(Event{Kind: "message", ID: "m", Role: "user", Text: new(string), Done: new(bool)}); err != nil {
		t.Fatal(err)
	}
	expect("something said", false, Live{termA, "s1", "", "/w", Blocked, began.Add(time.Minute)})
	long := strings.Repeat("x", 2*maxField)
	w.h.SetNames(map[string]string{"s1": long, "s2": "other"})
	expect("named", true, Live{termA, "s1", long[:maxField], "/w", Blocked, began.Add(time.Minute)})
	w.h.SetNames(map[string]string{"s1": "one"})
	w.h.SetNames(nil)
	expect("named again", true, Live{termA, "s1", "one", "/w", Blocked, began.Add(time.Minute)})

	// The same conversation told anew is the same; another in its place is not.
	w.pass(time.Minute)
	again := w.named(termA, "s1")
	w.state(again, "waiting")
	w.goLive(again)
	s.end()
	expect("told anew", true, Live{termA, "s1", "one", "/w", Blocked, began.Add(time.Minute)})
	next := w.named(termA, "s2")
	w.goLive(next)
	again.end()
	expect("another", true, Live{termA, "s2", "", "/w", Idle, began.Add(2 * time.Minute)})
	next.end()
	expect("none", true)
	stop()
	w.goLive(w.named(termA, "s3"))
	if woken(changed) || len(w.h.watchers) != 0 {
		t.Fatal("told after it stopped watching")
	}
}

// A terminal that shows a pane's session has it in the list; the pane has it under its own key.
func TestLiveHasAPanesSessionByItsTerminal(t *testing.T) {
	w := newAttn(t)
	const pane = "herdr:1.2/p"
	w.goLive(w.named(pane, "p"))
	defer w.h.Subscribe(termA, "", 0, true).Close()
	changed, stop := w.h.Watch()
	defer stop()
	w.h.Follow(termA, pane)
	if !woken(changed) {
		t.Fatal("not told of the pane's session")
	}
	got := map[string]string{}
	for _, l := range w.h.Live() {
		got[l.Terminal] = l.ID
	}
	if !reflect.DeepEqual(got, map[string]string{pane: "p", termA: "p"}) {
		t.Fatal(got)
	}
}
