// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"runtime"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/agent"
	"github.com/lem-app/lem/internal/engine/resources/internal/herdr"
)

// fakeHerdr stands in for herdr: the server a client in front is attached to, where its focus is,
// and its events.
type fakeHerdr struct {
	mu      sync.Mutex
	client  herdr.Server // what the client in front is attached to
	focusAt herdr.Server // the server that answers where the focus is
	pane    string
	changed chan struct{}
}

func (h *fakeHerdr) set(f func(h *fakeHerdr)) {
	h.mu.Lock()
	f(h)
	h.mu.Unlock()
	select {
	case h.changed <- struct{}{}:
	default:
	}
}

func useFakeHerdr(t *testing.T, h *fakeHerdr) {
	t.Helper()
	wasFocus, wasChanges := focusOf, changesOf
	t.Cleanup(func() { focusOf, changesOf = wasFocus, wasChanges })
	focusOf = func(context.Context, int, string) (herdr.Server, string, bool) {
		h.mu.Lock()
		defer h.mu.Unlock()
		return h.focusAt, h.pane, h.pane != ""
	}
	changesOf = func(ctx context.Context, _ int, _ string) (herdr.Server, <-chan struct{}, bool) {
		h.mu.Lock()
		defer h.mu.Unlock()
		ch := make(chan struct{}, 1)
		go func() {
			defer close(ch)
			for {
				select {
				case <-ctx.Done():
					return
				case <-h.changed:
					select {
					case ch <- struct{}{}:
					default:
					}
				}
			}
		}()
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
	h := &fakeHerdr{client: srv, focusAt: srv, pane: "w1:p1", changed: make(chan struct{}, 1)}
	useFakeHerdr(t, h)
	front := &inFront{TerminalProvider: e.m.terminals, front: 4243}
	was := e.m.terminals
	e.m.terminals = front
	t.Cleanup(func() { e.m.terminals = was })

	stop := e.m.followFocus(id)
	e.follows(t, id, paneKey(srv, "w1:p1"))
	h.set(func(h *fakeHerdr) { h.pane = "w1:p2" })
	e.follows(t, id, paneKey(srv, "w1:p2"))
	stop()
	e.follows(t, id, "none")
}

// The pane of an agent is named with its server, by the process the kernel says listens: an agent
// in a pane of one server is never shown in a terminal whose herdr is another's, under the same
// pane name. Planted: a herdr in front whose server says the focus is on a pane of that name.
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
	paneOfProcess = func(context.Context, int) (herdr.Server, string, bool) { return real, "w1:p1", true }
	agentKey, err := e.m.paneOf(context.Background(), 99)
	if err != nil {
		t.Fatal(err)
	}

	h := &fakeHerdr{client: other, focusAt: other, pane: "w1:p1", changed: make(chan struct{}, 1)}
	useFakeHerdr(t, h)
	was := e.m.terminals
	e.m.terminals = &inFront{TerminalProvider: was, front: 4243}
	t.Cleanup(func() { e.m.terminals = was })
	stop := e.m.followFocus(id)
	defer stop()
	e.follows(t, id, paneKey(other, "w1:p1"))
	if e.followed(id) == agentKey {
		t.Fatal("a pane of another server was taken for the agent's")
	}
	// The server asked where the focus is must be the one the client is attached to.
	h.set(func(h *fakeHerdr) { h.client, h.focusAt = other, real })
	e.follows(t, id, "")
	// The same process, begun at another time, is another server: its pid was used again.
	h.set(func(h *fakeHerdr) { h.focusAt = other })
	e.follows(t, id, paneKey(other, "w1:p1"))
	h.set(func(h *fakeHerdr) { h.focusAt = herdr.Server{PID: other.PID, Start: other.Start + 1} })
	e.follows(t, id, "")
	if paneKey(other, "w1:p1") == paneKey(herdr.Server{PID: other.PID, Start: other.Start + 1}, "w1:p1") {
		t.Fatal("two starts of one pid name a pane alike")
	}
	// No herdr says where: no agent.
	paneOfProcess = func(context.Context, int) (herdr.Server, string, bool) { return herdr.Server{}, "", false }
	if _, err := e.m.paneOf(context.Background(), 99); err != agent.ErrNoTerminal {
		t.Fatalf("a process herdr does not place: %v", err)
	}
}

// With the shell in front, nothing is followed, and herdr is not asked.
func TestNoHerdrInFrontFollowsNothing(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("Linux only")
	}
	e := newEnv(t)
	id := e.createTerminal("one")
	h := &fakeHerdr{client: herdr.Server{PID: 1}, focusAt: herdr.Server{PID: 1}, pane: "w1:p1", changed: make(chan struct{}, 1)}
	useFakeHerdr(t, h)
	asked := make(chan struct{}, 1)
	changesOf = func(context.Context, int, string) (herdr.Server, <-chan struct{}, bool) {
		asked <- struct{}{}
		return herdr.Server{}, nil, false
	}
	stop := e.m.followFocus(id)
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
	h := &fakeHerdr{client: srv, focusAt: srv, pane: "w1:p1", changed: make(chan struct{}, 1)}
	useFakeHerdr(t, h)
	fake := focusOf
	var asked atomic.Int64
	focusOf = func(ctx context.Context, front int, home string) (herdr.Server, string, bool) {
		asked.Add(1)
		return fake(ctx, front, home)
	}
	was := e.m.terminals
	e.m.terminals = &inFront{TerminalProvider: was, front: 4243}
	t.Cleanup(func() { e.m.terminals = was })
	stop := e.m.followFocus(id)
	defer stop()
	e.follows(t, id, paneKey(srv, "w1:p1"))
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
