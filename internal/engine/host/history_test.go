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
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// historyMu runs the tests that use history one at a time, beside the
// package's other tests: a stream draws on the engine-wide history pools
// (slots, budget, capture turns), which are package variables, and some of
// these tests set those limits or measure the turns.
var historyMu sync.Mutex

func historyAlone(t *testing.T) {
	t.Parallel()
	historyMu.Lock()
	t.Cleanup(historyMu.Unlock)
}

// historyTerminal is a terminal whose history is text (or alt, or err);
// calls counts its reads, at the times in at; hold, when set, blocks each
// read until it is closed.
type historyTerminal struct {
	scrollTerminal
	text  []byte
	alt   bool
	err   error
	hold  chan struct{}
	calls atomic.Int64
	busy  atomic.Int64 // reads in progress, and the most at once
	most  atomic.Int64
	hmu   sync.Mutex
	at    []time.Time
}

func newHistoryTerminal(text string) *historyTerminal {
	return &historyTerminal{
		scrollTerminal: scrollTerminal{echoTerminal: echoTerminal{out: make(chan []byte, 64), done: make(chan struct{})}},
		text:           []byte(text),
	}
}

func (h *historyTerminal) HasHistory() bool { return true }
func (h *historyTerminal) History(ctx context.Context) ([]byte, bool, bool, error) {
	h.calls.Add(1)
	n := h.busy.Add(1)
	defer h.busy.Add(-1)
	for {
		m := h.most.Load()
		if n <= m || h.most.CompareAndSwap(m, n) {
			break
		}
	}
	h.hmu.Lock()
	h.at = append(h.at, time.Now())
	h.hmu.Unlock()
	if h.hold != nil {
		select {
		case <-h.hold:
		case <-ctx.Done():
			return nil, false, false, ctx.Err()
		}
	}
	return h.text, h.alt, false, h.err
}

// noHistory can scroll but has no history (HasHistory false).
type noHistory struct{ *historyTerminal }

func (*noHistory) HasHistory() bool { return false }

// histConn opens a terminal stream on ts and returns its handler and stream.
func histConn(t *testing.T, ts TerminalStream) (*terminalHandler, *unitStream) {
	t.Helper()
	s := newUnitStream()
	h := &terminalHandler{hc: unitConn(&unitResources{term: ts}), ref: protocol.Ref{Kind: "terminal", ID: "trm_x"}}
	if err := h.OnSYN(s, []byte(`{"type":"terminal","resource":"trm_x","mode":"control","cols":80,"rows":24}`), false); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = h.OnFIN(s, nil)
		_ = ts.Close()
	})
	return h, s
}

func ask(t *testing.T, h *terminalHandler, r wire.HistoryRequest) {
	t.Helper()
	if err := h.OnDAT(nil, wire.EncodeHistoryRequest(r)); err != nil {
		t.Fatal(err)
	}
}

// answers waits for n tag 6 answers on s (and fails on more after a
// moment, when exact).
func answers(t *testing.T, s *unitStream, n int, exact bool) []wire.HistoryAnswer {
	t.Helper()
	get := func() []wire.HistoryAnswer {
		s.mu.Lock()
		defer s.mu.Unlock()
		var out []wire.HistoryAnswer
		for _, d := range s.dats {
			if len(d) > 0 && d[0] == wire.TagHistory {
				a, err := wire.DecodeHistoryAnswer(d)
				if err != nil {
					t.Fatalf("an answer the frame refuses (%d bytes): %v", len(d), err)
				}
				out = append(out, a)
			}
		}
		return out
	}
	deadline := time.Now().Add(5 * time.Second)
	for len(get()) < n && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if exact {
		time.Sleep(100 * time.Millisecond)
	}
	got := get()
	if len(got) < n || (exact && len(got) != n) {
		t.Fatalf("%d answers, want %d", len(got), n)
	}
	return got
}

