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

// addView registers s, a view attachment, with the guard, and starts the
// guard if it is not running.
func (m *Manager) addView(s *attach.Stream) {
	g, ok := m.terminals.(provider.ViewerGuard)
	if !ok || m.hooks.noViewGuard {
		return
	}
	m.viewMu.Lock()
	defer m.viewMu.Unlock()
	m.views[s] = struct{}{}
	if !m.viewGuard {
		m.viewGuard = true
		go m.guardViews(g, viewGuardEvery)
	}
}

// removeView is called as a view attachment ends.
func (m *Manager) removeView(s *attach.Stream) {
	m.viewMu.Lock()
	delete(m.views, s)
	m.viewMu.Unlock()
}

// guardViews checks every viewGuardEvery while any view attachment is
// open, and ends them all when a check fails; it stops with the last.
func (m *Manager) guardViews(g provider.ViewerGuard, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for range t.C {
		closed := m.isClosed()
		m.viewMu.Lock()
		if len(m.views) == 0 || closed {
			m.viewGuard = false
			m.viewMu.Unlock()
			return
		}
		m.viewMu.Unlock()
		ctx, cancel := context.WithTimeout(context.Background(), viewGuardTimeout)
		err := g.CheckViewers(ctx)
		cancel()
		if err == nil {
			continue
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
