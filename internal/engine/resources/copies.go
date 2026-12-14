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
	"errors"
	"log"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/attach"
	"github.com/lem-app/lem/internal/engine/resources/internal/osc52"
	"github.com/lem-app/lem/internal/engine/resources/provider"
)

// Copies go only to that terminal's attachments that take copies; with none there is no
// watch, and nothing is kept for later. No watch runs while a guest who can type is
// attached (pauseCopies).
const (
	// The frame writes at most one every 250 ms; a faster pane only loses copies and never
	// fills the live stream.
	CopyRate  = 4
	CopyBurst = 4

	copyRetry    = 2 * time.Second
	copyRetryMax = 30 * time.Second

	copyLogEvery = 10 * time.Minute

	copyVisibleTimeout = 2 * time.Second
)

// A typist who reconnects within it costs no watch stop and start.
var copyResumeDelay = 3 * time.Second

type copyWatch struct {
	sinks  map[*attach.Stream]struct{}
	cancel context.CancelFunc
	tokens float64
	last   time.Time
	in     provider.CopyInput
}

func (m *Manager) copyInput(id string, p []byte) {
	if !userInput(p) {
		return
	}
	m.cpMu.Lock()
	var in provider.CopyInput
	if w := m.copies[id]; w != nil {
		in = w.in
	}
	m.cpMu.Unlock()
	if in != nil {
		in.Input()
	}
}

// The frame counts only the user's own acts as input; a program that queries the terminal
// would otherwise keep the watch reading for as long as it runs. What could be a key counts.
func userInput(p []byte) bool {
	for len(p) > 0 {
		n := notUserInput(p)
		if n == 0 {
			return true
		}
		p = p[n:]
	}
	return false
}

// ESC [ 1 ; m R is not skipped as a cursor report: it is also F3 with modifier m.
func notUserInput(p []byte) int {
	if len(p) < 3 || p[0] != 0x1b {
		return 0
	}
	switch p[1] {
	case ']', 'P':
		return stringReply(p)
	case '[':
	default:
		return 0
	}
	if p[2] == 'M' {
		if len(p) < 6 {
			return 0
		}
		if b := int(p[3]) - 32; b >= 0 && b&(32|64) != 0 {
			return 6
		}
		return 0
	}
	i, lead := 2, byte(0)
	if c := p[i]; c == '<' || c == '?' || c == '>' || c == '=' {
		lead = c
		i++
	}
	var params []int
	cur, num := 0, false
	for ; i < len(p) && i < 64; i++ {
		c := p[i]
		if c >= '0' && c <= '9' {
			cur, num = min(cur*10+int(c-'0'), 1<<20), true
			continue
		}
		if c == ';' {
			params, cur, num = append(params, cur), 0, false
			continue
		}
		break
	}
	if num {
		params = append(params, cur)
	}
	inter := byte(0)
	if i < len(p) && p[i] >= 0x20 && p[i] <= 0x2f {
		inter = p[i]
		i++
	}
	if i >= len(p) || p[i] < 0x40 || p[i] > 0x7e {
		return 0
	}
	final, n := p[i], i+1
	reply := false
	switch {
	case lead == '<' && inter == 0 && (final == 'M' || final == 'm'):
		reply = len(params) == 3 && params[0]&(32|64) != 0
	case inter == '$' && final == 'y':
		reply = lead == 0 || lead == '?'
	case inter != 0:
	case final == 'R':
		reply = len(params) == 2 && (lead == '?' || lead == 0 && !(params[0] == 1 && params[1] >= 2 && params[1] <= 16))
	case final == 'n':
		reply = lead == 0 && len(params) == 1 && params[0] == 0
	case final == 'c':
		reply = lead == '?' || lead == '>'
	case final == 't':
		reply = lead == 0 && len(params) >= 1
	case final == 'I', final == 'O':
		reply = lead == 0 && len(params) == 0
	}
	if !reply {
		return 0
	}
	return n
}

func stringReply(p []byte) int {
	for i := 2; i < len(p) && i < 4096; i++ {
		switch {
		case p[i] == 0x07 && p[1] == ']':
			return i + 1
		case p[i] == 0x1b:
			if i+1 < len(p) && p[i+1] == '\\' {
				return i + 2
			}
			return 0
		case p[i] < 0x20:
			return 0
		}
	}
	return 0
}

func (m *Manager) addCopySink(id string, s *attach.Stream) {
	tc, ok := m.terminals.(provider.TerminalCopies)
	if !ok {
		return
	}
	m.cpMu.Lock()
	defer m.cpMu.Unlock()
	if m.cpClosed {
		return
	}
	w := m.copies[id]
	if w == nil {
		w = &copyWatch{sinks: map[*attach.Stream]struct{}{}, tokens: CopyBurst}
		m.copies[id] = w
	}
	w.sinks[s] = struct{}{}
	m.startWatchLocked(tc, id, w, true)
}