var sgrRE = regexp.MustCompile(`\x1b\[[0-9;:]*m`)

func numbered(n int) string {
	var b strings.Builder
	for i := 1; i <= n; i++ {
		fmt.Fprintf(&b, "line %d\n", i)
	}
	return b.String()
}

// The SYN reply says history only where the stream can read it.
func TestHistorySYNReply(t *testing.T) {
	historyAlone(t)
	for _, tc := range []struct {
		ts   TerminalStream
		want string
	}{
		{newHistoryTerminal("a\n"), `{"scroll":true,"history":true}`},
		{&noHistory{newHistoryTerminal("a\n")}, `{"scroll":true}`},
	} {
		_, s := histConn(t, tc.ts)
		s.mu.Lock()
		got := string(s.syns[0])
		s.mu.Unlock()
		if got != tc.want {
			t.Fatalf("%T: %q, want %q", tc.ts, got, tc.want)
		}
	}
}

// Open reads the history once; pages come from that snapshot, newest first,
// until the start; together they are the history, in order.
func TestHistoryPages(t *testing.T) {
	historyAlone(t)
	ts := newHistoryTerminal(numbered(2500))
	h, s := histConn(t, ts)
	ask(t, h, wire.HistoryRequest{Op: wire.HistoryOpen, Lines: 200})
	a := answers(t, s, 1, false)[0]
	if a.Op != wire.HistoryOpen || a.Snap == 0 || a.Total != 2500 || a.From != 0 || a.Count != 200 || a.Flags != 0 {
		t.Fatalf("open: %+v", a)
	}
	pages := [][]byte{a.Text}
	from := uint32(a.Count)
	for i := 0; from < a.Total; i++ {
		ask(t, h, wire.HistoryRequest{Op: wire.HistoryPage, Snap: a.Snap, From: from, Lines: 1000})
		p := answers(t, s, i+2, false)[i+1]
		if p.Op != wire.HistoryPage || p.From != from || p.Count == 0 || p.Snap != a.Snap {
			t.Fatalf("page %d: %+v", i, p)
		}
		pages = append([][]byte{p.Text}, pages...)
		from += uint32(p.Count)
	}
	if got := string(bytes.Join(pages, nil)); got != numbered(2500) {
		t.Fatalf("the pages are not the history: %d bytes", len(got))
	}
	if n := ts.calls.Load(); n != 1 {
		t.Fatalf("%d history reads for one open and its pages", n)
	}
}

// Each answer starts from the default attributes: the state its first line
// inherits comes first.
func TestHistorySGRCarried(t *testing.T) {
	historyAlone(t)
	ts := newHistoryTerminal("\x1b[1;38;5;208mone\ntwo\x1b[22;48;2;1;2;3m\nthree\n\x1b[0mfour\n")
	h, s := histConn(t, ts)
	ask(t, h, wire.HistoryRequest{Op: wire.HistoryOpen, Lines: 1})
	a := answers(t, s, 1, false)[0]
	// 22 ended the bold; the colours go on to the end.
	want := []string{
		"\x1b[0;38;5;208;48;2;1;2;3m\x1b[0mfour\n",
		"\x1b[0;38;5;208;48;2;1;2;3mthree\n",
		"\x1b[0;1;38;5;208mtwo\x1b[22;48;2;1;2;3m\n",
		"\x1b[1;38;5;208mone\n",
	}
	if string(a.Text) != want[0] {
		t.Fatalf("newest: %q, want %q", a.Text, want[0])
	}
	for i := 1; i < len(want); i++ {
		ask(t, h, wire.HistoryRequest{Op: wire.HistoryPage, Snap: a.Snap, From: uint32(i), Lines: 1})
		if p := answers(t, s, i+1, false)[i]; string(p.Text) != want[i] {
			t.Fatalf("from %d: %q, want %q", i, p.Text, want[i])
		}
	}
}

