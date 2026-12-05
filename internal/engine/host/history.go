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

package host

import (
	"bytes"
	"context"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/lem-app/lem/internal/engine/streamtype"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// terminalHistorian is a TerminalStream that can read its terminal's
// history (resources.TerminalStream does, through the tmux provider):
// tag 6, the frame's history view (ADR-0004 §4.1.3, notes S).
type terminalHistorian interface {
	HasHistory() bool
	History(ctx context.Context) (text []byte, alt, cut bool, err error)
}

// The bounds of tag 6. A snapshot is one tmux call (capture-pane), taken
// only on open, one at a time per stream, at most one each historyGap, and
// on the engine at most historySlots at once and one each historyEngineGap
// (about four a second, however many streams ask); pages are read from it, in
// memory. A stream holds at most one snapshot (an open replaces it), at
// most historyMaxLines lines (the provider bounds its bytes), dropped on
// close, after historyIdle unused, and with the stream; and all streams
// together hold at most historyBudget bytes, past which an open is
// answered unavailable.
var (
	historyGap      = 500 * time.Millisecond
	historyIdle     = 10 * time.Minute
	historySlots    = make(chan struct{}, 2)
	historyBudget   = int64(64 << 20)
	historyHeld     atomic.Int64
	historyMaxLines = 20000
	historyQueue    = 4

	historyEngineGap = 250 * time.Millisecond
	// historyEngine is the engine's next capture turn.
	historyEngine captureTurn

	// Guests' streams (a lease through a share, ADR-0010 §7.1) have their
	// own, smaller pool, apart from the owner's: one capture at a time
	// across every guest, one each guestHistoryEngineGap, and
	// guestHistoryBudget bytes held in all, so that guests can neither
	// queue the owner's history nor take its memory (review finding 8,
	// #190). Each guest stream keeps historyGap and historyMaxLines.
	guestHistorySlots     = make(chan struct{}, 1)
	guestHistoryBudget    = int64(16 << 20)
	guestHistoryHeld      atomic.Int64
	guestHistoryEngineGap = time.Second
	guestHistoryEngine    captureTurn
)

// captureTurn is a pool's next capture turn.
type captureTurn struct {
	sync.Mutex
	next time.Time
}

// historyTurn waits for the pool's next capture turn, one each gap across
// its streams; false if stop came first.
func historyTurn(turn *captureTurn, stop <-chan struct{}, gap time.Duration) bool {
	turn.Lock()
	at := time.Now()
	if turn.next.After(at) {
		at = turn.next
	}
	turn.next = at.Add(gap)
	turn.Unlock()
	wait := time.Until(at)
	if wait <= 0 {
		return true
	}
	t := time.NewTimer(wait)
	defer t.Stop()
	select {
	case <-stop:
		return false
	case <-t.C:
		return true
	}
}

// historySnap is one snapshot: its lines (each ended by "\n") and the SGR
// state each starts in, so that any page can start from the defaults.
type historySnap struct {
	id     uint32
	lines  [][]byte
	states []string
	cut    bool
	size   int64
}

// historyServer answers one terminal stream's tag 6 requests, in order, on
// its own goroutine: a capture never holds up the stream's input.
type historyServer struct {
	ts   terminalHistorian
	s    streamtype.Stream
	reqs chan wire.HistoryRequest
	stop chan struct{}
	once sync.Once

	// The limits as they were when the stream opened (tests change them
	// between streams), read by run alone.
	gap, idle time.Duration
	engineGap time.Duration
	budget    int64
	maxLines  int
	slots     chan struct{}
	held      *atomic.Int64
	turn      *captureTurn

	// Owned by run.
	snap   *historySnap
	nextID uint32
	last   time.Time // the last capture
}

// newHistoryServer serves a stream's tag 6 from the owner's pool, or from
// the guests' when guest (the stream's lease is through a share).
func newHistoryServer(ts terminalHistorian, s streamtype.Stream, guest bool) *historyServer {
	hs := &historyServer{ts: ts, s: s, reqs: make(chan wire.HistoryRequest, historyQueue), stop: make(chan struct{}),
		gap: historyGap, idle: historyIdle, engineGap: historyEngineGap, budget: historyBudget, maxLines: historyMaxLines,
		slots: historySlots, held: &historyHeld, turn: &historyEngine}
	if guest {
		hs.engineGap, hs.budget, hs.slots, hs.held, hs.turn = guestHistoryEngineGap, guestHistoryBudget, guestHistorySlots, &guestHistoryHeld, &guestHistoryEngine
	}
	go hs.run()
	return hs
}

// request queues r; past historyQueue waiting it is dropped (the frame has
// one in flight at a time, so only a frame that floods loses any), but an
// open is answered unavailable at once: the frame waits for that answer.
func (hs *historyServer) request(r wire.HistoryRequest) {
	select {
	case <-hs.stop:
		return
	default:
	}
	select {
	case hs.reqs <- r:
	default:
		if r.Op == wire.HistoryOpen {
			_ = hs.s.WriteDAT(wire.EncodeHistoryAnswer(wire.HistoryAnswer{Op: wire.HistoryOpen, Flags: wire.HistoryUnavailable}))
		}
	}
}

// close ends the server and frees its snapshot.
func (hs *historyServer) close() { hs.once.Do(func() { close(hs.stop) }) }

func (hs *historyServer) run() {
	idle := time.NewTimer(hs.idle)
	defer func() {
		idle.Stop()
		hs.drop()
	}()
	for {
		select {
		case <-hs.stop:
			return
		case <-idle.C:
			hs.drop()
		case r := <-hs.reqs:
			if !hs.serve(r) {
				return
			}
			// Idle from the end of each request (Go 1.23 timers: Reset
			// drops a tick that fired meanwhile, during a capture).
			idle.Reset(hs.idle)
		}
	}
}

// serve answers r; false when the stream can take no more.
func (hs *historyServer) serve(r wire.HistoryRequest) bool {
	var a wire.HistoryAnswer
	switch r.Op {
	case wire.HistoryOpen:
		a = hs.open(r.Lines)
	case wire.HistoryPage:
		if hs.snap == nil || hs.snap.id != r.Snap {
			a = wire.HistoryAnswer{Op: wire.HistoryPage, Flags: wire.HistoryGone}
		} else {
			a = hs.snap.page(wire.HistoryPage, r.From, int(r.Lines))
		}
	case wire.HistoryClose:
		if hs.snap != nil && hs.snap.id == r.Snap {
			hs.drop()
		}
		return true
	}
	// Ended meanwhile (close, revocation, the stream's end): no answer.
	select {
	case <-hs.stop:
		return false
	default:
	}
	return hs.s.WriteDAT(wire.EncodeHistoryAnswer(a)) == nil
}

func (hs *historyServer) drop() {
	if hs.snap != nil {
		hs.held.Add(-hs.snap.size)
		hs.snap = nil
	}
}

// open takes a new snapshot and answers its newest lines.
func (hs *historyServer) open(lines uint16) wire.HistoryAnswer {
	none := func(flags byte) wire.HistoryAnswer { return wire.HistoryAnswer{Op: wire.HistoryOpen, Flags: flags} }
	hs.drop()
	if wait := time.Until(hs.last.Add(hs.gap)); wait > 0 {
		t := time.NewTimer(wait)
		select {
		case <-hs.stop:
			t.Stop()
			return none(wire.HistoryUnavailable)
		case <-t.C:
		}
	}
	if !historyTurn(hs.turn, hs.stop, hs.engineGap) {
		return none(wire.HistoryUnavailable)
	}
	select {
	case hs.slots <- struct{}{}:
	case <-hs.stop:
		return none(wire.HistoryUnavailable)
	}
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		select {
		case <-hs.stop:
		case <-ctx.Done():
		}
		cancel()
	}()
	text, alt, cut, err := hs.ts.History(ctx)
	cancel()
	<-hs.slots
	hs.last = time.Now()
	switch {
	case err != nil:
		return none(wire.HistoryUnavailable)
	case alt:
		return none(wire.HistoryAlt)
	}
	snap := newHistorySnap(text, cut, hs.maxLines)
	if hs.held.Add(snap.size) > hs.budget {
		hs.held.Add(-snap.size)
		return none(wire.HistoryUnavailable)
	}
	hs.nextID++
	if hs.nextID == 0 {
		hs.nextID = 1
	}
	snap.id = hs.nextID
	hs.snap = snap
	return snap.page(wire.HistoryOpen, 0, int(lines))
}