func (m *Manager) startWatchLocked(tc provider.TerminalCopies, id string, w *copyWatch, arrival bool) {
	if w.cancel != nil || m.typists[id] > 0 || m.resuming[id] != nil || m.cpClosed {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	w.cancel = cancel
	m.cpWG.Add(1)
	go func() {
		defer m.cpWG.Done()
		m.runCopyWatch(ctx, tc, id, w, arrival)
	}()
}

// A copy is handed on only under cpMu with its run live (deliverCopy), so none of this
// run's is handed on after this.
func stopWatchLocked(w *copyWatch) {
	if w.cancel != nil {
		w.cancel()
		w.cancel, w.in = nil, nil
	}
}

func (m *Manager) removeCopySink(id string, s *attach.Stream) {
	m.cpMu.Lock()
	defer m.cpMu.Unlock()
	w := m.copies[id]
	if w == nil {
		return
	}
	delete(w.sinks, s)
	if len(w.sinks) == 0 {
		stopWatchLocked(w)
		delete(m.copies, id)
	}
}

// With someone else typing, a copy the owner's keystroke let through could come from
// the typist's program.
func (m *Manager) pauseCopies(id string) bool {
	m.cpMu.Lock()
	defer m.cpMu.Unlock()
	m.typists[id]++
	if m.typists[id] > 1 {
		return false
	}
	if t := m.resuming[id]; t != nil {
		t.Stop()
		delete(m.resuming, id)
		return false
	}
	if w := m.copies[id]; w != nil {
		stopWatchLocked(w)
	}
	return true
}

func (m *Manager) resumeCopies(id string) {
	m.cpMu.Lock()
	defer m.cpMu.Unlock()
	if m.typists[id]--; m.typists[id] > 0 {
		return
	}
	delete(m.typists, id)
	var t *time.Timer
	t = time.AfterFunc(copyResumeDelay, func() {
		m.cpMu.Lock()
		defer m.cpMu.Unlock()
		if m.resuming[id] != t {
			return
		}
		delete(m.resuming, id)
		tc, ok := m.terminals.(provider.TerminalCopies)
		if w := m.copies[id]; ok && w != nil {
			m.startWatchLocked(tc, id, w, false)
		}
	})
	m.resuming[id] = t
}

func (m *Manager) runCopyWatch(ctx context.Context, tc provider.TerminalCopies, id string, w *copyWatch, arrival bool) {
	wait := copyRetry
	var logged time.Time
	quiet := 0
	for {
		t0 := time.Now()
		err := tc.WatchCopies(ctx, id, func(in provider.CopyInput) {
			m.cpMu.Lock()
			live := ctx.Err() == nil
			if live {
				w.in = in
			}
			m.cpMu.Unlock()
			if live && arrival {
				in.Input()
			}
			arrival = false
		}, func(pane string, b64 []byte) { m.deliverCopy(ctx, tc, id, w, pane, b64) })
		arrival = false
		m.cpMu.Lock()
		if ctx.Err() == nil {
			w.in = nil
		}
		m.cpMu.Unlock()
		if ctx.Err() != nil || errors.Is(err, provider.ErrCopiesUnsupported) {
			return
		}
		if time.Since(t0) > copyRetryMax {
			wait = copyRetry
		}
		if now := time.Now(); logged.IsZero() || now.Sub(logged) >= copyLogEvery {
			log.Printf("resources: program copy watch on %s ended: %v; again in %v (%d more ends not logged)", id, err, wait, quiet)
			logged, quiet = now, 0
		} else {
			quiet++
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
		wait = min(2*wait, copyRetryMax)
	}
}

// Runs on the watch's goroutine: it must never block on an attachment.
func (m *Manager) deliverCopy(ctx context.Context, tc provider.TerminalCopies, id string, w *copyWatch, pane string, b64 []byte) {
	if _, ok := osc52.Text(b64); !ok {
		return
	}
	now := time.Now()
	m.cpMu.Lock()
	if m.copies[id] != w || ctx.Err() != nil {
		m.cpMu.Unlock()
		return
	}
	if !w.last.IsZero() {
		w.tokens = min(CopyBurst, w.tokens+now.Sub(w.last).Seconds()*CopyRate)
	}
	w.last = now
	if w.tokens < 1 {
		m.cpMu.Unlock()
		return
	}
	w.tokens--
	m.cpMu.Unlock()
	// Should the window change since the copy, it is judged by the window shown now.
	vctx, cancel := context.WithTimeout(ctx, copyVisibleTimeout)
	visible, err := tc.PaneVisible(vctx, id, pane)
	cancel()
	if err != nil || !visible {
		return
	}
	// Under cpMu with this run live: once pauseCopies stopped it, nothing of it reaches anyone.
	seq := osc52.Set(b64)
	m.cpMu.Lock()
	if m.copies[id] != w || ctx.Err() != nil {
		m.cpMu.Unlock()
		return
	}
	for s := range w.sinks {
		s.Copy(seq)
	}
	m.cpMu.Unlock()
	if m.hooks.copied != nil {
		m.hooks.copied(id)
	}
}

func (m *Manager) closeCopies(d time.Duration) {
	m.cpMu.Lock()
	m.cpClosed = true
	for id, t := range m.resuming {
		t.Stop()
		delete(m.resuming, id)
	}
	for id, w := range m.copies {
		stopWatchLocked(w)
		delete(m.copies, id)
	}
	m.cpMu.Unlock()
	done := make(chan struct{})
	go func() { m.cpWG.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(d):
		log.Printf("resources: closing with a program copy watch still ending after %v", d)
	}
}

func (m *Manager) CopyWatches() int {
	m.cpMu.Lock()
	defer m.cpMu.Unlock()
	n := 0
	for _, w := range m.copies {
		if w.cancel != nil {
			n++
		}
	}
	return n
}
