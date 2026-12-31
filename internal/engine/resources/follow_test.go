// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"hash/fnv"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/agent"
	"github.com/lem-app/lem/internal/engine/resources/internal/herdr"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

// fakeHerdr stands in for herdr: the server a client in front is attached to, where its focus is,
// and its events.
type fakeHerdr struct {
	mu      sync.Mutex
	client  herdr.Server // what the client in front is attached to
	focusAt herdr.Server // the server that answers where the focus is
	pane    string
	told    map[chan struct{}]struct{} // who is told of its events
	slow    int                        // the client in front that is given no answer
	// The clients in front that are given another answer: a server of their own with its pane, or
	// none, from the server they are attached to.
	apart map[int]place
	// The server that began the panes, where client is one that took its place as herdr updated.
	began herdr.Server
	// The shells the servers of clients in front say have the focus, whoever has them.
	says map[int]herdr.Shell
	// The server that has gone, and what a pane's shell is told by the one that took its place.
	gone   herdr.Server
	paneOf func() (herdr.Server, herdr.Shell, bool)
	asked  int // how often that was asked
}

// shellIn is the shell of a pane, by the server that began it.
func shellIn(srv herdr.Server, pane string) herdr.Shell {
	h := fnv.New32a()
	fmt.Fprint(h, srv, pane)
	return herdr.Shell{PID: 1<<20 + int(h.Sum32()>>12), Start: srv.Start}
}

func keyIn(srv herdr.Server, pane string) string { return paneKey(shellIn(srv, pane)) }

type place struct {
	srv  herdr.Server
	pane string
}

func (h *fakeHerdr) set(f func(h *fakeHerdr)) {
	h.mu.Lock()
	defer h.mu.Unlock()
	f(h)
	for ch := range h.told {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}

// end closes what a follower is told on, once. The caller holds h.mu.
func (h *fakeHerdr) end(ch chan struct{}) {
	if _, there := h.told[ch]; there {
		delete(h.told, ch)
		close(ch)
	}
}

func useFakeHerdr(t *testing.T, h *fakeHerdr) {
	t.Helper()
	wasFocus, wasChanges, wasRuns, wasPane := focusOf, changesOf, stillRuns, paneOfProcess
	t.Cleanup(func() { focusOf, changesOf, stillRuns, paneOfProcess = wasFocus, wasChanges, wasRuns, wasPane })
	stillRuns = func(pid int, start uint64) bool {
		h.mu.Lock()
		defer h.mu.Unlock()
		return herdr.Server{PID: pid, Start: start} != h.gone
	}
	paneOfProcess = func(context.Context, int) (herdr.Server, herdr.Shell, bool) {
		h.mu.Lock()
		defer h.mu.Unlock()
		if h.asked++; h.paneOf == nil {
			return herdr.Server{}, herdr.Shell{}, false
		}
		return h.paneOf()
	}
	h.told = map[chan struct{}]struct{}{}
	focusOf = func(ctx context.Context, front int, _ string) (herdr.Server, herdr.Shell, bool) {
		h.mu.Lock()
		defer h.mu.Unlock()
		if front == h.slow {
			h.mu.Unlock()
			<-ctx.Done()
			h.mu.Lock()
			return herdr.Server{}, herdr.Shell{}, false
		}
		if shell, ok := h.says[front]; ok {
			return h.apart[front].srv, shell, true
		}
		if p, ok := h.apart[front]; ok {
			return p.srv, shellIn(p.srv, p.pane), p.pane != ""
		}
		return h.focusAt, shellIn(cmp.Or(h.began, h.focusAt), h.pane), h.pane != ""
	}
	changesOf = func(ctx context.Context, front int, _ string) (herdr.Server, <-chan struct{}, bool) {
		h.mu.Lock()
		defer h.mu.Unlock()
		ch := make(chan struct{}, 1)
		h.told[ch] = struct{}{}
		context.AfterFunc(ctx, func() {
			h.mu.Lock()
			defer h.mu.Unlock()
			h.end(ch)
		})
		if p := h.apart[front]; p.pane != "" {
			return p.srv, ch, true
		}
		return h.client, ch, true
	}
}

func (e *env) followed(id string) string {
	e.m.followMu.Lock()
	defer e.m.followMu.Unlock()
	if f := e.m.follows[id]; f != nil {
		return f.key
	}
	return "none"
}

func (e *env) follows(t *testing.T, id, want string) {
	t.Helper()
	if !eventually(10*time.Second, func() bool { return e.followed(id) == want }) {
		t.Fatalf("follows %q, want %q", e.followed(id), want)
	}
}

// A terminal with herdr in front follows the pane in focus in herdr's server, and the focus as it
// moves; with herdr no longer in front, nothing.
func TestTerminalFollowsHerdrsFocus(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("Linux only")
	}
	e := newEnv(t)
	id := e.createTerminal("one")
	srv := herdr.Server{PID: 4242, Start: 7}
	h := &fakeHerdr{client: srv, focusAt: srv, pane: "w1:p1"}
	useFakeHerdr(t, h)
	front := &inFront{TerminalProvider: e.m.terminals, front: 4243}
	was := e.m.terminals
	e.m.terminals = front
	t.Cleanup(func() { e.m.terminals = was })

	_, stop := e.m.followFocus(id)
	e.follows(t, id, keyIn(srv, "w1:p1"))
	h.set(func(h *fakeHerdr) { h.pane = "w1:p2" })
	e.follows(t, id, keyIn(srv, "w1:p2"))
	stop()
	e.follows(t, id, "none")
}