func newHistorySnap(text []byte, cut bool, maxLines int) *historySnap {
	lines := splitLines(text)
	if len(lines) > maxLines {
		lines = lines[len(lines)-maxLines:]
		cut = true
	}
	// The kept lines, last one ended, in a buffer of their own: what the
	// budget counts is what is held, not the capture behind them (all of
	// it, or the tail the provider kept, or the lines past maxLines).
	n := 1
	for _, l := range lines {
		n += len(l)
	}
	kept := make([]byte, 0, n)
	for _, l := range lines {
		kept = append(kept, l...)
	}
	if len(kept) > 0 && kept[len(kept)-1] != '\n' {
		kept = append(kept, '\n')
	}
	lines = splitLines(kept)
	snap := &historySnap{lines: lines, states: make([]string, len(lines)), cut: cut}
	var st sgrState
	for i, l := range lines {
		snap.states[i] = st.String()
		st.scan(l)
		snap.size += int64(len(l)) + 48
	}
	return snap
}

// splitLines is text's lines, each with its "\n" (the last may lack one).
func splitLines(text []byte) [][]byte {
	lines := bytes.SplitAfter(text, []byte("\n"))
	if n := len(lines); n > 0 && len(lines[n-1]) == 0 {
		lines = lines[:n-1]
	}
	return lines
}