func TestSGRState(t *testing.T) {
	historyAlone(t)
	for _, c := range []struct{ in, want string }{
		{"", ""},
		{"\x1b[1m\x1b[31m", "\x1b[0;1;31m"},
		{"\x1b[1;2;3;4;5;7;8;9m\x1b[22;23;24;25;27;28;29m", ""},
		{"\x1b[1;31m\x1b[m", ""},
		{"\x1b[38:2::1:2:3;48:5:17;58;5;1m", "\x1b[0;38:2::1:2:3;48:5:17;58;5;1m"},
		{"\x1b[38;5m", "\x1b[0;38;5m"}, // cut short: kept as written, nothing read past it
		{"\x1b[91;101m\x1b[39;49m", ""},
		{"\x1b[53m\x1b[21m", "\x1b[0;4;53m"},
		{"x\x1b[1", ""}, // unended
		{"\x1b[?1049h\x1b]0;t\a", ""},
	} {
		var st sgrState
		st.scan([]byte(c.in))
		if got := st.String(); got != c.want {
			t.Errorf("%q: %q, want %q", c.in, got, c.want)
		}
	}
}

// every answer fits one SWSP chunk, a line longer than that
// included (its start, cut cleanly); a snapshot keeps at most
// historyMaxLines lines and says it was cut.
func TestHistoryAnswerBounds(t *testing.T) {
	historyAlone(t)
	long := strings.Repeat("\x1b[31m中x", 20000) + "\n"
	ts := newHistoryTerminal("a\n" + long + strings.Repeat("y", 30000) + "\n")
	h, s := histConn(t, ts)
	ask(t, h, wire.HistoryRequest{Op: wire.HistoryOpen, Lines: 1000})
	a := answers(t, s, 1, false)[0]
	if a.Count != 1 || len(wire.EncodeHistoryAnswer(a)) > wire.MaxHistoryAnswer {
		t.Fatalf("open %+v (%d bytes)", a.Count, len(a.Text))
	}
	ask(t, h, wire.HistoryRequest{Op: wire.HistoryPage, Snap: a.Snap, From: 1, Lines: 1000})
	p := answers(t, s, 2, false)[1]
	if p.Count != 1 || len(wire.EncodeHistoryAnswer(p)) > wire.MaxHistoryAnswer || !bytes.HasSuffix(p.Text, []byte("\x1b[0m…\n")) {
		t.Fatalf("the long line: count %d, %d bytes, ends %q", p.Count, len(p.Text), p.Text[max(0, len(p.Text)-12):])
	}
	body := bytes.TrimSuffix(p.Text, []byte("\x1b[0m…\n"))
	if !utf8Valid(body) || bytes.Count(body, []byte{0x1b}) != len(sgrRE.FindAll(body, -1)) {
		t.Fatalf("the cut split a character or an escape: %q", body[len(body)-12:])
	}

	old := historyMaxLines
	historyMaxLines = 100
	t.Cleanup(func() { historyMaxLines = old })
	ts2 := newHistoryTerminal(numbered(250))
	h2, s2 := histConn(t, ts2)
	ask(t, h2, wire.HistoryRequest{Op: wire.HistoryOpen, Lines: 10})
	b := answers(t, s2, 1, false)[0]
	if b.Total != 100 || b.Flags != wire.HistoryCut || !bytes.HasSuffix(b.Text, []byte("line 250\n")) {
		t.Fatalf("over historyMaxLines: %+v", b)
	}
}