// The pane of an agent is named by its shell: an agent in a pane of one server is never shown in a
// terminal whose herdr is another's, under the same pane name. Planted: a herdr in front whose
// server says the focus is on a pane of that name.
func TestPaneOfAnotherServerIsNotFollowed(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("Linux only")
	}
	e := newEnv(t)
	id := e.createTerminal("one")
	real := herdr.Server{PID: 4242, Start: 7}
	other := herdr.Server{PID: 5151, Start: 9}
	wasPane := paneOfProcess
	t.Cleanup(func() { paneOfProcess = wasPane })
	paneOfProcess = func(context.Context, int) (herdr.Server, herdr.Shell, bool) {
		return real, shellIn(real, "w1:p1"), true
	}
	agentKey, err := e.m.paneOf(context.Background(), 99)
	if err != nil {
		t.Fatal(err)
	}
	if srv, linked, _ := e.m.serverOf(agentKey); !linked || srv != real {
		t.Fatalf("the server of a pane an agent linked in: %v, %v", srv, linked)
	}

	h := &fakeHerdr{client: other, focusAt: other, pane: "w1:p1"}
	useFakeHerdr(t, h)
	was := e.m.terminals
	e.m.terminals = &inFront{TerminalProvider: was, front: 4243}
	t.Cleanup(func() { e.m.terminals = was })
	_, stop := e.m.followFocus(id)
	defer stop()
	e.follows(t, id, keyIn(other, "w1:p1"))
	if e.followed(id) == agentKey {
		t.Fatal("a pane of another server was taken for the agent's")
	}
	// The server asked where the focus is must be the one the client is attached to.
	h.set(func(h *fakeHerdr) { h.client, h.focusAt = other, real })
	e.follows(t, id, "")
	// The same process, begun at another time, is another server: its pid was used again.
	h.set(func(h *fakeHerdr) { h.focusAt = other })
	e.follows(t, id, keyIn(other, "w1:p1"))
	h.set(func(h *fakeHerdr) { h.focusAt = herdr.Server{PID: other.PID, Start: other.Start + 1} })
	e.follows(t, id, "")
	if paneKey(herdr.Shell{PID: 7, Start: 1}) == paneKey(herdr.Shell{PID: 7, Start: 2}) {
		t.Fatal("two starts of one pid name a pane alike")
	}
	// No herdr says where: no agent.
	paneOfProcess = func(context.Context, int) (herdr.Server, herdr.Shell, bool) {
		return herdr.Server{}, herdr.Shell{}, false
	}
	if _, err := e.m.paneOf(context.Background(), 99); err != agent.ErrNoTerminal {
		t.Fatalf("a process herdr does not place: %v", err)
	}
}

