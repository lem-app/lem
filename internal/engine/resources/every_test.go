// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"cmp"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/engine/resources/agent"
	"github.com/lem-app/lem/internal/engine/resources/internal/herdr"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Asked for every pane, a page has each session once, whatever has the focus and however many
// terminals show it, the one made first first: those of a herdr's panes, a terminal's own behind
// it, and those of another herdr. One of a herdr that no terminal shows is left out.
func TestEveryPanesSessionIsListedOnce(t *testing.T) {
	other, unseen := herdr.Server{PID: 5151, Start: 9}, herdr.Server{PID: 6161, Start: 3}
	h := &fakeHerdr{client: oneHerdr, focusAt: oneHerdr, pane: "w1:p1", apart: map[int]place{4245: {other, "w1:p1"}}}
	e, ids, plain := paned(t, h, "one", "two", "three")
	e.agentInPane(oneHerdr, "w1:p1", "s1")
	_, end := e.agentInPane(oneHerdr, "w1:p2", "s2")
	e.agentInPane(other, "w1:p1", "theirs")
	e.agentInPane(unseen, "w1:p1", "unseen")
	e.agentLive(ids[0], "own")
	p := e.sessionsOf(plain.ref.ID, true)
	both := ids[0] + "+" + ids[1]
	want := "own in " + ids[0] + ", s1 in " + both + ", s2 in " + both + ", theirs in " + ids[2]
	l, err := p.list(t)
	if err != nil || rowsOf(l) != want {
		t.Fatalf("the first list: %q, %v", rowsOf(l), err)
	}
	keys := map[string]string{}
	for _, s := range l.Sessions {
		keys[s.Session] = s.Title
		if s.Terminal != s.Terminals[0] {
			t.Errorf("%s is in %s, of %v", s.Title, s.Terminal, s.Terminals)
		}
	}
	if len(keys) != 4 {
		t.Fatalf("keys of four sessions: %v", keys)
	}
	h.set(func(h *fakeHerdr) { h.pane = "w1:p2" })
	plain.has(t, "the focus moved, without the word", "s2 in "+ids[0]+", theirs in "+ids[2])
	p.stays(t, "the focus moved", want)
	end()
	p.has(t, "one ended", "own in "+ids[0]+", s1 in "+both+", theirs in "+ids[2])
	h.set(func(h *fakeHerdr) { h.pane = "w1:p1" })
	plain.has(t, "the focus back", "s1 in "+ids[0]+", theirs in "+ids[2])
	e.m.terminals.(*fronts).of.Store(ids[0], 0)
	p.has(t, "herdr no longer in front of one", "own in "+ids[0]+", s1 in "+ids[1]+", theirs in "+ids[2])
}

// Planted: more terminals on one herdr than a row names.
func TestARowNamesOnlySoManyTerminals(t *testing.T) {
	h := &fakeHerdr{client: oneHerdr, focusAt: oneHerdr, pane: "w1:p1"}
	names := make([]string, wire.MaxSessionTerminals+1)
	for i := range names {
		names[i] = fmt.Sprintf("t%d", i)
	}
	e, ids, p := paned(t, h, names...)
	e.agentInPane(oneHerdr, "w1:p2", "s1")
	e.sessionsOf(p.ref.ID, true).has(t, "in nine terminals", "s1 in "+strings.Join(ids[:wire.MaxSessionTerminals], "+"))
}

// Without the word a list is byte for byte what it was before there was one, whatever the sessions'
// keys and however many panes have a session.
func TestFocusedListIsAsItWas(t *testing.T) {
	h := &fakeHerdr{client: oneHerdr, focusAt: oneHerdr, pane: "w1:p1"}
	e, ids, p := paned(t, h, "one", "two")
	e.agentInPane(oneHerdr, "w1:p1", "s1")
	e.agentInPane(oneHerdr, "w1:p2", "s2")
	e.agentLive(p.ref.ID, "own")
	since := map[string]int64{}
	for _, s := range e.m.agents.Apart() {
		since[s.ID] = s.Since.UnixMilli()
	}
	rows := []struct{ id, in string }{{"s1", ids[0]}, {"own", p.ref.ID}}
	slices.SortFunc(rows, func(a, b struct{ id, in string }) int {
		return cmp.Or(cmp.Compare(since[b.id], since[a.id]), cmp.Compare(a.in, b.in))
	})
	var want []string
	for _, r := range rows {
		want = append(want, fmt.Sprintf(`{"terminal":%q,"title":%q,"folder":%q,"state":"idle","since":%d}`, r.in, r.id, "/w/"+r.id, since[r.id]))
	}
	line, err := p.Next()
	if got := `{"sessions":[` + strings.Join(want, ",") + `],"more":false}` + "\n"; err != nil || string(line) != got {
		t.Fatalf("%s, %v, not %s", line, err, got)
	}
}