// page answers the lines older than the newest from: as many of the lines
// asked for as fit in one answer, the newest of them first in.
func (sn *historySnap) page(op byte, from uint32, lines int) wire.HistoryAnswer {
	total := uint32(len(sn.lines))
	a := wire.HistoryAnswer{Op: op, Snap: sn.id, Total: total, From: min(from, total)}
	if sn.cut {
		a.Flags = wire.HistoryCut
	}
	end := int(total - a.From) // exclusive
	budget := wire.MaxHistoryAnswer - wire.HistoryAnswerHead
	used := 0
	first := end
	for first > 0 && end-first < lines {
		n := len(sn.lines[first-1])
		if used+n+len(sn.states[first-1]) > budget {
			break
		}
		used += n
		first--
	}
	var text []byte
	switch {
	case first < end:
		text = make([]byte, 0, len(sn.states[first])+used)
		text = append(text, sn.states[first]...)
		for _, l := range sn.lines[first:end] {
			text = append(text, l...)
		}
	case end > 0 && lines > 0:
		// One line longer than an answer: its start, cut where no
		// character or escape is split.
		first = end - 1
		l := sn.lines[first]
		keep := budget - len(sn.states[first]) - len("\x1b[0m…\n")
		text = append([]byte(sn.states[first]), cutLine(l, keep)...)
		text = append(text, "\x1b[0m…\n"...)
	}
	a.Count = uint16(end - first)
	a.Text = text
	return a
}

// cutLine is at most n bytes of l's start, ending neither inside a UTF-8
// sequence nor inside an escape sequence.
func cutLine(l []byte, n int) []byte {
	if n >= len(l) {
		return l
	}
	l = l[:n]
	for len(l) > 0 && l[len(l)-1]&0xc0 == 0x80 {
		l = l[:len(l)-1]
	}
	if len(l) > 0 && l[len(l)-1] >= 0xc0 {
		l = l[:len(l)-1]
	}
	if i := openEscape(l); i >= 0 {
		l = l[:i]
	}
	return l
}

// openEscape is where an escape sequence that l leaves unfinished starts,
// or -1: a CSI without its final byte, or a string (OSC, DCS, APC, PM, SOS)
// without its BEL or ST, whatever it holds (an OSC 8 link's "m" is not an
// SGR's end).
func openEscape(l []byte) int {
	for i := 0; i < len(l); i++ {
		if l[i] != 0x1b {
			continue
		}
		if i+1 >= len(l) {
			return i
		}
		switch l[i+1] {
		case '[':
			j := i + 2
			for j < len(l) && l[j] >= 0x20 && l[j] <= 0x3f {
				j++
			}
			if j >= len(l) {
				return i
			}
			i = j
		case ']', 'P', '_', '^', 'X':
			j := i + 2
			for j < len(l) && l[j] != 0x07 && l[j] != 0x1b {
				j++
			}
			switch {
			case j >= len(l), l[j] == 0x1b && j+1 >= len(l):
				return i
			case l[j] == 0x1b && l[j+1] == '\\':
				i = j + 1
			case l[j] == 0x1b:
				i = j - 1 // the ESC ends the string and starts what follows
			default:
				i = j
			}
		default:
			i++
		}
	}
	return -1
}