// Planted: the herdr in front of one terminal is a program that says the focus is on the shell of a
// pane another server has, where an agent is: before that agent links and after, and once the server
// that has it has updated in place. That terminal is never shown the agent, and the pane's own is.
func TestAServerNamesOnlyItsOwnPanes(t *testing.T) {
	liar := herdr.Server{PID: 5151, Start: 9}
	theirs := shellIn(oneHerdr, "w1:p1")
	h := &fakeHerdr{client: oneHerdr, focusAt: oneHerdr, pane: "w1:p1",
		apart: map[int]place{4244: {liar, "w1:p1"}}, says: map[int]herdr.Shell{4244: theirs}}
	e, ids, p := paned(t, h, "one", "liar")
	_, stop := e.m.followFocus(ids[1])
	t.Cleanup(stop)
	e.follows(t, ids[1], paneKey(theirs))
	e.agentInPane(oneHerdr, "w1:p1", "s1")
	if got := e.followed(ids[1]); got != "" {
		t.Fatalf("linked where the liar said: follows %q", got)
	}
	if slices.ContainsFunc(e.m.agents.Live(), func(s agent.Live) bool { return s.Terminal == ids[1] }) {
		t.Fatal("linked where the liar said: its terminal still shows the agent")
	}
	p.has(t, "linked", "s1 in "+ids[0])
	h.set(func(h *fakeHerdr) { h.says = nil })
	e.follows(t, ids[1], keyIn(liar, "w1:p1"))
	h.set(func(h *fakeHerdr) { h.says = map[int]herdr.Shell{4244: theirs} })
	e.follows(t, ids[1], "")
	p.stays(t, "said again", "s1 in "+ids[0])
	// The agent links between the liar's answer and what is made of it.
	e.m.followMu.Lock()
	f := e.m.follows[ids[1]]
	e.m.followMu.Unlock()
	if e.m.setFollowed(f, ids[1], liar, paneKey(theirs), time.Now()) || e.followed(ids[1]) != "" {
		t.Fatal("what was asked before the agent linked is believed after")
	}
	next := herdr.Server{PID: 6000, Start: 12}
	h.set(func(h *fakeHerdr) {
		h.client, h.focusAt, h.began, h.gone = next, next, oneHerdr, oneHerdr
		h.paneOf = func() (herdr.Server, herdr.Shell, bool) { return next, theirs, true }
		for ch := range h.told {
			h.end(ch)
		}
	})
	p.has(t, "updated in place", "")
	p.has(t, "attached again", "s1 in "+ids[0])
	p.stays(t, "said after the update", "s1 in "+ids[0])
	if got := e.followed(ids[1]); got != "" {
		t.Fatalf("the liar's terminal follows %q", got)
	}
}

// A pane is kept until its shell ends.
func TestPanesOfEndedShellsAreForgotten(t *testing.T) {
	e := newEnv(t)
	was := stillRuns
	t.Cleanup(func() { stillRuns = was })
	ended := shellIn(oneHerdr, "w1:p1")
	stillRuns = func(pid int, start uint64) bool { return herdr.Shell{PID: pid, Start: start} != ended }
	e.m.keepPane(ended, oneHerdr)
	e.m.keepPane(shellIn(oneHerdr, "w1:p2"), oneHerdr)
	e.m.keepPane(shellIn(oneHerdr, "w1:p3"), oneHerdr)
	if _, there := e.m.panes[paneKey(ended)]; there || len(e.m.panes) != 2 {
		t.Fatalf("kept %v", e.m.panes)
	}
}