// the engine reads at most one history each historyEngineGap,
// however many streams ask at once.
func TestHistoryEngineRate(t *testing.T) {
	// Serial: it measures the time between reads, which load from other
	// tests skews.
	old := historyEngineGap
	historyEngineGap = 100 * time.Millisecond
	t.Cleanup(func() { historyEngineGap = old })
	var terms []*historyTerminal
	var conns []*terminalHandler
	for range 5 {
		tt := newHistoryTerminal("a\n")
		terms = append(terms, tt)
		h, _ := histConn(t, tt)
		conns = append(conns, h)
	}
	for _, h := range conns {
		ask(t, h, wire.HistoryRequest{Op: wire.HistoryOpen, Lines: 1})
	}
	var at []time.Time
	deadline := time.Now().Add(5 * time.Second)
	for len(at) < 5 && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
		at = at[:0]
		for _, tt := range terms {
			tt.hmu.Lock()
			at = append(at, tt.at...)
			tt.hmu.Unlock()
		}
	}
	if len(at) != 5 {
		t.Fatalf("%d reads, want 5", len(at))
	}
	slices.SortFunc(at, func(a, b time.Time) int { return a.Compare(b) })
	for i := 1; i < len(at); i++ {
		if d := at[i].Sub(at[i-1]); d < historyEngineGap-5*time.Millisecond {
			t.Fatalf("engine-wide reads %v apart, under %v", d, historyEngineGap)
		}
	}
}

// once tag 6 ends on a stream (its close, the lease's revocation,
// the stream's end), nothing more is answered on it: a read in progress and
// the requests queued behind it go unanswered.
func TestHistoryNoAnswerAfterClose(t *testing.T) {
	historyAlone(t)
	ts := newHistoryTerminal(numbered(30))
	ts.hold = make(chan struct{})
	h, s := histConn(t, ts)
	ask(t, h, wire.HistoryRequest{Op: wire.HistoryOpen, Lines: 5})
	ask(t, h, wire.HistoryRequest{Op: wire.HistoryPage, Snap: 1, From: 5, Lines: 5})
	deadline := time.Now().Add(3 * time.Second)
	for ts.busy.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	h.closeHistory()
	close(ts.hold)
	ask(t, h, wire.HistoryRequest{Op: wire.HistoryOpen, Lines: 5})
	time.Sleep(300 * time.Millisecond)
	if got := answers(t, s, 0, true); len(got) != 0 {
		t.Fatalf("%d answers after tag 6 ended: %+v", len(got), got)
	}
}

// A snapshot keeps its lines in a buffer of its own, whether the capture
// was cut by lines (over historyMaxLines), by bytes (the provider's tail of
// a larger read) or not at all: the budget counts what is held, and
// nothing holds the capture behind it.
func TestHistorySnapOwnBuffer(t *testing.T) {
	historyAlone(t)
	big := []byte(numbered(300))
	tail := big[len(big)-len("line 299\nline 300\n"):] // the provider's byte cut
	for _, c := range []struct {
		name  string
		text  []byte
		cut   bool
		lines int
		first string
	}{
		{"cut by lines", big, false, 10, "line 291\n"},
		{"cut by bytes", tail, true, 100, "line 299\n"},
		{"not cut", big[:len(big)-1], false, 1000, "line 1\n"},
	} {
		sn := newHistorySnap(c.text, c.cut, c.lines)
		last := string(sn.lines[len(sn.lines)-1])
		if !sn.cut != (c.name == "not cut") || last != "line 300\n" || string(sn.lines[0]) != c.first {
			t.Fatalf("%s: cut %v, %q .. %q", c.name, sn.cut, sn.lines[0], last)
		}
		held := 0
		for _, l := range sn.lines {
			held += len(l)
		}
		if int64(held) > sn.size {
			t.Fatalf("%s: %d bytes held, %d counted", c.name, held, sn.size)
		}
		saved := bytes.Clone(big)
		for i := range big {
			big[i] = 'x'
		}
		if string(sn.lines[0]) != c.first || string(sn.lines[len(sn.lines)-1]) != "line 300\n" {
			t.Fatalf("%s: the snapshot shares the capture's buffer: %q", c.name, sn.lines[0])
		}
		copy(big, saved)
	}
}

