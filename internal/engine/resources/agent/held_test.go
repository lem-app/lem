// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agent

import (
	"strings"
	"testing"
	"time"
)

// keyed opens the owner's reading of the session of key from terminal A.
func (r *rig) keyed(key, epoch string, seq uint64) *page {
	p := &page{r.t, r.hub.SubscribeAttach(termA, key, epoch, seq, nil, true)}
	r.t.Cleanup(p.sub.Close)
	return p
}

// hearsNothing says that nothing waits for the page. What the hub sends, it has put there by the
// time the call that caused it is over.
func (p *page) hearsNothing(what string) {
	p.t.Helper()
	p.sub.h.mu.Lock()
	defer p.sub.h.mu.Unlock()
	if len(p.sub.lines) != 0 {
		p.t.Fatalf("%s: the page is sent %v", what, p.sub.lines)
	}
}

// Two pages read one terminal: one what it shows, one a session by its key. The focus moves the
// first alone, each hears its own session alone, and what each asks reaches its own agent alone.
func TestTwoReadingsOfOneTerminal(t *testing.T) {
	stopClock(t)
	r, cs := paneLinks(t, []string{paneOne, paneTwo}, bash)
	r.hub.Follow(paneOne, termA)
	keys := r.keys("s1", "s2")
	plain, held := r.page(termA, "", 0), r.keyed(keys["s2"], "", 0)
	_, epochOne := plain.shows()
	id, epochTwo := held.shows()
	if id != "s2" {
		t.Fatalf("read by its key: %v", id)
	}
	cs[1].say(msg("m1", "from two", true))
	if m := held.next(); m["text"] != "from two" {
		t.Fatalf("the session held says %v", m)
	}
	plain.hearsNothing("another session spoke")
	cs[0].say(msg("m2", "from one", true))
	if m := plain.next(); m["text"] != "from one" {
		t.Fatalf("the session in focus says %v", m)
	}
	held.hearsNothing("the one in focus spoke")
	for _, pane := range []string{paneTwo, "", paneOne} {
		r.hub.Follow(pane, termA)
		plain.shows()
		held.hearsNothing("the focus moved")
	}
	// Planted: the same approval waits in both, and the page that holds one answers with the
	// epoch of the other.
	held.do(decideAs("d1", epochOne, `"approval":"ap1","allow":true`))
	held.answered("d1", false, "gone")
	if !cs[0].silent() || !cs[1].silent() {
		t.Fatal("a decision with another session's epoch reached an agent")
	}
	// The focus has just moved, which is nothing to the page that holds one.
	held.do(decideAs("d2", epochTwo, `"approval":"ap1","allow":true`))
	held.do(sendAs("w2", epochTwo, "words"))
	for _, want := range []string{`"d2"`, `"w2"`} {
		if got := cs[1].hears(); !strings.Contains(got, want) {
			t.Fatalf("the session held was told %q", got)
		}
	}
	plain.do(sendAs("w1", epochOne, "words"))
	if got := cs[0].hears(); !strings.Contains(got, `"w1"`) {
		t.Fatalf("the one in focus was told %q, not its own page's words alone", got)
	}
	if !cs[1].silent() {
		t.Fatal("the session held heard the other page's words")
	}
	cs[1].say(`{"t":"outcome","re":"w2","ok":true}`)
	held.answered("w2", true, "")
	plain.hearsNothing("another page's outcome came")
}

// A session read by its key is read through another conversation and a link that broke, and ends as
// no session. An epoch counts in either reading.
func TestAHeldSessionLastsAsLongAsItsKey(t *testing.T) {
	r := newRig(t, func(c *Config) { c.apart = false })
	c := r.link(begin, once("one"), live)
	key := r.keys("s1")["s1"]
	first := r.page(termA, "", 0)
	_, epoch := first.shows()
	held := r.keyed(key, epoch, 1)
	if start := held.until("ready"); start[0]["resumed"] != true || len(start) != 2 {
		t.Fatalf("from what the other reading was sent: %v", start)
	}
	c.say(strings.Replace(begin, `"id":"s1"`, `"id":"s2"`, 1), live)
	next := func(want any) {
		t.Helper()
		for end := time.Now().Add(10 * time.Second); time.Now().Before(end); {
			if id, _ := held.shows(); id == want {
				return
			}
		}
		t.Fatalf("never shown %v", want)
	}
	next("s2")
	_ = c.Close()
	next(nil)
	r.link(begin, live)
	next("s1")
	if other := r.keyed("0123456789abcdef", "", 0); other.until("ready")[0]["session"] != nil {
		t.Fatal("a key of no session reads one")
	}
}

// A page opens by the key while another conversation of its agent is on its way, as during /clear. It
// reads the one before until the new one is whole, and then all of that.
func TestAHeldSessionIsNeverReadInPart(t *testing.T) {
	r := newRig(t, func(c *Config) { c.apart = false })
	c := r.link(begin, once("before"), live)
	key := r.keys("s1")["s1"]
	c.say(strings.Replace(begin, `"id":"s1"`, `"id":"s2"`, 1), msg("m1", "one", true))
	r.until("the next conversation on its way", func() bool {
		r.hub.mu.Lock()
		defer r.hub.mu.Unlock()
		all := r.hub.terms[termA].sessions
		return len(all) == 2 && len(all[1].order) == 1
	})
	held := r.keyed(key, "", 0)
	if got := held.until("ready"); got[0]["session"].(map[string]any)["id"] != "s1" || got[1]["text"] != "before" {
		t.Fatalf("read while the next one comes: %v", got)
	}
	c.say(msg("m2", "two", true), live, msg("m3", "three", true))
	got := append(held.until("ready"), held.next())
	if got[0]["session"].(map[string]any)["id"] != "s2" || len(got) != 5 ||
		got[1]["text"] != "one" || got[2]["text"] != "two" || got[4]["text"] != "three" {
		t.Fatalf("read once it is whole: %v", got)
	}
}

// Planted: a guest's page of the terminal. It is told of the session, and not of its key.
func TestAKeyIsToldToTheOwnersPageAlone(t *testing.T) {
	r := newRig(t, nil)
	r.link(begin, live)
	key := r.keys("s1")["s1"]
	for owner, want := range map[bool]any{true: key, false: nil} {
		p := &page{t, r.hub.Subscribe(termA, "", 0, owner)}
		t.Cleanup(p.sub.Close)
		s := p.until("ready")[0]["session"].(map[string]any)
		if s["key"] != want || s["id"] != "s1" || s["agent"] != "claude-code" {
			t.Errorf("owner %v is told %v", owner, s)
		}
	}
}
