// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"maps"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/agent"
	"github.com/lem-app/lem/internal/engine/resources/internal/herdr"
	"github.com/lem-app/lem/internal/protocol"
)

// An agent in a pane of herdr is in no terminal's session. A terminal shows it while the herdr
// client in front of that terminal is attached to the pane's server and that server has the pane
// in focus. The pane is known by its shell, herdr's word for it checked against the kernel's
// (herdr.PaneOf); the server by the process the kernel says listens on its socket. While the server
// an agent's pane was linked under runs, no other that names the pane's shell is followed, or a
// program in one terminal could have it show what runs in another. Once it has gone, whoever listens
// on its socket is asked who has the shell: a program of the user's that took the socket over is
// believed. Every terminal attached to the server shows the pane in focus, and each may act in it, as
// each may type into it.
//
// Followed only while a page reads the terminal's agent, or the list of sessions with an agent in
// some pane: herdr tells of each change of focus on a socket kept open for it, and the holder is
// asked every followTick whether herdr is still in front.

// How often the holder is asked what is in front of a terminal that is followed.
const followTick = 2 * time.Second

// The most a list waits to know what the terminals it has just begun to follow show.
const followWait = time.Second

// The least time between two questions of a follower where herdr's focus is, and between those that
// move a terminal from pane to pane, whichever follower asked: each move starts the terminal's
// pages again, and a program in a pane can move the focus as often as it likes.
var focusFloor = 200 * time.Millisecond

// What is asked of herdr; a test asks a fake.
var (
	paneOfProcess = herdr.PaneOf
	focusOf       = herdr.Focus
	changesOf     = herdr.Changes
	stillRuns     = herdr.Runs
)

// What a pane's key begins with, and no terminal's id does.
const panePrefix = "herdr:"

func paneKey(shell herdr.Shell) string {
	return panePrefix + strconv.Itoa(shell.PID) + "." + strconv.FormatUint(shell.Start, 10)
}

// paneOf is the pane of a terminal multiplexer process pid runs in, for agent.Config.Pane.
func (m *Manager) paneOf(ctx context.Context, pid int) (string, error) {
	srv, shell, ok := paneOfProcess(ctx, pid)
	if !ok {
		return "", agent.ErrNoTerminal
	}
	m.keepPane(shell, srv)
	return paneKey(shell), nil
}

// linkedPane is a pane an agent was linked in: its shell, and the server that has it.
type linkedPane struct {
	shell herdr.Shell
	srv   herdr.Server
}

// keepPane keeps that srv has the pane of shell, until the shell ends. A terminal that followed the
// pane by the word of another server follows it no more.
func (m *Manager) keepPane(shell herdr.Shell, srv herdr.Server) {
	m.followMu.Lock()
	defer m.followMu.Unlock()
	maps.DeleteFunc(m.panes, func(_ string, p linkedPane) bool { return !stillRuns(p.shell.PID, p.shell.Start) })
	key := paneKey(shell)
	m.panes[key] = linkedPane{shell, srv}
	for id, f := range m.follows {
		if f.key == key && f.srv != srv {
			f.key = ""
			m.agents.Follow("", id)
		}
	}
}

// serverOf is the server that has pane key, linked saying whether an agent was linked in it. A
// server that has gone may have updated in place: the shell is asked for its pane again.
func (m *Manager) serverOf(key string) (srv herdr.Server, linked, ok bool) {
	m.followMu.Lock()
	p, linked := m.panes[key]
	m.followMu.Unlock()
	if !linked || stillRuns(p.srv.PID, p.srv.Start) {
		return p.srv, linked, linked
	}
	srv, shell, ok := paneOfProcess(context.Background(), p.shell.PID)
	if !ok || shell != p.shell {
		return herdr.Server{}, true, false
	}
	m.keepPane(shell, srv)
	return srv, true, true
}