// herdr updates in place: another process has the panes, with the shells and the agents in them as
// they were. The link made under the one before is shown again, in the list and to a page.
func TestAServerReplacedKeepsItsPanes(t *testing.T) {
	h := &fakeHerdr{client: oneHerdr, focusAt: oneHerdr, pane: "w1:p1"}
	e, ids, p := paned(t, h, "one")
	id := ids[0]
	e.agentInPane(oneHerdr, "w1:p1", "s1")
	e.agentInPane(oneHerdr, "w1:p2", "s2")
	p.has(t, "before", "s1 in "+id)
	a, err := e.m.openAgent(e.lease(trm(id), protocol.ActTerminalAttach), trm(id), "", "", 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(a.Close)
	starts := make(chan string, 16)
	go a.starts(func(session string) { starts <- session })
	shows := func(want string) {
		t.Helper()
		for late := time.After(10 * time.Second); ; {
			select {
			case got := <-starts:
				if got == want {
					return
				}
			case <-late:
				t.Fatalf("the page is never shown %q", want)
			}
		}
	}
	shows("s1")
	h.set(func(h *fakeHerdr) {
		h.began, h.gone, h.client = oneHerdr, oneHerdr, herdr.Server{PID: 6000, Start: 12}
		h.focusAt = h.client
		h.paneOf = func() (herdr.Server, herdr.Shell, bool) { return h.client, shellIn(oneHerdr, h.pane), true }
		for ch := range h.told {
			h.end(ch)
		}
	})
	shows("")
	shows("s1")
	p.stays(t, "after", "s1 in "+id)
	h.set(func(h *fakeHerdr) { h.pane = "w1:p2" })
	shows("s2")
	p.has(t, "the focus moved after", "s2 in "+id)
}

// With the shell in front, nothing is followed, and herdr is not asked.
func TestNoHerdrInFrontFollowsNothing(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("Linux only")
	}
	e := newEnv(t)
	id := e.createTerminal("one")
	h := &fakeHerdr{client: herdr.Server{PID: 1}, focusAt: herdr.Server{PID: 1}, pane: "w1:p1"}
	useFakeHerdr(t, h)
	asked := make(chan struct{}, 1)
	changesOf = func(context.Context, int, string) (herdr.Server, <-chan struct{}, bool) {
		asked <- struct{}{}
		return herdr.Server{}, nil, false
	}
	_, stop := e.m.followFocus(id)
	defer stop()
	e.follows(t, id, "")
	select {
	case <-asked:
		t.Fatal("herdr was asked with the shell in front")
	case <-time.After(2 * followTick):
	}
}

// Planted: a program in a pane that moves herdr's focus without pause. herdr is asked where the
// focus is at most once in each focusFloor, however often it tells of a change.
func TestFocusIsAskedAtMostSoOften(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("Linux only")
	}
	e := newEnv(t)
	id := e.createTerminal("one")
	srv := herdr.Server{PID: 4242, Start: 7}
	h := &fakeHerdr{client: srv, focusAt: srv, pane: "w1:p1"}
	useFakeHerdr(t, h)
	fake := focusOf
	var asked atomic.Int64
	focusOf = func(ctx context.Context, front int, home string) (herdr.Server, herdr.Shell, bool) {
		asked.Add(1)
		return fake(ctx, front, home)
	}
	was := e.m.terminals
	e.m.terminals = &inFront{TerminalProvider: was, front: 4243}
	t.Cleanup(func() { e.m.terminals = was })
	_, stop := e.m.followFocus(id)
	defer stop()
	e.follows(t, id, keyIn(srv, "w1:p1"))
	n := 0
	began := time.Now()
	for time.Since(began) < time.Second {
		n++
		pane := "w1:p" + strconv.Itoa(1+n%2)
		h.set(func(h *fakeHerdr) { h.pane = pane })
		time.Sleep(time.Millisecond)
	}
	got, most := asked.Load(), int64(time.Since(began)/focusFloor)+2
	if got > most {
		t.Fatalf("asked %d times in a second of %d changes, at most %d", got, n, most)
	}
}

// fronts is the terminal service, with the program in front of each terminal said to be the one here.
type fronts struct {
	provider.TerminalProvider
	of sync.Map
}

func (p *fronts) FolderInFront(_ context.Context, id string) (string, string, int, error) {
	front, _ := p.of.Load(id)
	pid, _ := front.(int)
	return "/", "/", pid, nil
}

// inFolder has every terminal work in one folder, and says nothing of what is in front.
type inFolder struct {
	provider.TerminalProvider
	folder string
}

func (p *inFolder) TakesFolders(context.Context) bool { return true }

func (p *inFolder) Folder(context.Context, string) (string, string, error) {
	return p.folder, "/", nil
}

// paned is an env whose terminals named have a client of herdr h in front, and a list being read.
func paned(t *testing.T, h *fakeHerdr, names ...string) (e *env, ids []string, p *SessionsPage) {
	t.Helper()
	if runtime.GOOS != "linux" {
		t.Skip("Linux only")
	}
	e = newEnv(t)
	e.m.cfg.AgentView = func() bool { return true }
	useFakeHerdr(t, h)
	f := &fronts{TerminalProvider: e.m.terminals}
	e.m.terminals = f
	for _, name := range names {
		ids = append(ids, e.createTerminal(name))
	}
	slices.Sort(ids) // two made in one millisecond are in no order
	for i, id := range ids {
		f.of.Store(id, 4243+i)
	}
	return e, ids, e.sessions(e.createTerminal("read"))
}

