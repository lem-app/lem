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
// (provider.TerminalCopies: tmux's pipe-pane); each set from a pane in
// the session's current window is handed to those attachments of that
// terminal and to nothing else, as an OSC 52 in their output
// (attach.Stream.Copy), where the frame's own rules decide whether
// anything is written. With no such attachment there is no watch, so a
// copy made then goes nowhere: nothing is kept for later. The watch reads
// the panes only around those attachments' input (copyInput,
// provider.CopyInput; an attachment's arrival counts as one), as the
// frame takes a copy only then. No watch runs
// while a guest who can type is attached (pauseCopies).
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

// copyResumeDelay is how long the watch stays paused after the last
// typist of a terminal detached (resumeCopies): a typist who reconnects
// (a page reload, a network change) within it costs no watch stop and
// start. A typist who comes back within it keeps the pause. It only
// decides when startWatchLocked runs again, whatever the watch reads with
// (tmux pipe-pane pipes today), and that start opens no input window: the
// watch reads from the next input of an attachment that takes copies
// (ADR-0003 §7). The pause itself, and that it is no boundary once the
// typist has left, are ADR-0010 §7.3's.
var copyResumeDelay = 3 * time.Second

// copyWatch is one terminal's watch and the attachments it hands to.
type copyWatch struct {
	sinks map[*attach.Stream]struct{}
	// cancel ends the running watch; nil while none runs (paused: a
	// guest who can type is attached, pauseCopies).
	cancel context.CancelFunc
	tokens float64
	last   time.Time
	// in is the running watch's ear for input (provider.CopyInput), or
	// nil between runs.
	in provider.CopyInput
}

// copyInput tells terminal id's watch of input an attachment that takes
// copies is about to write (attach.Stream.SetInput), unless it is only
// what the user did not do (userInput). It may wait briefly
// (provider.CopyInput).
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
// what the terminal sends of itself: mouse reports of motion or the wheel,
// and its replies to a program's queries and its focus reports. The frame
// counts only the user's own acts as input (term.js: a key, a button
// pressed or released, a finger lifted), and a program that queries
// (cursor position, device attributes, modes, colours) would otherwise
// keep the watch reading for as long as it runs. What could be a key is
// counted.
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

// notUserInput is the length of the sequence at the start of p if xterm.js
// sends it of itself, and 0 otherwise:
//   - a mouse report of motion (b&32) or the wheel (b&64), SGR
//     (ESC [ < b ; x ; y M|m) or default (ESC [ M b x y, each +32);
//   - a CSI reply: cursor position (ESC [ r ; c R, ESC [ ? r ; c R; not
//     ESC [ 1 ; m R, which is also F3 with modifier m), status (ESC [ 0 n),
//     device attributes (ESC [ ? ... c, ESC [ > ... c), a mode's state
//     (ESC [ ? ... $ y, ESC [ ... $ y), window reports (ESC [ ... t), and
//     focus in and out (ESC [ I, ESC [ O);
//   - an OSC or DCS reply (colours, ESC ] ... BEL or ST; settings and the
//     terminal's name, ESC P ... ST), whole.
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
	// CSI: a private marker, parameters, intermediates, a final byte.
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

// stringReply is the length of the OSC or DCS string at the start of p,
// ended by BEL (OSC) or ST, if p holds it whole; 0 otherwise.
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
	w := m.copies[id]
	if w == nil {
		w = &copyWatch{sinks: map[*attach.Stream]struct{}{}, tokens: CopyBurst}
		m.copies[id] = w
	}
	w.sinks[s] = struct{}{}
	m.startWatchLocked(tc, id, w, true)
}

// startWatchLocked starts terminal id's watch unless it runs, the
// terminal has a typist (pauseCopies), or the manager is closing. cpMu is
// held. arrival: an attachment's arrival starts it, which counts as that
// attachment's input (the watch reads the panes for CopyInputWindow from
// its start); any other start (copyResumeDelay after the last typist left)
// waits for an input.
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

// stopWatchLocked ends terminal id's running watch, if any. cpMu is held:
// a copy is handed on only under cpMu with its run's context live
// (deliverCopy), so none of this run's is handed on after this.
func stopWatchLocked(w *copyWatch) {
	if w.cancel != nil {
		w.cancel()
		w.cancel, w.in = nil, nil
	}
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
		stopWatchLocked(w)
		delete(m.copies, id)
	}
}

// pauseCopies counts a guest attachment that can type in terminal id and
// ends its watch while there is one (ADR-0010 §7.3, G1 of the second
// review of #190): the typist's input is not the owner's, and the watch
// reads the panes around every input of the owner's, so with someone else
// typing, a copy the owner's keystroke let through could be the typist's
// program's. It reports whether this is the first typist. resumeCopies
// undoes it.
func (m *Manager) pauseCopies(id string) bool {
	m.cpMu.Lock()
	defer m.cpMu.Unlock()
	m.typists[id]++
	if m.typists[id] > 1 {
		return false
	}
	if t := m.resuming[id]; t != nil {
		// Back within copyResumeDelay: the watch was never started again,
		// and the pause is not said again.
		t.Stop()
		delete(m.resuming, id)
		return false
	}
	if w := m.copies[id]; w != nil {
		stopWatchLocked(w)
	}
	return true
}

// resumeCopies: a typist of terminal id has detached; copyResumeDelay
// after the last one, unless a typist is back by then, the watch starts
// again if any attachment takes copies.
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
			return // a typist came back (pauseCopies), or Close
		}
		delete(m.resuming, id)
		tc, ok := m.terminals.(provider.TerminalCopies)
		if w := m.copies[id]; ok && w != nil {
			m.startWatchLocked(tc, id, w, false) // reads from the next input
		}
	})
	m.resuming[id] = t
}

// runCopyWatch runs terminal id's watch until ctx ends, starting it again
// (copyRetry, doubling to copyRetryMax) when it ends. Only the first run,
// and only if an attachment's arrival started it, reads from its start; a
// run started again reads from the next input.
func (m *Manager) runCopyWatch(ctx context.Context, tc provider.TerminalCopies, id string, w *copyWatch, arrival bool) {
	wait := copyRetry
	var logged time.Time
	quiet := 0
	for {
		t0 := time.Now()
		err := tc.WatchCopies(ctx, id, func(in provider.CopyInput) {
			m.cpMu.Lock()
			live := ctx.Err() == nil // not a run that was stopped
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
	// A copy from a pane no viewer sees (another window, or behind a
	// zoom) is dropped. Should the window change between the copy and
	// this check, the copy is judged by the window shown at the check.
	vctx, cancel := context.WithTimeout(ctx, copyVisibleTimeout)
	visible, err := tc.PaneVisible(vctx, id, pane)
	cancel()
	if err != nil || !visible {
		return
	}
	// Handed on under cpMu, with this run live: once pauseCopies has
	// stopped it (a typist attached), nothing of it reaches anyone. Copy
	// only appends to what the attachment's reader reads.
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

// closeCopies ends every watch (Close) and waits, bounded, for them.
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

// CopyWatches is the number of terminals being watched for copies.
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
