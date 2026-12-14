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

// A binding can be added while a view is open (a sourced tmux.conf), so the bindings are checked again
// every viewGuardEvery, and every view ends if a check fails or cannot be made.

var viewGuardEvery = 3 * time.Second

const viewGuardTimeout = 5 * time.Second

// CAN first, so the frame's parser is back in its ground state whatever the output left it in.
const viewEndedText = "\x18\r\n[Lem: viewing ended: a key binding in this terminal could let a viewer act on it]\r\n"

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

// viewMu is held, and viewDone is not set.
func (m *Manager) goViewLocked(f func()) {
	m.viewWG.Add(1)
	go func() {
		defer m.viewWG.Done()
		f()
	}()
}

// So no guard or follower runs a tmux command after Close.
func (m *Manager) stopViews() {
	m.viewMu.Lock()
	m.viewDone = true
	m.viewMu.Unlock()
	m.viewCancel()
	m.viewWG.Wait()
}

func (m *Manager) removeView(id string, s *attach.Stream) {
	m.viewMu.Lock()
	delete(m.views, s)
	delete(m.viewTerms[id], s)
	m.viewMu.Unlock()
}

// A poll, not tmux's notifications: those reach only control-mode clients, which carry the crash hazard
// copies.go avoids.
var viewFollowEvery = 250 * time.Millisecond

const viewFollowTimeout = 2 * time.Second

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
			continue
		}
		for _, s := range list {
			s.Follow(cols, rows)
		}
	}
}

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
			go func() { _ = s.End(viewEndedText) }()
		}
	}
}