// A cut ends before an escape sequence it would leave open: a CSI without
// its final byte, or a string without its end, even one holding an "m".
func TestCutLine(t *testing.T) {
	historyAlone(t)
	for _, c := range []struct {
		in   string
		n    int
		want string
	}{
		{"ab\x1b[31mcd", 8, "ab\x1b[31mc"},
		{"ab\x1b[31mcd", 5, "ab"},
		{"ab\x1b]8;;http://xm.test/\x07link\x1b]8;;\x07", 16, "ab"},
		{"ab\x1b]8;;http://xm.test/\x07link\x1b]8;;\x07", 25, "ab\x1b]8;;http://xm.test/\x07li"},
		{"ab\x1b]8;;x\x1b\\cd", 11, "ab\x1b]8;;x\x1b\\c"},
		{"ab\x1b]8;;x\x1bQQ", 9, "ab"},
		{"ab中cd", 4, "ab"},
	} {
		if got := string(cutLine([]byte(c.in), c.n)); got != c.want {
			t.Errorf("cutLine(%q, %d) = %q, want %q", c.in, c.n, got, c.want)
		}
	}
}

func utf8Valid(b []byte) bool { return strings.ToValidUTF8(string(b), "�") == string(b) }

// a frame cannot make the engine read the history in a loop: opens
// are read one at a time per stream and at least historyGap apart, the
// engine reads at most historySlots at once, and a flood of requests is
// dropped past historyQueue waiting (an open dropped is answered
// unavailable, so the frame never waits for it).
func TestHistoryRate(t *testing.T) {
	// Serial: it measures the time between reads, which load from other
	// tests skews.
	oldGap := historyGap
	historyGap = 80 * time.Millisecond
	t.Cleanup(func() { historyGap = oldGap })

	ts := newHistoryTerminal(numbered(10))
	h, s := histConn(t, ts)
	for range 50 {
		ask(t, h, wire.HistoryRequest{Op: wire.HistoryOpen, Lines: 5})
	}
	// Every open is answered: read, or (dropped) unavailable.
	got := answers(t, s, 50, true)
	read := 0
	for _, a := range got {
		if a.Flags&wire.HistoryUnavailable == 0 {
			read++
		}
	}
	// One read at once, historyQueue waiting, one taken off the queue as
	// the flood still arrives: the rest are dropped.
	if n := ts.calls.Load(); n > int64(historyQueue)+2 || read > historyQueue+2 || read == 0 {
		t.Fatalf("50 opens at once read the history %d times (%d answers with text)", n, read)
	}
	ts.hmu.Lock()
	for i := 1; i < len(ts.at); i++ {
		if d := ts.at[i].Sub(ts.at[i-1]); d < historyGap-5*time.Millisecond {
			t.Fatalf("reads %v apart, under historyGap", d)
		}
	}
	ts.hmu.Unlock()

	// Engine-wide: at most historySlots reads at once.
	hold := make(chan struct{})
	var terms []*historyTerminal
	for range 5 {
		tt := newHistoryTerminal("a\n")
		tt.hold = hold
		terms = append(terms, tt)
		hh, _ := histConn(t, tt)
		ask(t, hh, wire.HistoryRequest{Op: wire.HistoryOpen, Lines: 1})
	}
	// Long enough for every one of them to start, were nothing in the way
	// (historyEngineGap staggers them; historySlots caps them).
	time.Sleep(5*historyEngineGap + 100*time.Millisecond)
	var busy int64
	for _, tt := range terms {
		busy += tt.busy.Load()
	}
	close(hold)
	if busy > int64(cap(historySlots)) {
		t.Fatalf("%d history reads at once, over %d", busy, cap(historySlots))
	}
	if busy == 0 {
		t.Fatal("no read started")
	}
}

