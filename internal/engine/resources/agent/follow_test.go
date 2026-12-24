// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agent

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	paneOne = "herdr:10.1/w1:p1"
	paneTwo = "herdr:10.1/w1:p2"
)

// paneRig links agents in no terminal: each to the pane pane() says at its link. One it says is
// in terminal A is that terminal's own.
func paneRig(t *testing.T, pane func() (string, error)) *rig {
	t.Helper()
	return newRig(t, func(c *Config) {
		c.Terminal = func(context.Context, int) (string, error) {
			if k, _ := pane(); k == termA {
				return termA, nil
			}
			return "", ErrNoTerminal
		}
		c.Pane = func(context.Context, int) (string, error) { return pane() }
	})
}

// paneLinks links one agent in each pane named, each with the cards given, and waits until each
// is live: agent i is session "s<i+1>". One named by terminal A's name is in that terminal.
func paneLinks(t *testing.T, panes []string, cards ...string) (*rig, []*conn) {
	t.Helper()
	return paneLinksAs(t, beginDecide, panes, cards...)
}

// paneLinksAs is paneLinks with each session begun as first says.
func paneLinksAs(t *testing.T, first string, panes []string, cards ...string) (*rig, []*conn) {
	t.Helper()
	var mu sync.Mutex
	at := ""
	r := paneRig(t, func() (string, error) {
		mu.Lock()
		defer mu.Unlock()
		return at, nil
	})
	var cs []*conn
	for i, key := range panes {
		mu.Lock()
		at = key
		mu.Unlock()
		id := fmt.Sprintf("s%d", i+1)
		lines := []string{strings.Replace(first, `"id":"s1"`, `"id":"`+id+`"`, 1)}
		for _, card := range cards {
			lines = append(lines, event(card))
		}
		cs = append(cs, r.link(append(lines, live)...))
		r.until("the session of "+key, func() bool {
			r.hub.mu.Lock()
			defer r.hub.mu.Unlock()
			p := r.hub.terms[key]
			return p != nil && p.shown() != nil && p.shown().who.ID == id
		})
	}
	return r, cs
}

// shows waits for the page's next start, and says which session it is of, with its epoch.
func (p *page) shows() (id any, epoch string) {
	p.t.Helper()
	start := p.until("ready")
	s, _ := start[0]["session"].(map[string]any)
	if s == nil {
		return nil, ""
	}
	return s["id"], start[0]["epoch"].(string)
}

// An agent in a pane is shown in a terminal only while that terminal follows the pane, and the
// view follows the focus from pane to pane: what the pane shown before says no longer reaches it.
func TestPaneSessionShownWhileFollowed(t *testing.T) {
	r, cs := paneLinks(t, []string{paneOne, paneTwo})
	p := r.page(termA, "", 0)
	if id, _ := p.shows(); id != nil {
		t.Fatalf("shown before any pane was followed: %v", id)
	}
	r.hub.Follow(paneOne, termA)
	if id, _ := p.shows(); id != "s1" {
		t.Fatalf("following pane one shows %v", id)
	}
	cs[0].say(msg("m1", "from one", true))
	if m := p.next(); m["text"] != "from one" {
		t.Fatalf("got %v", m)
	}
	r.hub.Follow(paneTwo, termA)
	if id, _ := p.shows(); id != "s2" {
		t.Fatalf("following pane two shows %v", id)
	}
	cs[0].say(msg("m2", "from one again", true))
	cs[1].say(msg("m3", "from two", true))
	if m := p.next(); m["text"] != "from two" {
		t.Fatalf("pane one's words reached the view of pane two: %v", m)
	}
	// Its agent ends: the terminal shows none, though it still follows the pane.
	_ = cs[1].Close()
	if id, _ := p.shows(); id != nil {
		t.Fatalf("an ended agent still shown: %v", id)
	}
	r.hub.Follow(paneOne, termA)
	if id, _ := p.shows(); id != "s1" {
		t.Fatalf("back to pane one shows %v", id)
	}
	r.hub.Follow("", termA)
	if id, _ := p.shows(); id != nil {
		t.Fatalf("followed nothing, shows %v", id)
	}
}

