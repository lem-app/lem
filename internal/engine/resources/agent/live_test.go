// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agent

import (
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/peer"
)

func (w *attn) named(term, id string) *session {
	return w.h.begin(term, &link{agent: peer.Process{PID: 7}}, message{Session: &Session{ID: id, Cwd: "/w"}})
}

func (w *attn) goLive(s *session) {
	w.t.Helper()
	if err := s.goLive(); err != nil {
		w.t.Fatal(err)
	}
}

func liveAs(id, state string, since time.Time) Live {
	return Live{Terminal: termA, In: termA, Process: peer.Process{PID: 7}, ID: id, Cwd: "/w", State: state, Since: since}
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
	expect("live", true, liveAs("s1", Working, began))
	w.pass(time.Minute)
	w.state(s, "busy")
	expect("still at it", false, liveAs("s1", Working, began))
	w.state(s, "waiting")
	expect("it waits", true, liveAs("s1", Blocked, began.Add(time.Minute)))
	if err := s.event(Event{Kind: "message", ID: "m", Role: "user", Text: new(string), Done: new(bool)}); err != nil {
		t.Fatal(err)
	}
	expect("something said", false, liveAs("s1", Blocked, began.Add(time.Minute)))

	// The same conversation told anew is the same; another in its place is not.
	w.pass(time.Minute)
	again := w.named(termA, "s1")
	w.state(again, "waiting")
	w.goLive(again)
	s.end()
	expect("told anew", true, liveAs("s1", Blocked, began.Add(time.Minute)))
	next := w.named(termA, "s2")
	w.goLive(next)
	again.end()
	expect("another", true, liveAs("s2", Idle, began.Add(2*time.Minute)))
	next.end()
	expect("none", true)
	stop()
	w.goLive(w.named(termA, "s3"))
	if woken(changed) || len(w.h.watchers) != 0 {
		t.Fatal("told after it stopped watching")
	}
}

// A terminal that shows a pane's session has it in the list, though no page reads the terminal; the
// pane has it under its own key. Nothing is kept of the terminal once it follows none.
func TestLiveHasAPanesSessionByItsTerminal(t *testing.T) {
	w := newAttn(t)
	const pane = "herdr:1.2"
	w.goLive(w.named(pane, "p"))
	changed, stop := w.h.Watch()
	defer stop()
	w.h.Follow(pane, termA)
	if !woken(changed) {
		t.Fatal("not told of the pane's session")
	}
	got := map[string]string{}
	for _, l := range w.h.Live() {
		got[l.Terminal] = l.ID + " in " + l.In
	}
	if !reflect.DeepEqual(got, map[string]string{pane: "p in " + pane, termA: "p in " + pane}) {
		t.Fatal(got)
	}
	// Each by itself: the pane's where it runs, and the terminal's own beside it.
	w.goLive(w.named(termA, "own"))
	got = map[string]string{}
	for _, l := range w.h.Apart() {
		got[l.Terminal] = l.ID + " in " + l.In
	}
	if !reflect.DeepEqual(got, map[string]string{pane: "p in " + pane, termA: "own in " + termA}) {
		t.Fatal(got)
	}
	w.h.terms[termA].sessions[0].end()
	woken(changed)
	w.h.Follow("", termA)
	if !woken(changed) || len(w.h.terms) != 1 {
		t.Fatalf("%d kept, or not told that it is gone", len(w.h.terms))
	}
}

func titled(title string) string { return fmt.Sprintf(`{"t":"title","title":%q}`, title) }