// showing are the followed terminals whose herdr is attached to srv, the one made first first: an
// id begins with when it was made.
func (m *Manager) showing(srv herdr.Server) (ids []string) {
	m.followMu.Lock()
	for id, f := range m.follows {
		if f.srv == srv {
			ids = append(ids, id)
		}
	}
	m.followMu.Unlock()
	ids = slices.DeleteFunc(ids, func(id string) bool { return !m.ResourceExists(protocol.Ref{Kind: protocol.KindTerminal, ID: id}) })
	slices.Sort(ids)
	return ids
}

// All under followMu.
type follower struct {
	pages  int
	cancel context.CancelFunc
	// The server whose focus is followed, and the pane that has it; "" for none.
	srv herdr.Server
	key string
	// When what moved it to that pane was asked.
	moved time.Time
	// Closed once it was found what the terminal follows.
	found chan struct{}
}

// followFocus follows the focus for terminal id while the page that asks reads it; stop ends
// that. found is closed once it is known which pane that is, if any.
func (m *Manager) followFocus(id string) (found <-chan struct{}, stop func()) {
	if runtime.GOOS != "linux" {
		none := make(chan struct{})
		close(none)
		return none, func() {}
	}
	m.followMu.Lock()
	defer m.followMu.Unlock()
	f := m.follows[id]
	if f == nil {
		ctx, cancel := context.WithCancel(context.Background())
		f = &follower{cancel: cancel, found: make(chan struct{})}
		m.follows[id] = f
		// The follower before may not have cleared the pane yet, and it may not any more.
		m.agents.Follow("", id)
		go m.follow(ctx, id, f)
	}
	f.pages++
	var once sync.Once
	return f.found, func() {
		once.Do(func() {
			m.followMu.Lock()
			defer m.followMu.Unlock()
			if f.pages--; f.pages == 0 {
				f.cancel()
				delete(m.follows, id)
			}
		})
	}
}

// setFollowed has terminal id follow pane key of server srv, while f is still its follower: one
// that was stopped must not undo what the next one did. The focus is the server's, so every
// terminal attached to it moves at once. It says false, and nothing moves, when one of them moved
// less than focusFloor before asked, when herdr was asked for key, or an agent was linked there
// meanwhile under another server: it is to be asked again.
func (m *Manager) setFollowed(f *follower, id string, srv herdr.Server, key string, asked time.Time) bool {
	m.followMu.Lock()
	defer m.followMu.Unlock()
	if m.follows[id] != f {
		if m.follows[id] == nil {
			m.agents.Follow("", id)
		}
		f.tell()
		return true
	}
	if p, linked := m.panes[key]; linked && p.srv != srv {
		return false
	}
	attached := map[string]*follower{id: f}
	if key != "" {
		for other, o := range m.follows {
			if o.key != "" && o.srv == srv {
				attached[other] = o
				if o.key != key && asked.Sub(o.moved) < focusFloor {
					return false
				}
			}
		}
	}
	for _, o := range attached {
		if o.key != key {
			o.moved = asked
		}
		o.srv, o.key = srv, key
	}
	m.agents.Follow(key, slices.Collect(maps.Keys(attached))...)
	f.tell()
	return true
}

// tell lets those go on who wait to know what the terminal follows: the hub has it by now.
func (f *follower) tell() {
	select {
	case <-f.found:
	default:
		close(f.found)
	}
}

// setNone has terminal id follow no pane.
func (m *Manager) setNone(f *follower, id string) {
	m.setFollowed(f, id, herdr.Server{}, "", time.Time{})
}

// front is the process in front of terminal id and the user's home; 0 when it is the shell, or
// the holder cannot say.
func (m *Manager) front(ctx context.Context, id string) (int, string) {
	f, ok := m.terminals.(fronter)
	if !ok {
		return 0, ""
	}
	ctx, cancel := context.WithTimeout(ctx, followTick)
	defer cancel()
	_, home, front, err := f.FolderInFront(ctx, id)
	if err != nil {
		return 0, ""
	}
	return front, home
}

