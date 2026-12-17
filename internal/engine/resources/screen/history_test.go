// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"fmt"
	"math/rand/v2"
	"os"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

// lineString is a line's characters, a space for an empty cell, one for each column.
func lineString(cells []Cell) string {
	var b strings.Builder
	for _, c := range cells {
		switch {
		case c.Wide == 2:
		case c.Text == "":
			b.WriteByte(' ')
		default:
			b.WriteString(c.Text)
		}
	}
	return b.String()
}

// page asks for a page and reads the answer back through the wire form, as a reader would.
func page(t *testing.T, s *Screen, a Ask) Answer {
	t.Helper()
	ans, err := s.Page(a)
	if err != nil {
		t.Fatal(err)
	}
	back, err := DecodeAnswer(EncodeAnswer(ans))
	if err != nil {
		t.Fatalf("an answer refused by its own reader: %v", err)
	}
	return back
}

// historyDiffers compares a page with the rows the library reports at those addresses.
func historyDiffers(s *Screen, a Answer) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(a.Lines) == 0 {
		return ""
	}
	oldest, _ := s.span()
	if oldest != a.Oldest {
		return fmt.Sprintf("the oldest row is %d, the answer says %d", oldest, a.Oldest)
	}
	want, flags := libraryLines(s, pointScreen, int(a.First-oldest), len(a.Lines))
	for i, l := range a.Lines {
		if l.Flags != flags[i] {
			return fmt.Sprintf("row %d: flags %d, the library's %d", a.First+uint64(i), l.Flags, flags[i])
		}
		got := l.Cells(a.Cols)
		for x := range got {
			if got[x].Wide == 2 {
				got[x] = Cell{Wide: 2}
			}
			if got[x] != want[i][x] {
				return fmt.Sprintf("row %d col %d: %+v, the library's %+v", a.First+uint64(i), x, got[x], want[i][x])
			}
		}
	}
	return ""
}

// TestHistoryMatchesTheLibrary feeds recordings with scrollback in pieces of random sizes,
// and at random places asks for pages at random addresses, some gone and some past the
// screen: each row answered is the library's own at that address. A row of the scrollback
// read once is the same row whenever it is read again, until it is gone, while output comes
// and the screen scrolls.
func TestHistoryMatchesTheLibrary(t *testing.T) {
	seed := uint64(time.Now().UnixNano())
	if s := os.Getenv("LEM_ROWS_SEED"); s != "" {
		seed, _ = strconv.ParseUint(s, 10, 64)
	}
	t.Logf("seed %d (LEM_ROWS_SEED)", seed)
	rng := rand.New(rand.NewPCG(seed, 7))
	checked := 0
	// One pool for every recording: compiling the library is most of a recording's time, many seconds
	// under the race detector, and each recording has a terminal of its own all the same.
	p := NewPool(Limits{})
	defer p.Close()
	for _, rec := range loadCorpus(t) {
		if !slices.Contains([]string{"shell", "scrollback", "vim", "resize", "wide", "styles"}, rec.Name) {
			continue
		}
		s, err := p.New(uint16(rec.Cols), uint16(rec.Rows))
		if err != nil {
			t.Fatal(err)
		}
		// Rows of the scrollback seen, by address, and the epoch they were seen in.
		seen := map[uint64]string{}
		seenLayout := uint32(0)
		fed, ri := 0, 0
		// Under the race detector, fewer random places; every one of them without it.
		places := []int{len(rec.data)}
		for range max(6, raceShare(30)) {
			places = append(places, rng.IntN(len(rec.data)+1))
		}
		slices.Sort(places)
		for _, at := range places {
			for fed < at {
				n := min(at-fed, 1+rng.IntN(8192))
				s.Write(rec.data[fed : fed+n])
				fed += n
				for ri < len(rec.Resizes) && rec.Resizes[ri].At <= fed {
					r := rec.Resizes[ri]
					if err := s.Resize(uint16(r.Cols), uint16(r.Rows)); err != nil {
						t.Fatal(err)
					}
					ri++
				}
			}
			probe := page(t, s, Ask{Kind: AskPage, From: 0, Count: 1})
			if probe.Layout != seenLayout {
				clear(seen)
				seenLayout = probe.Layout
			}
			for range 4 {
				span := int(probe.Newest-probe.Oldest) + 1
				from := int(probe.Oldest) - 20 + rng.IntN(span+40)
				a := page(t, s, Ask{Kind: AskPage, Layout: probe.Layout, From: uint64(max(from, 0)), Count: 1 + rng.IntN(historyPageMax)})
				if a.Status == HistoryUnavailable {
					continue
				}
				if d := historyDiffers(s, a); d != "" {
					t.Fatalf("%s after %d bytes: %s", rec.Name, fed, d)
				}
				// The screen's rows may change; the scrollback's do not.
				top := a.Newest + 1 - uint64(rec.Rows)
				for i, l := range a.Lines {
					addr := a.First + uint64(i)
					text := lineString(l.Cells(a.Cols))
					if addr >= top-uint64(min(int(top), 0)) && addr >= top {
						continue
					}
					if was, ok := seen[addr]; ok && was != text {
						t.Fatalf("%s: row %d was %q and is now %q", rec.Name, addr, was, text)
					}
					seen[addr] = text
					checked++
				}
			}
		}
		s.Close()
	}
	t.Logf("%d rows of the scrollback held to their address", checked)
}