func (e *env) sessions(id string) *SessionsPage { return e.sessionsOf(id, false) }

func (e *env) sessionsOf(id string, every bool) *SessionsPage {
	e.t.Helper()
	p, err := e.m.openSessions(e.lease(trm(id), protocol.ActTerminalAttach), trm(id), every)
	if err != nil {
		e.t.Fatal(err)
	}
	e.t.Cleanup(p.Close)
	return p
}

// agentLive has an agent say it is session id, and waits until the engine has it.
func (e *env) agentLive(in, id string) (say func(lines ...string), end func()) {
	e.t.Helper()
	say, end = e.agentUntil(in)
	say(agentBegins(id, "/w/"+id)...)
	if !eventually(10*time.Second, func() bool {
		return slices.ContainsFunc(e.m.agents.Live(), func(s agent.Live) bool { return s.ID == id })
	}) {
		e.t.Fatal("no session")
	}
	return say, end
}

func rowsOf(l sessionList) string {
	rows := []string{}
	for _, s := range l.Sessions {
		in := s.Terminal
		if s.Session != "" {
			in = strings.Join(s.Terminals, "+")
		}
		rows = append(rows, s.Title+" in "+in)
	}
	slices.Sort(rows)
	return strings.Join(rows, ", ")
}

// has reads lists until one is as want says, "" for no session.
func (p *SessionsPage) has(t *testing.T, what, want string) {
	t.Helper()
	p.until(t, what, func(l sessionList) bool { return rowsOf(l) == want })
}

// stays makes lists for longer than a follower that stopped, or a holder asked again, takes to
// tell: each is as want says.
func (p *SessionsPage) stays(t *testing.T, what, want string) {
	t.Helper()
	for end := time.Now().Add(followTick + time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		p.followPanes()
		var l sessionList
		if err := json.Unmarshal(p.line(), &l); err != nil || rowsOf(l) != want {
			t.Fatalf("%s: %q, not %q (%v)", what, rowsOf(l), want, err)
		}
	}
}

// agentInPane is agentLive for an agent in a pane, linked as paneOf had said where it is.
func (e *env) agentInPane(srv herdr.Server, pane, id string) (say func(lines ...string), end func()) {
	e.t.Helper()
	e.m.keepPane(shellIn(srv, pane), srv)
	return e.agentLive(keyIn(srv, pane), id)
}

var oneHerdr = herdr.Server{PID: 4242, Start: 7}

// An agent in a pane of herdr is in the list, from the first one on, though no page ever read its
// terminal's agent; a page that comes to read it and goes changes nothing. It goes from the list
// when the focus is on a pane without an agent, and when it ends.
func TestAPanesSessionIsListedWithNoPageOnIt(t *testing.T) {
	h := &fakeHerdr{client: oneHerdr, focusAt: oneHerdr, pane: "w1:p1"}
	e, ids, p := paned(t, h, "one")
	id := ids[0]
	_, end := e.agentLive(keyIn(oneHerdr, "w1:p1"), "s1")
	row := "s1 in " + id
	if l, err := p.list(t); err != nil || rowsOf(l) != row {
		t.Fatalf("the first list: %q, %v", rowsOf(l), err)
	}
	p.stays(t, "with no page on it", row)
	a, err := e.m.openAgent(e.lease(trm(id), protocol.ActTerminalAttach), trm(id), "", "", 0)
	if err != nil {
		t.Fatal(err)
	}
	p.stays(t, "with a page on it", row)
	a.Close()
	p.stays(t, "after that page", row)
	h.set(func(h *fakeHerdr) { h.pane = "w1:p2" })
	p.has(t, "the focus elsewhere", "")
	h.set(func(h *fakeHerdr) { h.pane = "w1:p1" })
	p.has(t, "the focus back", row)
	end()
	p.has(t, "it ended", "")
}