// follow keeps terminal id showing the session of the pane in focus of the herdr in front of it,
// until ctx ends. Every exchange is bounded; none is made under a lock.
func (m *Manager) follow(ctx context.Context, id string, f *follower) {
	defer m.setNone(f, id)
	tick := time.NewTicker(followTick)
	defer tick.Stop()
	for ctx.Err() == nil {
		front, home := m.front(ctx, id)
		if front != 0 {
			m.watch(ctx, f, id, front, home, tick.C)
		} else {
			m.setNone(f, id)
		}
		select {
		case <-ctx.Done():
		case <-tick.C:
		}
	}
}

// watch follows the focus of the herdr client front while it stays in front of terminal id.
func (m *Manager) watch(ctx context.Context, f *follower, id string, front int, home string, tick <-chan time.Time) {
	wctx, cancel := context.WithCancel(ctx)
	defer cancel()
	srv, changed, ok := changesOf(wctx, front, home)
	if !ok {
		m.setNone(f, id)
		return
	}
	var asked time.Time
	ask := time.NewTimer(0)
	defer ask.Stop()
	for {
		select {
		case <-wctx.Done():
			return
		case _, open := <-changed:
			if !open {
				m.setNone(f, id)
				return
			}
			ask.Reset(time.Until(asked.Add(focusFloor)))
		case <-tick:
			if now, _ := m.front(wctx, id); now != front {
				m.setNone(f, id)
				return
			}
		case <-ask.C:
			asked = time.Now()
			key := ""
			if at, shell, ok := focusOf(wctx, front, home); ok && at == srv {
				key = paneKey(shell)
				if has, linked, _ := m.serverOf(key); linked && has != srv {
					key = ""
				}
			}
			if !m.setFollowed(f, id, srv, key, asked) {
				ask.Reset(time.Until(asked.Add(focusFloor)))
			} else if key == "" {
				return
			}
		}
	}
}

// terminalsOf are, for each of live, the terminals that show it, its own or those showing its pane's
// server. The servers that have to be asked for are asked at once: together they take no longer than
// one.
func (m *Manager) terminalsOf(live []agent.Live) [][]string {
	shown := make([][]string, len(live))
	var wg sync.WaitGroup
	for i, s := range live {
		if !strings.HasPrefix(s.In, panePrefix) {
			if m.ResourceExists(protocol.Ref{Kind: protocol.KindTerminal, ID: s.In}) {
				shown[i] = []string{s.In}
			}
			continue
		}
		wg.Go(func() {
			if srv, _, ok := m.serverOf(s.In); ok {
				shown[i] = m.showing(srv)
			}
		})
	}
	wg.Wait()
	return shown
}

// followPanes follows every terminal for as long as p is read and an agent is in some pane, as
// only what a terminal follows says which terminal shows that agent. It waits, for a while, for
// what those it has just begun with follow, so that no list is short of what is there all along.
func (p *SessionsPage) followPanes() {
	want := map[string]bool{}
	if slices.ContainsFunc(p.m.agents.Live(), func(s agent.Live) bool { return strings.HasPrefix(s.Terminal, panePrefix) }) {
		for _, id := range p.m.terminalsHere() {
			want[id] = true
		}
	}
	late := time.After(followWait)
	for _, found := range p.setPanes(want) {
		select {
		case <-found:
		case <-p.done:
			return
		case <-late:
			return
		}
	}
}

// setPanes has p follow the terminals of want and no other, none once p has ended, and gives what
// tells of each that is new to it.
func (p *SessionsPage) setPanes(want map[string]bool) (found []<-chan struct{}) {
	p.followMu.Lock()
	defer p.followMu.Unlock()
	select {
	case <-p.done:
		want = nil
	default:
	}
	for id, stop := range p.follows {
		if !want[id] {
			stop()
			delete(p.follows, id)
		}
	}
	for id := range want {
		if p.follows[id] == nil {
			f, stop := p.m.followFocus(id)
			p.follows[id] = stop
			found = append(found, f)
		}
	}
	return found
}