// After a resize that lays the rows out again, the epoch moves on and the screen's bottom row
// keeps its address; an ask made in the old epoch is told so.
func TestHistoryAcrossAResize(t *testing.T) {
	p := NewPool(Limits{})
	defer p.Close()
	s, _ := p.New(40, 10)
	for i := range 200 {
		s.Write(fmt.Appendf(nil, "line %d %s\r\n", i, strings.Repeat("x", i%60)))
	}
	before := page(t, s, Ask{Kind: AskPage, From: 0, Count: 1})
	if err := s.Resize(30, 8); err != nil {
		t.Fatal(err)
	}
	after := page(t, s, Ask{Kind: AskPage, Layout: before.Layout, From: 0, Count: 1})
	if after.Layout == before.Layout || after.Status != HistoryReflowed {
		t.Fatalf("epoch %d then %d, status %d", before.Layout, after.Layout, after.Status)
	}
	if after.Newest != before.Newest {
		t.Errorf("the bottom row was %d and is %d", before.Newest, after.Newest)
	}
	a := page(t, s, Ask{Kind: AskPage, Layout: after.Layout, From: after.Newest - 20, Count: 21})
	if d := historyDiffers(s, a); d != "" {
		t.Fatal(d)
	}
	// Rows taller and narrower: the same rule.
	if err := s.Resize(30, 12); err != nil {
		t.Fatal(err)
	}
	again := page(t, s, Ask{Kind: AskPage, Layout: after.Layout, From: 0, Count: 1})
	if again.Newest != after.Newest {
		t.Errorf("the bottom row was %d and is %d after the screen grew", after.Newest, again.Newest)
	}
}

// findAll runs a find to its end.
func findAll(t *testing.T, s *Screen, needle string) ([]Hit, bool, uint32) {
	t.Helper()
	f := s.NewFind(needle)
	defer f.Close()
	var hits []Hit
	for {
		done, err := f.Step()
		if err != nil {
			t.Fatal(err)
		}
		hits = append(hits, f.Take()...)
		if done {
			return hits, false, f.Layout()
		}
	}
}