// A title is the session's begun last, as an event is: it goes to the list, "" takes it back, and
// another conversation has none of it. Planted: words that must be nowhere else, neither sent to
// a page that reads the session, then or later, nor in the log.
func TestTitleIsForTheListAlone(t *testing.T) {
	r := newRig(t, nil)
	is := func(what, id, title string) {
		t.Helper()
		r.until(what, func() bool {
			l := r.hub.Live()
			return len(l) == 1 && l[0].ID == id && l[0].Title == title && l[0].Agent == "claude-code"
		})
	}
	c := r.link(begin, titled("SECRET one"), live)
	is("a title of its history", "s1", "SECRET one")
	p := r.page(termA, "", 0)
	p.until("ready")
	c.say(titled("SECRET two"), msg("a", "after", true))
	if m := p.next(); m["text"] != "after" {
		t.Fatalf("the page was sent %v", m)
	}
	is("another title", "s1", "SECRET two")
	if got := fmt.Sprint(r.whole()); strings.Contains(got, "SECRET") {
		t.Fatalf("a page that comes later is sent %s", got)
	}
	c.say(titled(""))
	is("taken back", "s1", "")
	c.say(titled("SECRET three"))
	is("and given again", "s1", "SECRET three")
	c.say(begin, live)
	is("the same conversation told anew", "s1", "")
	c.say(titled("SECRET three"))
	is("its title sent anew", "s1", "SECRET three")

	other := strings.Replace(begin, "s1", "s2", 1)
	c.say(other, titled("SECRET four"), msg("b", "x", true))
	r.until("the next one's history", func() bool {
		r.hub.mu.Lock()
		defer r.hub.mu.Unlock()
		all := r.hub.terms[termA].sessions
		return len(all) == 2 && all[1].byID["b"] != nil
	})
	is("the one still shown", "s1", "SECRET three")
	c.say(live)
	is("the next one", "s2", "SECRET four")
	c.say(begin, live)
	is("one that sends none", "s1", "")

	c.say(titled(strings.Repeat("SECRET", maxField)))
	c.ended(t)
	r.until("the end in the log", func() bool {
		r.mu.Lock()
		defer r.mu.Unlock()
		return strings.Contains(r.log.String(), "ended: malformed event")
	})
	r.mu.Lock()
	defer r.mu.Unlock()
	if strings.Contains(r.log.String(), "SECRET") {
		t.Fatalf("the log: %s", r.log.String())
	}
}

// Planted: titles that are none, of any other shape or past their bound, and one on another line.
func TestMalformedTitleEndsTheLink(t *testing.T) {
	r := newRig(t, nil)
	for name, line := range map[string]string{
		"no title":          `{"t":"title"}`,
		"null":              `{"t":"title","title":null}`,
		"not a text":        `{"t":"title","title":{"a":"b"}}`,
		"too long":          titled(strings.Repeat("a", maxField+1)),
		"too long in bytes": titled(strings.Repeat("é", maxField/2+1)),
		"not UTF-8":         "{\"t\":\"title\",\"title\":\"\xff\"}",
		"for a session":     `{"t":"title","title":"x","session":{"agent":"pi","version":"","id":"s2","cwd":"/"}}`,
		"of a conversation": `{"t":"title","title":"x","conv":7}`,
		"with an event":     `{"t":"title","title":"x","event":{"kind":"state","status":"idle"}}`,
		"on another line":   `{"t":"alive","title":"x"}`,
		"on a begin":        strings.Replace(begin, `{"t":"begin"`, `{"t":"begin","title":"x"`, 1),
		"in a session":      strings.Replace(begin, `"cwd"`, `"title":"x","cwd"`, 1),
		"as an event":       event(`{"kind":"title","title":"x"}`),
	} {
		t.Run(name, func(t *testing.T) { r.link(begin, live, line).ended(t) })
	}
	r.link(titled("before any begin")).ended(t)
	most := strings.Repeat("a", maxField)
	r.link(begin, titled(most), live)
	r.until("the longest there is", func() bool { l := r.hub.Live(); return len(l) == 1 && l[0].Title == most })
}

// Who watches the list is told of a title once it is another, and of none before the session is live.
func TestTitleWakesTheList(t *testing.T) {
	w := newAttn(t)
	changed, stop := w.h.Watch()
	defer stop()
	s := w.named(termA, "s1")
	s.called("one")
	if woken(changed) {
		t.Fatal("told of a session that is not live")
	}
	w.goLive(s)
	woken(changed)
	s.called("one")
	if woken(changed) {
		t.Fatal("told of the same title")
	}
	s.called("two")
	if !woken(changed) {
		t.Fatal("not told of another title")
	}
}