// Where the multiplexer does not say, or there is none, an agent in no terminal has no link.
func TestNoPaneNoLink(t *testing.T) {
	for name, mod := range map[string]func(*Config){
		"the multiplexer does not say": func(c *Config) {
			c.Terminal = func(context.Context, int) (string, error) { return "", ErrNoTerminal }
			c.Pane = func(context.Context, int) (string, error) { return "", ErrNoTerminal }
		},
		"no multiplexer is asked": func(c *Config) {
			c.Terminal = func(context.Context, int) (string, error) { return "", ErrNoTerminal }
		},
	} {
		c := newRig(t, mod).dial()
		c.say(`{"t":"hello","v":1}`)
		if got := c.hears(); got != `{"t":"no","code":"no_terminal"}` {
			t.Fatalf("%s: %q", name, got)
		}
	}
	// A process in a terminal is that terminal's: the multiplexer is not asked.
	r := newRig(t, func(c *Config) {
		c.Pane = func(context.Context, int) (string, error) {
			t.Error("the multiplexer was asked of a process in a terminal")
			return paneOne, nil
		}
	})
	r.link(begin, live)
	r.linked()
	// The holder cannot say now: that is no answer that the process is in no terminal, and the
	// multiplexer is not asked in its place.
	r = newRig(t, func(c *Config) {
		c.Terminal = func(context.Context, int) (string, error) { return "", errors.New("the holder is busy") }
		c.Pane = func(context.Context, int) (string, error) {
			t.Error("the multiplexer was asked of a process the holder could not place")
			return paneOne, nil
		}
	})
	c := r.dial()
	c.say(`{"t":"hello","v":1}`)
	if got := c.hears(); got != `{"t":"no","code":"busy"}` {
		t.Fatalf("a process the holder could not place: %q", got)
	}
}

// stopClock stops the hub's clock for the test; it moves on by what the function returned is given.
func stopClock(t *testing.T) func(time.Duration) {
	var mu sync.Mutex
	at := time.Now()
	clock = func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return at
	}
	t.Cleanup(func() { clock = time.Now })
	return func(d time.Duration) {
		mu.Lock()
		defer mu.Unlock()
		at = at.Add(d)
	}
}

// silent says whether the plugin is told nothing within a moment.
func (c *conn) silent() bool {
	_ = c.SetReadDeadline(time.Now().Add(300 * time.Millisecond))
	defer func() { _ = c.SetReadDeadline(time.Now().Add(10 * time.Second)) }()
	l, _ := c.r.ReadString('\n')
	return l == ""
}

// Planted: two panes whose agents each ask the same approval under the same id, and an Allow
// pressed for the first just as the focus moves to the second. It names the first's epoch, so it
// goes to neither; the page is shown the second from its start and answers it only by the
// second's epoch. A guest's page of the terminal decides in neither.
func TestDecisionAsTheFocusMoves(t *testing.T) {
	later := stopClock(t)
	r, cs := paneLinks(t, []string{paneOne, paneTwo}, bash)
	p := r.page(termA, "", 0)
	p.shows()
	r.hub.Follow(paneOne, termA)
	_, epochOne := p.shows()
	// The focus moves, and the Allow pressed for pane one comes after.
	r.hub.Follow(paneTwo, termA)
	p.do(decideAs("d1", epochOne, `"approval":"ap1","allow":true`))
	id, epochTwo := p.shows()
	if id != "s2" {
		t.Fatalf("shows %v", id)
	}
	p.answered("d1", false, "gone")
	if !cs[0].silent() || !cs[1].silent() {
		t.Fatal("an Allow for pane one reached an agent after the focus moved")
	}
	guest := &page{t, r.hub.Subscribe(termA, "", 0, false)}
	t.Cleanup(guest.sub.Close)
	guest.until("ready")
	later(settle)
	guest.do(decideAs("g1", epochTwo, `"approval":"ap1","allow":true`))
	guest.answered("g1", false, "unsupported")
	p.do(decideAs("d2", epochTwo, `"approval":"ap1","allow":true`))
	if got := cs[1].hears(); !strings.Contains(got, `"d2"`) {
		t.Fatalf("pane two was told %q", got)
	}
	if !cs[0].silent() {
		t.Fatal("pane one heard pane two's decision")
	}
}

// An action that waits for its outcome when the focus moves is not known to the page any more: the
// outcome that comes later is not passed to the view of another pane.
func TestOutcomeAfterTheFocusMoved(t *testing.T) {
	r, cs := paneLinks(t, []string{paneOne, paneTwo})
	p := r.page(termA, "", 0)
	p.shows()
	r.hub.Follow(paneOne, termA)
	_, epoch := p.shows()
	p.do(sendAs("w1", epoch, "words"))
	if got := cs[0].hears(); !strings.Contains(got, `"w1"`) {
		t.Fatalf("pane one was told %q", got)
	}
	r.hub.Follow(paneTwo, termA)
	p.shows()
	cs[0].say(`{"t":"outcome","re":"w1","ok":true}`)
	cs[1].say(msg("m", "two", true))
	if m := p.next(); m["kind"] != "message" {
		t.Fatalf("the view of pane two was sent %v", m)
	}
}