// Each hit of a find is the needle, ASCII letters in any case, at its address; and every
// place a row holds it is a hit.
func TestFindMatchesTheRows(t *testing.T) {
	p := NewPool(Limits{})
	defer p.Close()
	s, _ := p.New(60, 12)
	rng := rand.New(rand.NewPCG(3, 3))
	words := []string{"alpha", "Needle", "gamma", "nEEdle", "beta"}
	want := 0
	for i := range 400 {
		var b strings.Builder
		for range 1 + rng.IntN(6) {
			w := words[rng.IntN(len(words))]
			if strings.EqualFold(w, "needle") {
				want++
			}
			b.WriteString(w + " ")
		}
		s.Write(fmt.Appendf(nil, "%d %s\r\n", i, b.String()))
	}
	hits, cut, epoch := findAll(t, s, "needle")
	if cut {
		t.Fatalf("cut at %d hits", len(hits))
	}
	probe := page(t, s, Ask{Kind: AskPage, Layout: epoch, From: 0, Count: 1})
	// The rows still kept: the oldest may have been cut from the scrollback.
	kept := 0
	for _, h := range hits {
		if h.Addr < probe.Oldest {
			continue
		}
		kept++
		a := page(t, s, Ask{Kind: AskPage, Layout: epoch, From: h.Addr, Count: 1})
		cells := a.Lines[0].Cells(a.Cols)
		got := lineString(cells[h.X : h.EndX+1])
		if h.EndAddr != h.Addr || !strings.EqualFold(got, "needle") {
			t.Fatalf("a hit at %d:%d to %d:%d is %q", h.Addr, h.X, h.EndAddr, h.EndX, got)
		}
	}
	// Every occurrence in the rows kept.
	occ := 0
	all := page(t, s, Ask{Kind: AskPage, Layout: epoch, From: probe.Oldest, Count: 1})
	for addr := all.Oldest; addr <= all.Newest; addr += historyPageMax {
		a := page(t, s, Ask{Kind: AskPage, Layout: epoch, From: addr, Count: historyPageMax})
		for _, l := range a.Lines {
			occ += strings.Count(strings.ToLower(lineString(l.Cells(a.Cols))), "needle")
		}
	}
	if kept < min(occ, findHitsMax) {
		t.Errorf("%d occurrences in the rows kept, %d hits", occ, kept)
	}
	t.Logf("%d hits, %d of them in the rows kept, %d occurrences there, %d written", len(hits), kept, occ, want)
}

// Hits come newest first, every one of them, however many: a find stops when its reader
// has as many as it takes.
func TestFindAnswersNewestFirst(t *testing.T) {
	p := NewPool(Limits{})
	defer p.Close()
	s, _ := p.New(60, 12)
	for i := range 3000 {
		s.Write(fmt.Appendf(nil, "%d needle needle\r\n", i))
	}
	hits, _, _ := findAll(t, s, "needle")
	for i := 1; i < len(hits); i++ {
		a, b := hits[i-1], hits[i]
		if b.Addr > a.Addr || b.Addr == a.Addr && b.X >= a.X {
			t.Fatalf("hit %d at %d:%d after one at %d:%d: not newest first", i, b.Addr, b.X, a.Addr, a.X)
		}
	}
	probe := page(t, s, Ask{Kind: AskPage, From: 0, Count: 1})
	if want := 2 * int(probe.Newest-probe.Oldest-12); len(hits) < want {
		t.Errorf("%d hits, at least %d rows of two each", len(hits), want/2)
	}
}

// TestFindHoldsTheLockBriefly searches full scrollbacks of hostile content with hostile
// needles: no step holds the screen's lock long, whatever the rows and the needle, and hits come
// from the first steps.
func TestFindHoldsTheLockBriefly(t *testing.T) {
	if !*rowsBench {
		t.Skip("measures; -args -rows.bench runs it")
	}
	rng := rand.New(rand.NewPCG(5, 5))
	full := func(write func(s *Screen, i int)) *Screen {
		p := NewPool(Limits{})
		t.Cleanup(p.Close)
		s, _ := p.New(benchCols, benchRows)
		last, same := -1, 0
		for i := 0; same < 3; i++ {
			write(s, i)
			if i%200 == 0 {
				s.mu.Lock()
				n := s.t.scrollbackRows()
				s.mu.Unlock()
				if n <= last {
					same++
				}
				last = max(last, n)
			}
		}
		return s
	}
	wrapped := full(func(s *Screen, i int) { s.Write([]byte(strings.Repeat("a", 64<<10))) })
	styled := full(func(s *Screen, i int) {
		var b strings.Builder
		for j := range 64 {
			fmt.Fprintf(&b, "\x1b[3%dm%08d\x1b[m %s needle%d\r\n", j%8, i, strings.Repeat(string(rune('a'+rng.IntN(26))), 20+rng.IntN(120)), (i+j)%997)
		}
		s.Write([]byte(b.String()))
	})
	wide := full(func(s *Screen, i int) { s.Write([]byte(strings.Repeat("漢👍🏽e\u0301", 4096))) })
	for _, c := range []struct {
		name   string
		s      *Screen
		needle string
	}{
		{"one wrapped line of a", wrapped, strings.Repeat("a", 255) + "b"},
		{"one wrapped line of a", wrapped, "a"},
		{"styled lines", styled, "needle5"},
		{"styled lines", styled, strings.Repeat("zq", 128)},
		{"wide and joined", wide, "漢👍🏽"},
	} {
		f := c.s.NewFind(c.needle)
		t0 := time.Now()
		steps, hits, firstHit := 0, 0, -1
		for hits < 1000 {
			done, err := f.Step()
			if err != nil {
				t.Fatal(err)
			}
			steps++
			if n := len(f.Take()); n > 0 && firstHit < 0 {
				firstHit = steps
			}
			if done {
				break
			}
		}
		c.s.mu.Lock()
		rows := c.s.t.scrollbackRows()
		c.s.mu.Unlock()
		t.Logf("%s, %d rows, needle of %d bytes: %d steps in %v, the lock held at most %v; the first hit at step %d",
			c.name, rows, len(c.needle), steps, time.Since(t0), f.held, firstHit)
		if f.held > 3*time.Millisecond {
			t.Errorf("%s: a step held the lock %v", c.name, f.held)
		}
	}
}