// herdr updated in place: the server the pane was linked under is gone, and the pane is asked for
// again, of the agent's process. A server that is there is not asked again, however often a list is
// made.
func TestAPanesServerIsAskedForAgainOnceGone(t *testing.T) {
	h := &fakeHerdr{client: oneHerdr, focusAt: oneHerdr, pane: "w1:p9"}
	e, ids, plain := paned(t, h, "one")
	e.agentInPane(oneHerdr, "w1:p1", "s1")
	p := e.sessionsOf(plain.ref.ID, true)
	p.has(t, "before", "s1 in "+ids[0])
	p.stays(t, "with its server there", "s1 in "+ids[0])
	next := herdr.Server{PID: 6000, Start: 12}
	h.set(func(h *fakeHerdr) {
		if h.asked != 0 {
			t.Errorf("asked %d times where a pane is that was known", h.asked)
		}
		h.client, h.focusAt, h.began, h.gone = next, next, oneHerdr, oneHerdr
		h.paneOf = func() (herdr.Server, herdr.Shell, bool) { return next, shellIn(oneHerdr, "w1:p1"), true }
		for ch := range h.told {
			h.end(ch)
		}
	})
	if !eventually(4*followTick, func() bool { return slices.Equal(e.m.showing(next), ids) }) {
		t.Fatal("the terminal never shows the new server")
	}
	p.stays(t, "after", "s1 in "+ids[0])
	// Planted: the process is in another pane by now, by herdr's word. It is not taken for this one's.
	h.set(func(h *fakeHerdr) {
		h.gone = next
		h.paneOf = func() (herdr.Server, herdr.Shell, bool) { return next, shellIn(oneHerdr, "w1:p2"), true }
	})
	p.has(t, "another pane's word", "")
}

// Planted: 65 sessions, all of one terminal's herdr and all since the same moment. 64 are listed, the
// same ones each time, and the page is told that there are others.
func TestOneTerminalsSessionsAreBounded(t *testing.T) {
	made := func(from int) (rows []SessionRow) {
		for i := range wire.MaxSessions + 1 {
			key := fmt.Sprintf("%016x", (i+from)%(wire.MaxSessions+1))
			rows = append(rows, SessionRow{Session: key, Terminal: "trm_1", Terminals: []string{"trm_1"}, State: agent.Idle})
		}
		return rows
	}
	line := encodeSessions(made(0), nil)
	var l sessionList
	if err := json.Unmarshal(line, &l); err != nil || len(l.Sessions) != wire.MaxSessions || !l.More {
		t.Fatalf("%d rows, more %v, %v", len(l.Sessions), l.More, err)
	}
	if again := encodeSessions(made(30), nil); string(again) != string(line) {
		t.Fatal("the same sessions in another order are another list")
	}
}

// Nothing of herdr's goes to a page, in either list: no pane, process or server, by name or number.
func TestNothingOfThePaneIsListed(t *testing.T) {
	h := &fakeHerdr{client: oneHerdr, focusAt: oneHerdr, pane: "w1:p1"}
	e, _, plain := paned(t, h, "one")
	e.agentInPane(oneHerdr, "w1:p1", "s1")
	e.agentInPane(oneHerdr, "w1:p2", "s2")
	for _, p := range []*SessionsPage{plain, e.sessionsOf(plain.ref.ID, true)} {
		line, err := p.Next()
		var l struct {
			Sessions []map[string]any
		}
		if err != nil || json.Unmarshal(line, &l) != nil || len(l.Sessions) == 0 {
			t.Fatalf("%s: %v", line, err)
		}
		for _, row := range l.Sessions {
			for name := range row {
				if !slices.Contains([]string{"session", "terminal", "terminals", "title", "folder", "state", "since"}, name) {
					t.Errorf("a row says %q", name)
				}
			}
		}
		for _, s := range e.m.agents.Apart() {
			for _, secret := range []string{panePrefix, "w1:p", strings.TrimPrefix(s.In, panePrefix), fmt.Sprintf(`"%d"`, s.PID)} {
				if strings.Contains(string(line), secret) {
					t.Errorf("a list says %q: %s", secret, line)
				}
			}
		}
	}
}

// Planted: one of two terminals that show a pane ends, and something still follows its focus.
func TestATerminalThatEndedShowsNothing(t *testing.T) {
	h := &fakeHerdr{client: oneHerdr, focusAt: oneHerdr, pane: "w1:p1"}
	e, ids, plain := paned(t, h, "one", "two")
	e.agentInPane(oneHerdr, "w1:p2", "s1")
	p := e.sessionsOf(plain.ref.ID, true)
	p.has(t, "in both", "s1 in "+ids[0]+"+"+ids[1])
	_, unfollow := e.m.followFocus(ids[0])
	t.Cleanup(unfollow)
	if o := e.op(randomID(), "terminal.stop", trm(ids[0]), `{}`); o.Error != nil {
		t.Fatal(o.Error)
	}
	p.has(t, "one ended", "s1 in "+ids[1])
	// An agent's link may outlast its terminal by a moment.
	if in := e.m.terminalsOf([]agent.Live{{In: ids[0]}, {In: ids[1]}}); len(in[0]) != 0 || len(in[1]) != 1 {
		t.Fatalf("the terminals of a session in one that ended, and of one in another: %v", in)
	}
	if _, err := e.m.openSessions(e.lease(machine, protocol.ActSessionsList), machine, true); err != nil {
		t.Fatalf("the machine's own permit: %v", err)
	}
}