// One session is one row, by the terminal made first of those that show it, however often it is
// asked. Planted: the focus moves, and herdr is slow to tell the one terminal of it: no list has
// the session that was shown before under the other.
func TestASessionInTwoTerminalsIsListedOnce(t *testing.T) {
	for _, slow := range []int{4243, 4244} {
		h := &fakeHerdr{client: oneHerdr, focusAt: oneHerdr, pane: "w1:p1"}
		e, ids, p := paned(t, h, "one", "two")
		e.agentLive(keyIn(oneHerdr, "w1:p1"), "s1")
		e.agentLive(keyIn(oneHerdr, "w1:p2"), "s2")
		first, second := "s1 in "+ids[0], "s2 in "+ids[0]
		if l, err := p.list(t); err != nil || rowsOf(l) != first {
			t.Fatalf("the first list: %q, %v", rowsOf(l), err)
		}
		p.stays(t, "in two terminals", first)
		h.set(func(h *fakeHerdr) { h.slow, h.pane = slow, "w1:p2" })
		for {
			l, err := p.list(t)
			if got := rowsOf(l); err != nil || got != first && got != second {
				t.Fatalf("client %d slow: %q, %v", slow, got, err)
			} else if got == second {
				break
			}
		}
		// The terminal that has the row ends: the other still shows the session.
		h.set(func(h *fakeHerdr) { h.slow = 0 })
		if o := e.op(randomID(), resource.OpTerminalStop, trm(ids[0]), `{}`); o.State != resource.OpSucceeded {
			t.Fatal(o.Error)
		}
		p.has(t, "the first terminal ended", "s2 in "+ids[1])
		if o := e.op(randomID(), resource.OpTerminalStop, trm(ids[1]), `{}`); o.State != resource.OpSucceeded {
			t.Fatal(o.Error)
		}
		p.has(t, "both ended", "")
		e.follows(t, ids[0], "none")
		p.Close()
	}
}

// Terminals are followed for the list only while one is read and an agent is in some pane; the
// last page to go ends it, and no terminal shows a pane then.
func TestPanesAreFollowedOnlyForAReader(t *testing.T) {
	h := &fakeHerdr{client: oneHerdr, focusAt: oneHerdr, pane: "w1:p1"}
	e, ids, p := paned(t, h, "one", "two")
	following := func() int {
		e.m.followMu.Lock()
		defer e.m.followMu.Unlock()
		return len(e.m.follows)
	}
	e.agentLive(ids[1], "own")
	p.has(t, "an agent in no pane", "own in "+ids[1])
	if n := following(); n != 0 {
		t.Fatalf("%d terminals followed with no agent in a pane", n)
	}
	key := keyIn(oneHerdr, "w1:p1")
	_, end := e.agentLive(key, "s1")
	p.has(t, "one in a pane", "s1 in "+ids[0])
	if n := following(); n != 3 {
		t.Fatalf("%d of 3 terminals followed", n)
	}
	q := e.sessions(ids[1])
	q.has(t, "another page", "s1 in "+ids[0])
	p.Close()
	q.stays(t, "one page left", "s1 in "+ids[0])
	q.Close()
	if n := following(); n != 0 {
		t.Fatalf("%d terminals followed for nobody", n)
	}
	if !eventually(10*time.Second, func() bool {
		return !slices.ContainsFunc(e.m.agents.Live(), func(s agent.Live) bool { return s.In == key && s.Terminal != key })
	}) {
		t.Fatal("a terminal nobody reads or follows still shows the pane")
	}
	r := e.sessions(ids[1])
	if l, err := r.list(t); err != nil || rowsOf(l) != "s1 in "+ids[0] {
		t.Fatalf("a page that comes later: %q, %v", rowsOf(l), err)
	}
	end()
	r.has(t, "none in a pane", "own in "+ids[1])
	if n := following(); n != 0 {
		t.Fatalf("%d terminals followed after the pane's agent ended", n)
	}
}

// starts tells the session of each start a page is sent, "" for none, until the page ends.
func (p *AgentPage) starts(told func(session string)) {
	for {
		line, err := p.Next()
		if err != nil {
			return
		}
		var l struct {
			Kind    string
			Session struct{ ID string }
		}
		if json.Unmarshal(line, &l) == nil && l.Kind == "start" {
			told(l.Session.ID)
		}
	}
}