// Pages of a snapshot that is not there (never opened, closed, replaced,
// idle too long) are answered gone; a full-screen program's pane is
// answered alt and a failed read unavailable, neither keeping a snapshot.
func TestHistoryStates(t *testing.T) {
	historyAlone(t)
	oldIdle := historyIdle
	historyIdle = 150 * time.Millisecond
	t.Cleanup(func() { historyIdle = oldIdle })
	ts := newHistoryTerminal(numbered(30))
	h, s := histConn(t, ts)
	page := func(snap uint32) wire.HistoryRequest {
		return wire.HistoryRequest{Op: wire.HistoryPage, Snap: snap, From: 1, Lines: 1}
	}
	// One at a time, as the frame asks.
	steps := []struct {
		r    wire.HistoryRequest
		want string
	}{
		{page(1), "gone"},
		{wire.HistoryRequest{Op: wire.HistoryOpen, Lines: 1}, "open 1"},
		{page(1), "page 1"},
		{page(2), "gone"},
		{wire.HistoryRequest{Op: wire.HistoryClose, Snap: 1}, ""},
		{page(1), "gone"},
		{wire.HistoryRequest{Op: wire.HistoryOpen, Lines: 1}, "open 2"},
	}
	n := 0
	for i, st := range steps {
		ask(t, h, st.r)
		if st.want == "" {
			continue
		}
		n++
		a := answers(t, s, n, false)[n-1]
		d := fmt.Sprintf("%s %d", map[byte]string{1: "open", 2: "page"}[a.Op], a.Snap)
		if a.Flags == wire.HistoryGone {
			d = "gone"
		}
		if d != st.want {
			t.Fatalf("step %d: %s, want %s (%+v)", i, d, st.want, a)
		}
	}
	if historyHeld.Load() == 0 {
		t.Fatal("an open snapshot holds nothing")
	}
	time.Sleep(3 * historyIdle)
	ask(t, h, page(2))
	if a := answers(t, s, n+1, false)[n]; a.Flags != wire.HistoryGone {
		t.Fatalf("a snapshot outlived historyIdle: %+v", a)
	}
	if n := historyHeld.Load(); n != 0 {
		t.Fatalf("%d bytes held after the snapshot went", n)
	}

	alt := newHistoryTerminal("")
	alt.alt = true
	ha, sa := histConn(t, alt)
	ask(t, ha, wire.HistoryRequest{Op: wire.HistoryOpen, Lines: 1})
	if a := answers(t, sa, 1, false)[0]; a.Flags != wire.HistoryAlt {
		t.Fatalf("alt: %+v", a)
	}
	bad := newHistoryTerminal("")
	bad.err = errors.New("tmux failed")
	hb, sb := histConn(t, bad)
	ask(t, hb, wire.HistoryRequest{Op: wire.HistoryOpen, Lines: 1})
	if a := answers(t, sb, 1, false)[0]; a.Flags != wire.HistoryUnavailable {
		t.Fatalf("error: %+v", a)
	}
}

// snapshots past the engine-wide budget are refused, and a stream
// that ends frees its snapshot.
func TestHistoryBudget(t *testing.T) {
	historyAlone(t)
	deadline := time.Now().Add(2 * time.Second)
	for historyHeld.Load() != 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond) // earlier tests' streams, ending
	}
	ts := newHistoryTerminal(numbered(1000))
	h, s := histConn(t, ts)
	ask(t, h, wire.HistoryRequest{Op: wire.HistoryOpen, Lines: 1})
	answers(t, s, 1, false)
	held := historyHeld.Load()
	if held < int64(len(ts.text)) {
		t.Fatalf("held %d for %d bytes", held, len(ts.text))
	}
	old := historyBudget
	historyBudget = held + held/2
	t.Cleanup(func() { historyBudget = old })
	ts2 := newHistoryTerminal(numbered(1000))
	h2, s2 := histConn(t, ts2)
	ask(t, h2, wire.HistoryRequest{Op: wire.HistoryOpen, Lines: 1})
	if a := answers(t, s2, 1, false)[0]; a.Flags != wire.HistoryUnavailable {
		t.Fatalf("over the budget: %+v", a)
	}
	_ = h.OnFIN(s, nil)
	deadline = time.Now().Add(2 * time.Second)
	for historyHeld.Load() != 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if n := historyHeld.Load(); n != 0 {
		t.Fatalf("%d bytes held after the stream ended", n)
	}
}