// A terminal begun again empty keeps no address: what was at one is not there after, and an
// ask made before is told the rows were laid out again.
func TestHistoryAfterARestart(t *testing.T) {
	p := NewPool(Limits{})
	defer p.Close()
	s, _ := p.New(40, 10)
	for i := range 100 {
		s.Write(fmt.Appendf(nil, "before %d\r\n", i))
	}
	before := page(t, s, Ask{Kind: AskPage, From: 0, Count: 1})
	p.FailAt("snapshot", 1, true)
	s.Snapshot()
	if s.Faults() != 1 {
		t.Fatal("no restart")
	}
	s.Write([]byte("after\r\n"))
	after := page(t, s, Ask{Kind: AskPage, Layout: before.Layout, From: before.Oldest, Count: 256})
	if after.Layout == before.Layout || after.Status != HistoryReflowed {
		t.Fatalf("layout %d then %d, status %d", before.Layout, after.Layout, after.Status)
	}
	if after.Oldest <= before.Newest {
		t.Fatalf("rows %d to %d after a restart; before it %d to %d", after.Oldest, after.Newest, before.Oldest, before.Newest)
	}
	for _, l := range after.Lines {
		if strings.Contains(lineString(l.Cells(after.Cols)), "before") {
			t.Fatal("a row of before the restart was answered")
		}
	}
}

// A page read between two frames neither hides a change from the frames' reader nor has it
// read every row again.
func TestPagesBetweenFrames(t *testing.T) {
	p := NewPool(Limits{})
	defer p.Close()
	s, _ := p.New(60, 20)
	for i := range 500 {
		s.Write(fmt.Appendf(nil, "row %d\r\n", i))
	}
	var v View
	take := func() int {
		f, _, err := s.Frame(v.Epoch, v.Seq)
		if err != nil {
			t.Fatal(err)
		}
		if f != nil {
			if err := v.Apply(f); err != nil {
				t.Fatal(err)
			}
		}
		if d := differs(t, s, &v); d != "" {
			t.Fatal(d)
		}
		return len(f)
	}
	take()
	s.Write([]byte("y\x1b[m"))
	alone := take()
	// Output, then a page of the scrollback and of the screen's rows, then the frame.
	s.Write([]byte("\x1b[3;1Hchanged under a page\x1b[m"))
	page(t, s, Ask{Kind: AskPage, From: 100, Count: 50})
	page(t, s, Ask{Kind: AskPage, From: 470, Count: 50})
	take()
	// A page alone: the frame of one key that follows is no larger for it.
	page(t, s, Ask{Kind: AskPage, From: 480, Count: 30})
	s.Write([]byte("x\x1b[m"))
	after := take()
	t.Logf("a frame of one key: %d bytes, %d after a page", alone, after)
	if after > alone+8 {
		t.Errorf("a frame of one key after a page: %d bytes, %d without", after, alone)
	}
}