// A server's focus moves its own terminals alone. Planted: a guest who types in a terminal of
// another server, with a pane of the same name; a server with the first one's process number, begun
// at another time; and a shell. None is ever shown what the first server's panes have.
func TestAServersFocusMovesItsOwnTerminalsAlone(t *testing.T) {
	other, again := herdr.Server{PID: 5151, Start: 9}, herdr.Server{PID: oneHerdr.PID, Start: oneHerdr.Start + 1}
	h := &fakeHerdr{client: oneHerdr, focusAt: oneHerdr, pane: "w1:p1",
		apart: map[int]place{4244: {other, "w1:p1"}, 4245: {again, "w1:p1"}}}
	e, ids, p := paned(t, h, "one", "other", "again")
	guests, shell := ids[1], p.ref.ID
	e.agentLive(keyIn(oneHerdr, "w1:p1"), "s1")
	e.agentLive(keyIn(oneHerdr, "w1:p2"), "s2")
	e.agentLive(keyIn(other, "w1:p1"), "theirs")
	e.agentLive(keyIn(again, "w1:p1"), "later")
	f := e.m.terminals.(*fronts)
	e.m.terminals = f.TerminalProvider
	if o := e.grantShare(shrA, guests, guest.Subject, protocol.RoleTerminalTypist, time.Hour, "Grace"); o.State != resource.OpSucceeded {
		t.Fatal(o.Error)
	}
	guestTypes(e, shrA, guests)
	e.m.terminals = f

	var mu sync.Mutex
	shown := map[string]map[string]bool{}
	for id, l := range map[string]*fakeLease{
		guests: e.guestLease(guest, shrA, trm(guests), protocol.ActTerminalAttach),
		ids[2]: e.lease(trm(ids[2]), protocol.ActTerminalAttach),
		shell:  e.lease(trm(shell), protocol.ActTerminalAttach),
	} {
		a, err := e.m.openAgent(l, trm(id), "", "", 0)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(a.Close)
		mu.Lock()
		shown[id] = map[string]bool{}
		mu.Unlock()
		go a.starts(func(session string) {
			mu.Lock()
			defer mu.Unlock()
			shown[id][session] = true
		})
	}
	rest := ", theirs in " + guests
	p.has(t, "each its own", "later in "+ids[2]+", s1 in "+ids[0]+rest)
	for i := range 6 {
		pane := []string{"w1:p2", "w1:p1"}[i%2]
		h.set(func(h *fakeHerdr) { h.pane = pane })
		e.follows(t, ids[0], keyIn(oneHerdr, pane))
	}
	p.stays(t, "each its own after the moves", "later in "+ids[2]+", s1 in "+ids[0]+rest)
	mu.Lock()
	defer mu.Unlock()
	for id, want := range map[string]string{guests: "theirs", ids[2]: "later", shell: ""} {
		delete(shown[id], "")
		if len(shown[id]) > 1 || want != "" && !shown[id][want] || want == "" && len(shown[id]) != 0 {
			t.Errorf("shown %v, not %q alone", shown[id], want)
		}
	}
}

// Planted: a terminal of the server whose own client is told no pane. The focus the server tells
// another terminal is not given to it.
func TestATerminalToldNoPaneIsNotMoved(t *testing.T) {
	h := &fakeHerdr{client: oneHerdr, focusAt: oneHerdr, pane: "w1:p1"}
	e, ids, _ := paned(t, h, "one", "two")
	for _, id := range ids {
		_, stop := e.m.followFocus(id)
		defer stop()
		e.follows(t, id, keyIn(oneHerdr, "w1:p1"))
	}
	h.set(func(h *fakeHerdr) { h.apart = map[int]place{4244: {}} })
	e.follows(t, ids[1], "")
	h.set(func(h *fakeHerdr) { h.pane = "w1:p2" })
	e.follows(t, ids[0], keyIn(oneHerdr, "w1:p2"))
	if key := e.followed(ids[1]); key != "" {
		t.Fatalf("a terminal told no pane follows %q", key)
	}
}

// Planted: a follower that was stopped has its answer only now. It moves neither its terminal,
// which has another by then, nor any other of the server.
func TestAStoppedFollowerMovesNothing(t *testing.T) {
	h := &fakeHerdr{client: oneHerdr, focusAt: oneHerdr, pane: "w1:p1"}
	e, ids, _ := paned(t, h, "one", "two")
	_, stop := e.m.followFocus(ids[0])
	e.m.followMu.Lock()
	stopped := e.m.follows[ids[0]]
	e.m.followMu.Unlock()
	stop()
	for _, id := range ids {
		_, stop := e.m.followFocus(id)
		defer stop()
		e.follows(t, id, keyIn(oneHerdr, "w1:p1"))
	}
	e.m.setFollowed(stopped, ids[0], oneHerdr, keyIn(oneHerdr, "w1:p2"), time.Now().Add(time.Minute))
	for _, id := range ids {
		if key := e.followed(id); key != keyIn(oneHerdr, "w1:p1") {
			t.Fatalf("a stopped follower had a terminal follow %q", key)
		}
	}
}