// tag 6 is answered only on a stream whose terminal has history
// (and whose SYN reply said so), and only for a request inside the rules.
func TestHistoryRefused(t *testing.T) {
	historyAlone(t)
	nh := &noHistory{newHistoryTerminal(numbered(5))}
	h, s := histConn(t, nh)
	ask(t, h, wire.HistoryRequest{Op: wire.HistoryOpen, Lines: 1})
	ts := newHistoryTerminal(numbered(5))
	h2, s2 := histConn(t, ts)
	open := wire.EncodeHistoryRequest(wire.HistoryRequest{Op: wire.HistoryOpen, Lines: 1})
	for _, p := range [][]byte{
		open[:11], append(append([]byte{}, open...), 0),
		wire.EncodeHistoryRequest(wire.HistoryRequest{Op: wire.HistoryOpen, Lines: 1001}),
		wire.EncodeHistoryRequest(wire.HistoryRequest{Op: wire.HistoryOpen, Snap: 3, Lines: 1}),
		wire.EncodeHistoryRequest(wire.HistoryRequest{Op: 9, Snap: 3, Lines: 1}),
	} {
		if err := h2.OnDAT(nil, p); err != nil {
			t.Fatal(err)
		}
	}
	answers(t, s, 0, true)
	answers(t, s2, 0, true)
	if nh.calls.Load() != 0 || ts.calls.Load() != 0 {
		t.Fatal("a refused request read the history")
	}
}

// Guests' history comes from its own pool. Guests
// whose reads hang hold the one guest slot; the owner's history still
// answers at once, and a second guest waits.
func TestGuestHistoryOwnPool(t *testing.T) {
	historyAlone(t)
	guestConn := func(ts TerminalStream) (*terminalHandler, *unitStream) {
		s := newUnitStream()
		hc := unitConn(&unitResources{term: ts})
		hc.asGuest = true
		h := &terminalHandler{hc: hc, ref: protocol.Ref{Kind: "terminal", ID: "trm_x"}}
		if err := h.OnSYN(s, []byte(`{"type":"terminal","resource":"trm_x","mode":"control","cols":80,"rows":24}`), false); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = h.OnFIN(s, nil)
			_ = ts.Close()
		})
		return h, s
	}
	hold := make(chan struct{})
	t.Cleanup(func() { close(hold) })
	var hung []*historyTerminal
	for range cap(historySlots) + 1 {
		g := newHistoryTerminal("guest\n")
		g.hold = hold
		hung = append(hung, g)
		h, _ := guestConn(g)
		ask(t, h, wire.HistoryRequest{Op: wire.HistoryOpen, Lines: 1})
	}
	deadline := time.Now().Add(5 * time.Second)
	for hung[0].calls.Load()+hung[1].calls.Load()+hung[2].calls.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	own := newHistoryTerminal("owner\n")
	h, s := histConn(t, own)
	ask(t, h, wire.HistoryRequest{Op: wire.HistoryOpen, Lines: 1})
	if a := answers(t, s, 1, false); a[0].Flags&wire.HistoryUnavailable != 0 {
		t.Fatalf("the owner's history behind hung guests: %+v", a[0])
	}
	// Past two guest turns, still one guest read: the others wait for the
	// guests' one slot.
	time.Sleep(2*guestHistoryEngineGap + 200*time.Millisecond)
	var reads int64
	for _, g := range hung {
		reads += g.calls.Load()
	}
	if reads != 1 {
		t.Fatalf("%d guest reads at once, over the guests' one slot", reads)
	}
	if guestHistoryHeld.Load() != 0 || historyHeld.Load() == 0 {
		t.Fatalf("held: guests %d, owner %d", guestHistoryHeld.Load(), historyHeld.Load())
	}
}