// Addresses across the ways a terminal leaves its instance or its contents: a move keeps
// every row at its address, though output pushed rows since they were last counted; a
// terminal begun again empty in the instance it has (clearFor) keeps none.
func TestHistoryAcrossAMoveAndAClear(t *testing.T) {
	p := NewPool(Limits{})
	defer p.Close()
	s, _ := p.New(40, 10)
	n := 0
	write := func(k int) {
		for range k {
			s.Write(fmt.Appendf(nil, "L%05d\r\n", n))
			n++
		}
	}
	// The line at each address, by its number.
	offsets := func(a Answer) map[int64]bool {
		got := map[int64]bool{}
		for i, l := range a.Lines {
			var k int
			if _, err := fmt.Sscanf(lineString(l.Cells(a.Cols)), "L%05d", &k); err == nil {
				got[int64(k)-int64(a.First)-int64(i)] = true
			}
		}
		return got
	}
	write(2000)
	before := page(t, s, Ask{Kind: AskPage, From: 1000, Count: 50})
	if o := offsets(before); len(o) != 1 {
		t.Fatalf("lines and addresses before: %v", o)
	}
	write(30) // fewer bytes than are counted at a time
	s.mu.Lock()
	m0 := s.m
	s.guard(func() { s.moveTurn(nil) })
	moved := s.m != m0
	s.mu.Unlock()
	if !moved {
		t.Fatal("no move")
	}
	write(30)
	after := page(t, s, Ask{Kind: AskPage, Layout: before.Layout, From: 1000, Count: 50})
	if after.Layout != before.Layout || after.Status != HistoryOK {
		t.Fatalf("a move laid the rows out again: layout %d then %d, status %d", before.Layout, after.Layout, after.Status)
	}
	if after.Newest != uint64(n) {
		t.Fatalf("the newest row's address is %d after %d lines", after.Newest, n)
	}
	if o, b := offsets(after), offsets(before); len(o) != 1 || fmt.Sprint(o) != fmt.Sprint(b) {
		t.Fatalf("after a move the rows at the same addresses are other rows: %v, before %v", o, b)
	}
	s.mu.Lock()
	s.clearFor("a test")
	s.mu.Unlock()
	write(5)
	cleared := page(t, s, Ask{Kind: AskPage, Layout: after.Layout, From: after.Oldest, Count: 256})
	if cleared.Layout == after.Layout || cleared.Status != HistoryReflowed || cleared.Oldest <= after.Newest {
		t.Fatalf("after a clear: layout %d then %d, status %d, rows %d to %d, before %d to %d",
			after.Layout, cleared.Layout, cleared.Status, cleared.Oldest, cleared.Newest, after.Oldest, after.Newest)
	}
	for _, l := range cleared.Lines {
		var k int
		if _, err := fmt.Sscanf(lineString(l.Cells(cleared.Cols)), "L%05d", &k); err == nil && k < 2060 {
			t.Fatalf("a row of before the clear was answered: L%05d", k)
		}
	}
}

// A page or a find holds the lock for so much work at a time, whatever each cell holds: the
// screen's rows in view, and rows read for pageHold. Cut as finely as can be, a page is still
// the page and a find still finds every hit.
func TestPagesAreReadInPiecesOfWork(t *testing.T) {
	p := NewPool(Limits{})
	defer p.Close()
	s, _ := p.New(167, 46)
	var b strings.Builder
	for i := range 6 * 167 * 46 {
		b.WriteRune('a' + rune(i%26))
		b.WriteString("́")
	}
	s.Write([]byte(b.String() + "\x1b[m"))
	a := page(t, s, Ask{Kind: AskPage, From: 0, Count: 1})
	ask := Ask{Kind: AskPage, Layout: a.Layout, From: a.Oldest, Count: historyPageMax}
	whole := page(t, s, ask)
	hits, _, _ := findAll(t, s, "źa")
	was := pageHold
	pageHold = time.Nanosecond
	defer func() { pageHold = was }()
	piece, err := s.pagePiece(Ask{Kind: AskPage, Layout: a.Layout, From: a.Oldest, Count: 46})
	if err != nil || len(piece.Lines) != 1 {
		t.Fatalf("a piece read %d rows past its time, %v", len(piece.Lines), err)
	}
	cut := page(t, s, ask)
	if len(cut.Lines) != len(whole.Lines) || EncodeAnswer(cut) == nil || string(EncodeAnswer(cut)) != string(EncodeAnswer(whole)) {
		t.Fatalf("a page read a row at a time: %d rows, the page %d", len(cut.Lines), len(whole.Lines))
	}
	if again, _, _ := findAll(t, s, "źa"); len(again) != len(hits) || len(hits) == 0 {
		t.Fatalf("a find read a row at a time: %d hits, %d before", len(again), len(hits))
	}
}