// Planted: a page that ends just as its next list is made. It has nothing followed after that.
func TestAPageThatEndedFollowsNothing(t *testing.T) {
	h := &fakeHerdr{client: oneHerdr, focusAt: oneHerdr, pane: "w1:p1"}
	e, ids, p := paned(t, h, "one")
	p.Close()
	p.setPanes(map[string]bool{ids[0]: true})
	if got := e.followed(ids[0]); got != "none" {
		t.Fatalf("followed for a page that ended: %q", got)
	}
}

// Planted: each of a server's terminals has a follower whose answer moves them all. None is moved
// from pane to pane, and its pages started again, twice within a focusFloor by two of them.
func TestTwoFollowersMoveATerminalAtMostSoOften(t *testing.T) {
	h := &fakeHerdr{client: oneHerdr, focusAt: oneHerdr, pane: "w1:p1"}
	e, ids, _ := paned(t, h, "one", "two")
	var by []*follower
	for _, id := range ids {
		_, stop := e.m.followFocus(id)
		defer stop()
		e.follows(t, id, keyIn(oneHerdr, "w1:p1"))
		e.m.followMu.Lock()
		by = append(by, e.m.follows[id])
		e.m.followMu.Unlock()
	}
	// Later than anything the followers themselves ask while the test runs.
	asked := time.Now().Add(time.Hour)
	for _, c := range []struct {
		by      int
		pane    string
		after   time.Duration
		moved   bool
		follows string
	}{
		{1, "w1:p2", 0, true, "w1:p2"},
		{0, "w1:p3", focusFloor - 1, false, "w1:p2"},
		{0, "w1:p2", focusFloor - 1, true, "w1:p2"},
		{0, "w1:p3", focusFloor, true, "w1:p3"},
	} {
		if moved := e.m.setFollowed(by[c.by], ids[c.by], oneHerdr, keyIn(oneHerdr, c.pane), asked.Add(c.after)); moved != c.moved {
			t.Fatalf("%s after %v: moved %v", c.pane, c.after, moved)
		}
		for _, id := range ids {
			if key := e.followed(id); key != keyIn(oneHerdr, c.follows) {
				t.Fatalf("%s after %v: follows %q, not %q", c.pane, c.after, key, c.follows)
			}
		}
	}
}

// Planted: a server's focus that moved just before every answer, so that each is refused, and the
// shell in front again. The terminal lets go of the pane all the same, at the next followTick.
func TestARefusedFollowerStillAsksWhatIsInFront(t *testing.T) {
	h := &fakeHerdr{client: oneHerdr, focusAt: oneHerdr, pane: "w1:p1"}
	e, ids, _ := paned(t, h, "one")
	id := ids[0]
	fake := focusOf
	var asked atomic.Int64
	focusOf = func(ctx context.Context, front int, home string) (herdr.Server, herdr.Shell, bool) {
		asked.Add(1)
		return fake(ctx, front, home)
	}
	_, stop := e.m.followFocus(id)
	defer stop()
	e.follows(t, id, keyIn(oneHerdr, "w1:p1"))
	e.m.followMu.Lock()
	e.m.follows[id].moved = time.Now().Add(time.Hour)
	e.m.followMu.Unlock()
	h.set(func(h *fakeHerdr) { h.pane = "w1:p2" })
	// The second question from here on is asked because the first one's answer was refused.
	before := asked.Load()
	if !eventually(10*time.Second, func() bool { return asked.Load() >= before+2 }) {
		t.Fatal("a refused follower does not ask again")
	}
	if key := e.followed(id); key != keyIn(oneHerdr, "w1:p1") {
		t.Fatalf("the answer was not refused: follows %q", key)
	}
	e.m.terminals.(*fronts).of.Store(id, 0)
	if !eventually(2*followTick, func() bool { return e.followed(id) == "" }) {
		t.Fatalf("follows %q, %v after the shell came back in front", e.followed(id), 2*followTick)
	}
}