// One pane followed from two terminals: both show it, an action from either reaches its agent,
// and its outcome only the page that asked.
func TestTwoTerminalsFollowOnePane(t *testing.T) {
	r, cs := paneLinks(t, []string{paneOne})
	pa, pb := r.page(termA, "", 0), r.page(termB, "", 0)
	pa.shows()
	pb.shows()
	r.hub.Follow(paneOne, termA)
	r.hub.Follow(paneOne, termB)
	_, ea := pa.shows()
	_, eb := pb.shows()
	if ea == "" || ea != eb {
		t.Fatalf("epochs %q %q", ea, eb)
	}
	pb.do(sendAs("b1", eb, "from b"))
	if got := cs[0].hears(); !strings.Contains(got, `"b1"`) {
		t.Fatalf("the agent was told %q", got)
	}
	cs[0].say(`{"t":"outcome","re":"b1","ok":true}`)
	pb.answered("b1", true, "")
	cs[0].say(msg("m1", "to both", true))
	if m := pa.next(); m["kind"] != "message" || m["text"] != "to both" {
		t.Fatalf("terminal A was sent %v: another's outcome, or nothing", m)
	}
	if m := pb.next(); m["kind"] != "message" || m["text"] != "to both" {
		t.Fatalf("terminal B was sent %v", m)
	}
}

// Planted: an approval waits in pane two, the focus moves to it, and a press lands at once on the
// card now shown, with the epoch the page was just sent. It is refused as for a card gone; once the
// card has been there a moment, the same press is passed on. A terminal that follows nothing is
// not held back.
func TestNoDecisionJustAfterTheFocusMoved(t *testing.T) {
	later := stopClock(t)
	r, cs := paneLinks(t, []string{paneOne, paneTwo}, bash)
	p := r.page(termA, "", 0)
	p.shows()
	r.hub.Follow(paneOne, termA)
	p.shows()
	later(time.Minute)
	r.hub.Follow(paneTwo, termA)
	_, epoch := p.shows()
	later(settle / 2)
	p.do(decideAs("d1", epoch, `"approval":"ap1","allow":true`))
	p.answered("d1", false, "gone")
	if !cs[1].silent() {
		t.Fatal("a press made as the focus moved reached the pane in focus")
	}
	later(settle)
	p.do(decideAs("d2", epoch, `"approval":"ap1","allow":true`))
	if got := cs[1].hears(); !strings.Contains(got, `"d2"`) {
		t.Fatalf("pane two was told %q", got)
	}
	// Following nothing, the pane's own page decides at once.
	q := r.page(paneOne, "", 0)
	_, own := q.shows()
	q.do(decideAs("d3", own, `"approval":"ap1","allow":true`))
	if got := cs[0].hears(); !strings.Contains(got, `"d3"`) {
		t.Fatalf("pane one was told %q", got)
	}
}

// What a page is told a followed session takes is what it would be told of the terminal's own: a
// guest is offered neither decisions nor files, the owner both. Files sent to a followed session
// pass the terminal's own check, which is asked of them.
func TestFollowedSessionOffersWhatTheTerminalWould(t *testing.T) {
	both := `{"t":"begin","conv":7,"can":["send","queue","interrupt","decide","attach"],"session":{"agent":"claude-code","version":"2","id":"s1","cwd":"/w"}}`
	r, cs := paneLinksAs(t, both, []string{termA, paneOne})
	var asked [][]string
	check := func(paths []string) string {
		asked = append(asked, paths)
		if strings.HasPrefix(paths[0], "/secret") {
			return "invalid"
		}
		return ""
	}
	open := func(owner bool) *page {
		p := &page{t, r.hub.SubscribeAttach(termA, "", 0, check, owner)}
		t.Cleanup(p.sub.Close)
		return p
	}
	can := func(p *page) string { return fmt.Sprint(p.until("ready")[0]["can"]) }
	owner, guest := open(true), open(false)
	ownOwner, ownGuest := can(owner), can(guest)
	if ownOwner != "[send queue interrupt decide attach]" || ownGuest != "[send queue interrupt]" {
		t.Fatalf("of the terminal's own session: owner %s, guest %s", ownOwner, ownGuest)
	}
	r.hub.Follow(paneOne, termA)
	start := owner.until("ready")[0]
	if got := fmt.Sprint(start["can"]); got != ownOwner {
		t.Fatalf("the owner's page is offered %s of the pane", got)
	}
	if got := can(guest); got != ownGuest {
		t.Fatalf("the guest's page is offered %s of the pane", got)
	}
	epoch := start["epoch"].(string)
	owner.do(withFiles("send", "f1", epoch, "x", []string{"/secret/key"}))
	owner.answered("f1", false, "invalid")
	owner.do(withFiles("send", "f2", epoch, "x", []string{"/w/a"}))
	if got := cs[1].hears(); !strings.Contains(got, `"f2"`) || !strings.Contains(got, `"/w/a"`) {
		t.Fatalf("the pane's agent was told %q", got)
	}
	if !cs[0].silent() || !cs[1].silent() {
		t.Fatal("refused files reached an agent")
	}
	if fmt.Sprint(asked) != "[[/secret/key] [/w/a]]" {
		t.Fatalf("the check was asked %v", asked)
	}
}
