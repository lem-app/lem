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
	for _, rec := range loadCorpus(t) {
		if !slices.Contains([]string{"shell", "scrollback", "vim", "resize", "wide", "styles"}, rec.Name) {
			continue
		}
		p := NewPool(Limits{})
		s, err := p.New(uint16(rec.Cols), uint16(rec.Rows))
		if err != nil {
			t.Fatal(err)
		}
		// Rows of the scrollback seen, by address, and the epoch they were seen in.
		seen := map[uint64]string{}
		seenLayout := uint32(0)
		fed, ri := 0, 0
		places := []int{len(rec.data)}
		for range 30 {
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
		p.Close()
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
	for {
		done, err := f.Step(time.Millisecond)
		if err != nil {
			t.Fatal(err)
		}
		if done {
			break
		}
	}
	hits, cut, epoch, err := f.Hits(findHitsMax)
	if err != nil {
		t.Fatal(err)
	}
	return hits, cut, epoch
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

// A find with more matches than it answers is cut, and answers the newest.
func TestFindWithTooManyMatchesIsCut(t *testing.T) {
	p := NewPool(Limits{})
	defer p.Close()
	s, _ := p.New(60, 12)
	for i := range 3000 {
		s.Write(fmt.Appendf(nil, "%d needle needle\r\n", i))
	}
	hits, cut, _ := findAll(t, s, "needle")
	if !cut || len(hits) != findHitsMax {
		t.Fatalf("%d hits, cut %v", len(hits), cut)
	}
	for i := 1; i < len(hits); i++ {
		if hits[i].Addr > hits[i-1].Addr {
			t.Fatalf("hit %d at %d after one at %d: not newest first", i, hits[i].Addr, hits[i-1].Addr)
		}
	}
	probe := page(t, s, Ask{Kind: AskPage, From: 0, Count: 1})
	if hits[0].Addr < probe.Newest-12 {
		t.Errorf("the newest hit is at %d, the screen ends at %d", hits[0].Addr, probe.Newest)
	}
}

// TestFindHoldsTheLockBriefly measures, on a terminal whose scrollback is full, how long a
// find's steps, its hits and a page hold the screen's lock, and what a key's frame waits for
// while a find runs beside it.
func TestFindHoldsTheLockBriefly(t *testing.T) {
	if !*rowsBench {
		t.Skip("measures; -args -rows.bench runs it")
	}
	p := NewPool(Limits{})
	defer p.Close()
	s, _ := p.New(benchCols, benchRows)
	rng := rand.New(rand.NewPCG(5, 5))
	// Until the scrollback stops growing: it is full.
	last, same := -1, 0
	for i := 0; same < 3; i++ {
		var b strings.Builder
		for range 64 {
			fmt.Fprintf(&b, "\x1b[3%dm%08d\x1b[m %s needle%d\r\n", i%8, i, strings.Repeat(string(rune('a'+rng.IntN(26))), 20+rng.IntN(120)), i%997)
			i++
		}
		s.Write([]byte(b.String()))
		if i%(64*200) < 64 {
			s.mu.Lock()
			n := s.t.scrollbackRows()
			s.mu.Unlock()
			if n <= last {
				same++
			}
			last = max(last, n)
		}
	}
	t.Logf("scrollback full at %d rows, %.1f MB held", last, float64(s.Memory())/1e6)
	q := func(d []time.Duration, x float64) time.Duration {
		slices.Sort(d)
		return d[min(int(x*float64(len(d))), len(d)-1)]
	}
	keys := func(find bool) []time.Duration {
		var lat []time.Duration
		stop := make(chan struct{})
		done := make(chan struct{})
		if find {
			go func() {
				defer close(done)
				for n := 0; ; n++ {
					f := s.NewFind(fmt.Sprintf("needle%d", n%997))
					for {
						select {
						case <-stop:
							f.Close()
							return
						default:
						}
						ok, _ := f.Step(time.Millisecond)
						if ok {
							f.Hits(findHitsMax)
							break
						}
					}
					f.Close()
				}
			}()
		} else {
			close(done)
		}
		_, seq, _ := s.Frame(s.Epoch(), 0)
		for i := range 300 {
			s.Write([]byte{byte('a' + i%26)})
			t0 := time.Now()
			_, seq, _ = s.FrameNow(s.Epoch(), seq)
			lat = append(lat, time.Since(t0))
			time.Sleep(2 * time.Millisecond)
		}
		close(stop)
		<-done
		return lat
	}
	alone := keys(false)
	beside := keys(true)
	var steps, hits, pages []time.Duration
	f := s.NewFind("needle5")
	for {
		t0 := time.Now()
		done, err := f.Step(time.Millisecond)
		steps = append(steps, time.Since(t0))
		if err != nil {
			t.Fatal(err)
		}
		if done {
			break
		}
	}
	for range 20 {
		t0 := time.Now()
		h, _, _, _ := f.Hits(findHitsMax)
		hits = append(hits, time.Since(t0))
		_ = h
	}
	f.Close()
	probe := page(t, s, Ask{Kind: AskPage, From: 0, Count: 1})
	t.Logf("the rows: %d to %d, status %d, fault %v", probe.Oldest, probe.Newest, probe.Status, s.Fault())
	for range 50 {
		from := probe.Oldest + uint64(rng.IntN(int(probe.Newest-probe.Oldest)))
		t0 := time.Now()
		if _, err := s.Page(Ask{Kind: AskPage, From: from, Count: historyPageMax}); err != nil {
			t.Fatal(err)
		}
		pages = append(pages, time.Since(t0))
	}
	t.Logf("a find of needle5 over %d rows: %d steps, each p50 %v p99 %v most %v", last, len(steps), q(steps, .5), q(steps, .99), q(steps, 1))
	t.Logf("its hits: p50 %v most %v; a page of 256 rows: p50 %v p99 %v", q(hits, .5), q(hits, 1), q(pages, .5), q(pages, .99))
	t.Logf("a key's frame: alone p50 %v p99 %v; beside finds p50 %v p99 %v", q(alone, .5), q(alone, .99), q(beside, .5), q(beside, .99))
}