// sgrState is the graphic rendition a line of capture-pane -e leaves
// behind: tmux writes only the changes from one cell to the next, across
// lines too, so a page that starts mid-history needs the state its first
// line starts in. attrs are the set attribute numbers (1..9, 53); fg, bg
// and ul the colour parameters as written (39, 38;5;208, 38:2::1:2:3, …).
type sgrState struct {
	attrs      uint16
	fg, bg, ul string
}

// scan applies each SGR sequence in line.
func (st *sgrState) scan(line []byte) {
	for i := 0; i < len(line); i++ {
		if line[i] != 0x1b || i+1 >= len(line) || line[i+1] != '[' {
			continue
		}
		j := i + 2
		for j < len(line) && (line[j] >= '0' && line[j] <= '9' || line[j] == ';' || line[j] == ':') {
			j++
		}
		if j < len(line) && line[j] == 'm' {
			st.apply(string(line[i+2 : j]))
		}
		i = j
	}
}

func (st *sgrState) apply(params string) {
	ps := strings.Split(params, ";")
	for i := 0; i < len(ps); i++ {
		p := ps[i]
		head, _, joined := strings.Cut(p, ":")
		n, err := strconv.Atoi(head)
		if p == "" {
			n, err = 0, nil
		}
		if err != nil {
			continue
		}
		// An extended colour: 38;5;n or 38;2;r;g;b, or one colon-joined
		// parameter (38:5:n, 38:2::r:g:b).
		colour := func() string {
			if joined {
				return p
			}
			k := 0
			if i+1 < len(ps) {
				switch ps[i+1] {
				case "5":
					k = 2
				case "2":
					k = 4
				}
			}
			k = min(k, len(ps)-1-i)
			c := strings.Join(ps[i:i+1+k], ";")
			i += k
			return c
		}
		switch {
		case n == 0:
			*st = sgrState{}
		case n >= 1 && n <= 9:
			st.attrs |= 1 << n
		case n == 21:
			st.attrs |= 1 << 4 // double underline: an underline here
		case n == 22:
			st.attrs &^= 1<<1 | 1<<2
		case n == 23:
			st.attrs &^= 1 << 3
		case n == 24:
			st.attrs &^= 1 << 4
		case n == 25:
			st.attrs &^= 1<<5 | 1<<6
		case n == 27:
			st.attrs &^= 1 << 7
		case n == 28:
			st.attrs &^= 1 << 8
		case n == 29:
			st.attrs &^= 1 << 9
		case n == 53:
			st.attrs |= 1 << 10
		case n == 55:
			st.attrs &^= 1 << 10
		case n >= 30 && n <= 37, n >= 90 && n <= 97:
			st.fg = p
		case n == 38:
			st.fg = colour()
		case n == 39:
			st.fg = ""
		case n >= 40 && n <= 47, n >= 100 && n <= 107:
			st.bg = p
		case n == 48:
			st.bg = colour()
		case n == 49:
			st.bg = ""
		case n == 58:
			st.ul = colour()
		case n == 59:
			st.ul = ""
		}
	}
}

// String is the sequence that sets st from the defaults: "" for the
// defaults themselves.
func (st sgrState) String() string {
	if st == (sgrState{}) {
		return ""
	}
	var b strings.Builder
	b.WriteString("\x1b[0")
	for n := 1; n <= 10; n++ {
		if st.attrs&(1<<n) == 0 {
			continue
		}
		code := n
		if n == 10 {
			code = 53
		}
		b.WriteString(";" + strconv.Itoa(code))
	}
	for _, c := range []string{st.fg, st.bg, st.ul} {
		if c != "" {
			b.WriteString(";" + c)
		}
	}
	b.WriteString("m")
	return b.String()
}
