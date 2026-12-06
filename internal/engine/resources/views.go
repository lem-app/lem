// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

package resources

import (
	"context"
	"log"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/attach"
	"github.com/lem-app/lem/internal/engine/resources/provider"
)

// The view guard (ADR-0010 §16 item 17). Attach checks the multiplexer's
// key bindings before each view attachment (§7.2 layer 2), but a binding
// can be added while one is open: the owner sources a tmux.conf whose
// plugin binds switch-client at the top level, say. While any view
// attachment is open, the bindings are checked again every
// viewGuardEvery (one list-keys for the whole server, whatever the number
// of viewers), and if the check fails, or cannot be made, every view
// attachment ends, its frame showing viewEndedText. A new view attachment
// is checked (and hardened) by Attach as before.

// viewGuardEvery is how often the bindings are checked while any view
// attachment is open; viewGuardTimeout bounds one check.
var viewGuardEvery = 3 * time.Second

const viewGuardTimeout = 5 * time.Second

// viewEndedText is the last thing a view attachment the guard ended
// shows: CAN first, so that the frame's parser is back in its ground
// state whatever the output left it in.
const viewEndedText = "\x18\r\n[Lem: viewing ended: a key binding in this terminal could let a viewer act on it]\r\n"

// addView registers s, a view attachment of terminal id, with the guard
// and the size follower, and starts either if it is not running for it.
func (m *Manager) addView(id string, s *attach.Stream) {
	m.viewMu.Lock()
	defer m.viewMu.Unlock()
	if m.viewDone {
		return // Close: no guard or follower starts
	}
	if vs, ok := m.terminals.(provider.ViewSizer); ok && !m.hooks.noViewFollow {
		if m.viewTerms[id] == nil {
			m.viewTerms[id] = map[*attach.Stream]struct{}{}
			m.goViewLocked(func() { m.followViews(vs, id, viewFollowEvery) })
		}
		m.viewTerms[id][s] = struct{}{}
	}
	g, ok := m.terminals.(provider.ViewerGuard)
	if !ok || m.hooks.noViewGuard {
		return
	}
	m.views[s] = struct{}{}
	if !m.viewGuard {
		m.viewGuard = true
		m.goViewLocked(func() { m.guardViews(g, viewGuardEvery) })
	}
}

// goViewLocked runs f, a guard or a follower, so that Close can stop it
// and wait for it (stopViews). viewMu is held, and viewDone is not set.
func (m *Manager) goViewLocked(f func()) {
	m.viewWG.Add(1)
	go func() {
		defer m.viewWG.Done()
		f()
	}()
}

// stopViews, from Close: no guard or follower starts from now on, those
// running stop at once (a tmux call in flight is cancelled), and it
// returns once they have, so that none runs a tmux command after Close.
func (m *Manager) stopViews() {
	m.viewMu.Lock()
	m.viewDone = true
	m.viewMu.Unlock()
	m.viewCancel()
	m.viewWG.Wait()
}

// removeView is called as a view attachment of terminal id ends.
func (m *Manager) removeView(id string, s *attach.Stream) {
	m.viewMu.Lock()
	delete(m.views, s)
	delete(m.viewTerms[id], s)
	m.viewMu.Unlock()
}

// The size follower (ADR-0010 §16 item 18). A view attachment opens at the
// window's size, and the window changes size as its owner's browser does
// (tmux's window-size latest). While a terminal has view attachments, its
// window's size is read every viewFollowEvery (one tmux call per terminal,
// whatever the number of viewers) and each view attachment's PTY is given
// it (attach.Stream.Follow), the frame told first (the host's tag 7). A
// poll, not tmux's notifications: those come only to a control-mode client,
// and the engine's one (program copy) runs only while an attachment takes
// copies, which a guest's never does, and never while a guest can type; a
// control client of its own per viewed terminal would carry the abort
// hazard copies.go's keeper exists for. At 250 ms the cost is four
// display-message calls a second per viewed terminal, none when no one
// views, and a resize reaches viewers within a quarter of a second, a
// burst of resizes as at most four sizes a second (Follow coalesces
// further when a viewer's stream is slow).
var viewFollowEvery = 250 * time.Millisecond

const viewFollowTimeout = 2 * time.Second

// followViews runs while terminal id has view attachments, and stops with
// the last (or the manager's Close).
func (m *Manager) followViews(vs provider.ViewSizer, id string, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-m.viewCtx.Done():
			return
		case <-t.C:
		}
		closed := m.isClosed()
		m.viewMu.Lock()
		ss := m.viewTerms[id]
		if len(ss) == 0 || closed {
			delete(m.viewTerms, id)
			m.viewMu.Unlock()
			return
		}
		list := make([]*attach.Stream, 0, len(ss))
		for s := range ss {
			list = append(list, s)
		}
		m.viewMu.Unlock()
		ctx, cancel := context.WithTimeout(m.viewCtx, viewFollowTimeout)
		cols, rows, err := vs.ViewSize(ctx, id)
		cancel()
		if err != nil {
			// tmux unreachable, the session gone, a size out of range:
			// the views keep the size they have.
			continue
		}
		for _, s := range list {
			s.Follow(cols, rows)
		}
	}
}

// guardViews checks every viewGuardEvery while any view attachment is
// open, and ends them all when a check fails; it stops with the last.
func (m *Manager) guardViews(g provider.ViewerGuard, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-m.viewCtx.Done():
			return
		case <-t.C:
		}
		closed := m.isClosed()
		m.viewMu.Lock()
		if len(m.views) == 0 || closed {
			m.viewGuard = false
			m.viewMu.Unlock()
			return
		}
		m.viewMu.Unlock()
		ctx, cancel := context.WithTimeout(m.viewCtx, viewGuardTimeout)
		err := g.CheckViewers(ctx)
		cancel()
		if err == nil {
			continue
		}
		if m.viewCtx.Err() != nil {
			return // Close cancelled the check; it closes the views itself
		}
		m.viewMu.Lock()
		ended := make([]*attach.Stream, 0, len(m.views))
		for s := range m.views {
			ended = append(ended, s)
		}
		m.viewMu.Unlock()
		log.Printf("resources: ending %d view attachments: %v", len(ended), err)
		for _, s := range ended {
			// End can wait for the attach client's exit (Close); the
			// attachments end together.
			go func() { _ = s.End(viewEndedText) }()
		}
	}
}
