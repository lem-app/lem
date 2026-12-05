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

// Program copy (ADR-0003 §7, the engine's part). While a terminal has at
// least one admitted attachment that takes copies (its SYN did not say
// "copy":false), the provider watches its panes for OSC 52 sets
// (provider.TerminalCopies: tmux's control mode); each set from a pane in
// the session's current window is handed to those attachments of that
// terminal and to nothing else, as an OSC 52 in their output
// (attach.Stream.Copy), where the frame's own rules decide whether
// anything is written. With no such attachment there is no watch, so a
// copy made then goes nowhere: nothing is kept for later. The watch reads
// the panes only around those attachments' input (copyInput,
// provider.CopyInput), as the frame takes a copy only then.
const (
	// CopyRate and CopyBurst bound the copies handed on per terminal: a
	// token bucket of CopyBurst, refilled at CopyRate a second. The frame
	// writes at most one every 250 ms; a pane that copies faster only
	// loses copies, and never fills the live stream (each copy is at most
	// osc52.MaxPayload bytes, so at most about 550 KB a second).
	CopyRate  = 4
	CopyBurst = 4

	// copyRetry and copyRetryMax: a watch that ends while attachments
	// remain (the session was switched away, tmux restarted) is started
	// again after copyRetry, doubling to copyRetryMax.
	copyRetry    = 2 * time.Second
	copyRetryMax = 30 * time.Second

	// copyLogEvery: a watch that keeps ending is logged once in this long.
	copyLogEvery = 10 * time.Minute

	// copyVisibleTimeout bounds the check of a copy's pane (one tmux call).
	copyVisibleTimeout = 2 * time.Second
)

// copyWatch is one terminal's watch and the attachments it hands to.
type copyWatch struct {
	sinks  map[*attach.Stream]struct{}
	cancel context.CancelFunc
	tokens float64
	last   time.Time
	// in is the running watch's ear for input (provider.CopyInput), or
	// nil between runs.
	in provider.CopyInput
}

// copyInput tells terminal id's watch of input an attachment that takes
// copies is about to write (attach.Stream.SetInput), unless it is only
// mouse motion or wheel reports, which the frame does not count as the
// user's input either (term.js: a key, a button pressed or released, a
// finger lifted). It may wait briefly (provider.CopyInput).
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

// userInput reports whether p, an attachment's input, holds anything but
// xterm mouse reports of motion or the wheel.
func userInput(p []byte) bool {
	for len(p) > 0 {
		n, counts := mouseReport(p)
		if n == 0 || counts {
			return true
		}
		p = p[n:]
	}
	return false
}

// mouseReport parses one xterm mouse report at the start of p, in the
// encodings xterm.js sends: SGR (ESC [ < b ; x ; y M|m) and the default
// (ESC [ M b x y, each byte offset by 32). n is its length (0: p does not
// start with one); counts, whether it is a button's press or release
// rather than a motion (b&32) or the wheel (b&64).
func mouseReport(p []byte) (n int, counts bool) {
	if len(p) < 6 || p[0] != 0x1b || p[1] != '[' {
		return 0, false
	}
	if p[2] == 'M' {
		b := int(p[3]) - 32
		return 6, b < 0 || b&(32|64) == 0
	}
	if p[2] != '<' {
		return 0, false
	}
	b, fields, num := 0, 0, false
	for i := 3; i < len(p) && i < 40; i++ {
		switch c := p[i]; {
		case c >= '0' && c <= '9':
			if fields == 0 {
				b = b*10 + int(c-'0')
			}
			num = true
		case c == ';' && num && fields < 2:
			fields, num = fields+1, false
		case (c == 'M' || c == 'm') && num && fields == 2:
			return i + 1, b&(32|64) == 0
		default:
			return 0, false
		}
	}
	return 0, false
}

// addCopySink adds an admitted, registered attachment of terminal id, and
// starts the terminal's watch if it is the first.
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
	if w := m.copies[id]; w != nil {
		w.sinks[s] = struct{}{}
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	w := &copyWatch{sinks: map[*attach.Stream]struct{}{s: {}}, cancel: cancel, tokens: CopyBurst}
	m.copies[id] = w
	m.cpWG.Add(1)
	go func() {
		defer m.cpWG.Done()
		m.runCopyWatch(ctx, tc, id, w)
	}()
}

// removeCopySink removes an attachment; the last one ends the watch.
func (m *Manager) removeCopySink(id string, s *attach.Stream) {
	m.cpMu.Lock()
	defer m.cpMu.Unlock()
	w := m.copies[id]
	if w == nil {
		return
	}
	delete(w.sinks, s)
	if len(w.sinks) == 0 {
		w.cancel()
		delete(m.copies, id)
	}
}

func (m *Manager) runCopyWatch(ctx context.Context, tc provider.TerminalCopies, id string, w *copyWatch) {
	wait := copyRetry
	var logged time.Time
	quiet := 0
	for {
		t0 := time.Now()
		err := tc.WatchCopies(ctx, id, func(in provider.CopyInput) {
			m.cpMu.Lock()
			w.in = in
			m.cpMu.Unlock()
		}, func(pane string, b64 []byte) { m.deliverCopy(ctx, tc, id, w, pane, b64) })
		m.cpMu.Lock()
		w.in = nil
		m.cpMu.Unlock()
		if ctx.Err() != nil || errors.Is(err, provider.ErrCopiesUnsupported) {
			return
		}
		if time.Since(t0) > copyRetryMax {
			wait = copyRetry
		}
		// One line per copyLogEvery per watch: a watch that keeps ending
		// (a stalled client's write deadline, tmux restarting) does not
		// fill the journal.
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

// deliverCopy hands one set to the terminal's attachments, within the
// terminal's rate, if the pane that wrote it is one they see (the
// session's current window; one tmux call, so at most CopyRate a second).
// It runs on the watch's goroutine and never blocks on an attachment (Copy
// only appends to what the attachment's reader reads).
func (m *Manager) deliverCopy(ctx context.Context, tc provider.TerminalCopies, id string, w *copyWatch, pane string, b64 []byte) {
	if _, ok := osc52.Text(b64); !ok {
		return
	}
	now := time.Now()
	m.cpMu.Lock()
	if m.copies[id] != w {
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
	// A copy from a pane no viewer sees (another window, or behind a
	// zoom) is dropped. Should the window change between the copy and
	// this check, the copy is judged by the window shown at the check.
	vctx, cancel := context.WithTimeout(ctx, copyVisibleTimeout)
	visible, err := tc.PaneVisible(vctx, id, pane)
	cancel()
	if err != nil || !visible {
		return
	}
	m.cpMu.Lock()
	if m.copies[id] != w {
		m.cpMu.Unlock()
		return
	}
	sinks := make([]*attach.Stream, 0, len(w.sinks))
	for s := range w.sinks {
		sinks = append(sinks, s)
	}
	m.cpMu.Unlock()
	seq := osc52.Set(b64)
	for _, s := range sinks {
		s.Copy(seq)
	}
	if m.hooks.copied != nil {
		m.hooks.copied(id)
	}
}

// closeCopies ends every watch (Close) and waits, bounded, for them.
func (m *Manager) closeCopies(d time.Duration) {
	m.cpMu.Lock()
	m.cpClosed = true
	for id, w := range m.copies {
		w.cancel()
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

// CopyWatches is the number of terminals being watched for copies.
func (m *Manager) CopyWatches() int {
	m.cpMu.Lock()
	defer m.cpMu.Unlock()
	return len(m.copies)
}
