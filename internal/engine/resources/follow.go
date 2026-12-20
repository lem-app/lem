// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"runtime"
	"strconv"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/agent"
	"github.com/lem-app/lem/internal/engine/resources/internal/herdr"
)

// An agent in a pane of herdr is in no terminal's session. A terminal shows it while the herdr
// client in front of that terminal is attached to the pane's server and that server has the pane
// in focus. The pane is known by herdr's word checked against the kernel's (herdr.PaneOf); the
// server by the process the kernel says listens on its socket, so a pane of one server is never
// taken for the pane of the same name in another. Every terminal attached to the server shows the
// pane in focus, and each may act in it, as each may type into it.
//
// Followed only while a page reads the terminal's agent: herdr tells of each change of focus on a
// socket kept open for it, and the holder is asked every followTick whether herdr is still in
// front.

// How often the holder is asked what is in front of a terminal whose agent a page reads.
const followTick = 2 * time.Second

// The least time between two questions of where herdr's focus is: each change of the pane in
// focus starts the terminal's pages again, and a program in a pane can move the focus as often as
// it likes.
var focusFloor = 200 * time.Millisecond

// What is asked of herdr; a test asks a fake.
var (
	paneOfProcess = herdr.PaneOf
	focusOf       = herdr.Focus
	changesOf     = herdr.Changes
)

// paneKey names a pane of a server, as no terminal's id is named.
func paneKey(srv herdr.Server, pane string) string {
	return "herdr:" + strconv.Itoa(srv.PID) + "." + strconv.FormatUint(srv.Start, 10) + "/" + pane
}

// paneOf is the pane of a terminal multiplexer process pid runs in, for agent.Config.Pane.
func (m *Manager) paneOf(ctx context.Context, pid int) (string, error) {
	srv, pane, ok := paneOfProcess(ctx, pid)
	if !ok {
		return "", agent.ErrNoTerminal
	}
	return paneKey(srv, pane), nil
}

type follower struct {
	pages  int
	cancel context.CancelFunc
	// The pane followed now; under followMu.
	key string
}

// followFocus follows the focus for terminal id while the page that asks reads it; stop ends that.
func (m *Manager) followFocus(id string) (stop func()) {
	if runtime.GOOS != "linux" {
		return func() {}
	}
	m.followMu.Lock()
	defer m.followMu.Unlock()
	f := m.follows[id]
	if f == nil {
		ctx, cancel := context.WithCancel(context.Background())
		f = &follower{cancel: cancel}
		m.follows[id] = f
		// The follower before may not have cleared the pane yet, and it may not any more.
		m.agents.Follow(id, "")
		go m.follow(ctx, id, f)
	} else {
		// The new page's terminal may have been made anew for it: it is shown the pane at once.
		m.agents.Follow(id, f.key)
	}
	f.pages++
	var once sync.Once
	return func() {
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

// setFollowed has terminal id follow pane key, while f is still its follower: one that was
// stopped must not undo what the next one did.
func (m *Manager) setFollowed(f *follower, id, key string) {
	m.followMu.Lock()
	defer m.followMu.Unlock()
	if m.follows[id] == f {
		f.key = key
		m.agents.Follow(id, key)
	} else if m.follows[id] == nil {
		m.agents.Follow(id, "")
	}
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
	defer m.setFollowed(f, id, "")
	tick := time.NewTicker(followTick)
	defer tick.Stop()
	for ctx.Err() == nil {
		front, home := m.front(ctx, id)
		if front != 0 {
			m.watch(ctx, f, id, front, home, tick.C)
		} else {
			m.setFollowed(f, id, "")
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
		m.setFollowed(f, id, "")
		return
	}
	var asked time.Time
	for {
		if wait := focusFloor - time.Since(asked); wait > 0 {
			select {
			case <-wctx.Done():
				return
			case <-time.After(wait):
			}
		}
		asked = time.Now()
		key := ""
		if at, pane, ok := focusOf(wctx, front, home); ok && at == srv {
			key = paneKey(srv, pane)
		}
		m.setFollowed(f, id, key)
		if key == "" {
			return
		}
		select {
		case <-wctx.Done():
			return
		case _, open := <-changed:
			if !open {
				m.setFollowed(f, id, "")
				return
			}
		case <-tick:
			if now, _ := m.front(wctx, id); now != front {
				m.setFollowed(f, id, "")
				return
			}
		}
	}
}
