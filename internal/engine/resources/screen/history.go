// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"encoding/binary"
	"fmt"
	"time"
)

// History and find for readers of frames (historywire.go has the form): rows of the primary
// screen and its scrollback by stable addresses, read a page at a time, and the library's own
// search over them, a bounded step at a time so that the screen's lock is never held long.

const (
	// Layouts the library's manifest is held to (checkLayout).
	selSize     = 20
	selEnd      = 8
	scrollValue = 8
	scrollSize  = 24

	scrollTop    = 0
	scrollBottom = 1
	scrollRow    = 3

	pointScreen = 2

	searchStatus  = 1
	searchMatches = 6
	searchNeedle  = 1

	statusRunning = 0
	statusFeed    = 1
	statusDone    = 2

	// Addresses are brought up to date at least every this many bytes of output, so that
	// the rows pushed between two looks are never more than the scrollback holds.
	histEvery = 64 << 10
	// A find reports at most this many hits, the newest; past it, it says it was cut. They
	// are made into addresses in one hold of the screen's lock.
	findHitsMax = 1000
	// The most matches room is made for to take the newest of: a find with more is cut and
	// answers none. Some 320 KiB of the instance's memory, for a moment.
	findMatchesMax = 16384
	// Feeds in a row with nothing to run, past which a search is starved of memory.
	findStarved = 8
)

// histState is a screen's addresses: the address of the screen's top row, and a reference
// the library keeps on that row as output pushes it into the scrollback.
type histState struct {
	m          *machine
	anchor     uint32
	p          uint64
	layout     uint32
	cols, rows int
	off        uint64
	faults     uint64
	started    bool
	// A render state of its own, for reading pages.
	reader *rowState
	tmp    uint32
}

// histTrack is called by Write between its pieces: addresses are brought up to date now and
// then, so that no flood can push more rows than the scrollback holds between two looks.
func (s *Screen) histTrack() {
	if h := s.hist; h != nil && s.off-h.off >= histEvery {
		s.guard(s.histUpdate)
	}
}

// histUpdate brings the addresses up to date. The screen's lock is held.
func (s *Screen) histUpdate() {
	h := s.hist
	if h == nil {
		h = &histState{}
		s.hist = h
	}
	t, m := s.t, s.m
	h.off = s.off
	if t == nil || t.alternate() {
		// The primary screen does not move under the alternate one, and the anchor is the
		// primary screen's.
		return
	}
	sb := uint64(t.scrollbackRows())
	if h.m != m {
		switch {
		case !h.started:
			h.p, h.started = sb, true
		case s.faults.Load() != h.faults:
			// Begun again empty: nothing of the old addresses is there.
			h.layout++
			h.p += uint64(h.rows) + sb
		case s.cols != h.cols || s.rows != h.rows:
			// Laid out again: the bottom row keeps its address.
			if s.cols != h.cols {
				h.layout++
			}
			h.p = uint64(max(int64(h.p)+int64(h.rows)-int64(s.rows), 0))
		}
		m.checkLayout()
		h.m, h.reader, h.faults = m, nil, s.faults.Load()
		h.tmp = m.alloc(64)
		pt := h.point(0)
		h.anchor = m.handle(func(slot uint32) {
			if int32(m.call("ghostty_terminal_grid_ref_track", t.h, pt, slot)) != 0 {
				panic(trap("the screen's top row could not be tracked"))
			}
		})
	} else {
		pushed := sb
		if m.call("ghostty_tracked_grid_ref_has_value", h.anchor)&0xff != 0 &&
			int32(m.call("ghostty_tracked_grid_ref_point", h.anchor, pointScreen, h.tmp)) == 0 {
			if y := uint64(m.u32(h.tmp + 4)); y <= sb {
				pushed = sb - y
			}
		}
		h.p += pushed
		if int32(m.call("ghostty_tracked_grid_ref_set", h.anchor, t.h, h.point(0))) != 0 {
			panic(trap("the screen's top row could not be tracked"))
		}
	}
	h.cols, h.rows = s.cols, s.rows
}

// point is a GhosttyPoint in the scratch: the screen's row y, first column.
func (h *histState) point(y int) uint32 {
	m, pt := h.m, h.tmp+16
	if m == nil {
		return 0
	}
	clear(m.view(pt, pointSize))
	m.put32(pt, pointActive)
	m.put32(pt+pointY, uint32(y))
	return pt
}

// span is the addresses there are: the oldest row's and the newest's.
func (s *Screen) span() (oldest, newest uint64) {
	h := s.hist
	sb := uint64(s.t.scrollbackRows())
	if h.p < sb {
		return 0, h.p + uint64(s.rows) - 1
	}
	return h.p - sb, h.p + uint64(s.rows) - 1
}

// Page answers an ask for a page of rows. It is read a screen's height at a time, the
// screen's lock taken for each and given up between: rows keep their addresses whatever comes
// in between, so the pieces make one page.
func (s *Screen) Page(a Ask) (Answer, error) {
	var out Answer
	for first := true; ; first = false {
		piece := a
		s.mu.Lock()
		rows := s.rows
		s.mu.Unlock()
		piece.Count = min(a.Count, max(rows, 1))
		ans, err := s.pagePiece(piece)
		if err != nil {
			return Answer{}, err
		}
		if first {
			out = ans
		} else {
			if ans.Cols != out.Cols || ans.Layout != out.Layout {
				// Laid out again in between: what was read is answered.
				return out, nil
			}
			out.Lines = append(out.Lines, ans.Lines...)
			out.Oldest, out.Newest = ans.Oldest, ans.Newest
			if out.First < out.Oldest {
				// The rows read first left the scrollback in between.
				out.Lines, out.Gone, out.First = nil, uint64(a.Count), ans.First
				return out, nil
			}
		}
		got := uint64(piece.Count)
		if ans.Status == HistoryUnavailable || got >= uint64(a.Count) || a.From+got > ans.Newest {
			return out, nil
		}
		a.From += got
		a.Count -= int(got)
	}
}

func (s *Screen) pagePiece(a Ask) (ans Answer, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return Answer{}, ErrClosed
	}
	if s.dead {
		return Answer{}, s.fault
	}
	defer func() {
		if s.rescue(recover()) {
			ans, err = Answer{}, s.fault
		}
	}()
	ans = Answer{Kind: AskPage, ID: a.ID, Cols: s.cols}
	s.guard(func() { ans = s.page(a, ans) })
	if s.dead {
		return Answer{}, s.fault
	}
	return ans, nil
}

func (s *Screen) page(a Ask, ans Answer) Answer {
	// A page is read through a render state of its own: working memory, past the share.
	s.m.mem.open = true
	defer func() {
		if s.m != nil {
			s.m.mem.open = false
		}
	}()
	s.histUpdate()
	h, t, m := s.hist, s.t, s.m
	ans.Layout, ans.Screen = h.layout, s.Epoch()
	ans.Oldest, ans.Newest = s.span()
	if t.alternate() {
		ans.Status = HistoryUnavailable
		return ans
	}
	if a.Layout != h.layout {
		ans.Status = HistoryReflowed
	}
	from, to := a.From, a.From+uint64(a.Count)
	first := max(from, ans.Oldest)
	last := min(to, ans.Newest+1)
	ans.First, ans.Gone = first, min(first-from, uint64(a.Count))
	if first >= last {
		ans.First = min(max(from, ans.Oldest), ans.Newest)
		return ans
	}
	if h.reader == nil {
		r := &rowState{m: m, built: map[uint64][]byte{}}
		r.rs = m.handle(func(slot uint32) { m.ok("ghostty_render_state_new", 0, slot) })
		r.iter = m.handle(func(slot uint32) { m.ok("ghostty_render_state_row_iterator_new", 0, slot) })
		r.cells = m.handle(func(slot uint32) { m.ok("ghostty_render_state_row_cells_new", 0, slot) })
		r.tmp = m.alloc(rowScratch)
		r.prepare()
		h.reader = r
	}
	r := h.reader
	sb := int(t.scrollbackRows())
	scroll := r.tmp + 224
	defer func() {
		clear(m.view(scroll, scrollSize))
		m.put32(scroll, scrollBottom)
		m.ok("ghostty_terminal_scroll_viewport", t.h, scroll)
	}()
	y0, y1 := int(first-ans.Oldest), int(last-ans.Oldest)
	for y0 < y1 {
		clear(m.view(scroll, scrollSize))
		m.put32(scroll, scrollRow)
		m.put32(scroll+scrollValue, uint32(y0))
		m.ok("ghostty_terminal_scroll_viewport", t.h, scroll)
		m.ok("ghostty_render_state_update", r.rs, t.h)
		// The viewport goes no lower than the screen.
		top := min(y0, sb)
		m.put32(r.tmp, r.iter)
		m.ok("ghostty_render_state_get", r.rs, rsDataRowIterator, r.tmp)
		for k := 0; k < s.rows && top+k < y1; k++ {
			if m.call("ghostty_render_state_row_iterator_next", r.iter) == 0 {
				panic(trap("the render state has fewer rows than the screen"))
			}
			if top+k < y0 {
				continue
			}
			rr := r.readRow(t, k, s.cols, nil, nil)
			ans.Lines = append(ans.Lines, *r.make(rr))
		}
		y0 = top + s.rows
	}
	return ans
}

// Find is a search of the screen's rows: Step makes it go on, a bounded step at a time.
type Find struct {
	s      *Screen
	needle string
	m      *machine
	h      uint32
	buf    uint32
	done   bool
	layout uint32
	// Feeds since the search last ran, and whether it has the room past the share.
	starved int
	open    bool
}

// NewFind begins a search for needle. Close ends it.
func (s *Screen) NewFind(needle string) *Find {
	s.mu.Lock()
	s.finds++
	s.mu.Unlock()
	return &Find{s: s, needle: needle}
}

// Close ends the search and frees what the library holds for it.
func (f *Find) Close() {
	s := f.s
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if f.m != nil && f.m == s.m && f.h != 0 {
		s.guard(func() { f.m.call("ghostty_search_free", f.h) })
	}
	f.m, f.h, f.s = nil, 0, nil
	// The working memory a find took past the share is given back when the pool needs it
	// (shrink, which settles): not here, where finds one after another would each copy
	// the terminal under its lock.
	s.finds--
}

// Step searches for no longer than the screen's lock may be held for, and says whether the
// search has caught up with the terminal. Once it has, Hits are the matches.
func (f *Find) Step(hold time.Duration) (done bool, err error) {
	s := f.s
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return false, ErrClosed
	}
	if s.dead {
		return false, s.fault
	}
	defer func() {
		if s.rescue(recover()) {
			done, err = false, s.fault
		}
	}()
	s.guard(func() { done = f.step(hold) })
	if s.dead {
		return false, s.fault
	}
	return done, nil
}

func (f *Find) step(hold time.Duration) bool {
	s := f.s
	m, t := s.m, s.t
	if f.m != m {
		// A new instance: the search begins again in it.
		f.m, f.done = m, false
		f.h = m.handle(func(slot uint32) { m.ok("ghostty_search_new", 0, slot, t.h) })
		f.buf = m.alloc(16 + 12 + uint32(findHitsMax)*selSize + uint32(len(f.needle)))
		n := f.buf + 28 + uint32(findHitsMax)*selSize
		copy(m.view(n, uint32(len(f.needle))), f.needle)
		m.put32(f.buf, n)
		m.put32(f.buf+4, uint32(len(f.needle)))
		m.ok("ghostty_search_set", f.h, searchNeedle, f.buf)
	}
	// The search's working memory is past the terminal's share when the scrollback fills it,
	// and the library then feeds the search nothing, without a word: a search that is fed
	// again and again with nothing to run is given the room past the share.
	m.mem.open = f.open
	defer func() { m.mem.open = false }()
	end := time.Now().Add(hold)
	for {
		m.put32(f.buf, 0)
		m.ok("ghostty_search_get", f.h, searchStatus, f.buf)
		switch m.u32(f.buf) {
		case statusFeed:
			if f.starved++; f.starved > findStarved && !f.open {
				f.open, m.mem.open = true, true
			}
			m.ok("ghostty_search_feed", f.h)
		case statusRunning:
			f.starved = 0
			m.ok("ghostty_search_tick", f.h, 0)
		default:
			f.done = true
			return true
		}
		if time.Now().After(end) {
			return false
		}
	}
}

// Hits are the search's matches, newest first, no more than most and findHitsMax: as
// addresses, in the layout that holds. cut says there were more. They are made in one hold
// of the screen's lock, which most bounds.
func (f *Find) Hits(most int) (hits []Hit, cut bool, layout uint32, err error) {
	s := f.s
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.dead || f.m != s.m {
		return nil, false, 0, ErrClosed
	}
	defer func() {
		if s.rescue(recover()) {
			hits, err = nil, s.fault
		}
	}()
	s.guard(func() { hits, cut = f.hits(min(most, findHitsMax)) })
	return hits, cut, s.hist.layout, nil
}

func (f *Find) hits(most int) ([]Hit, bool) {
	s := f.s
	m, t := s.m, s.t
	s.histUpdate()
	if t.alternate() {
		return nil, false
	}
	oldest, _ := s.span()
	buf := f.buf + 16
	sels := buf + 12
	clear(m.view(sels, selSize))
	m.put32(buf, sels)
	m.put32(buf+4, uint32(most))
	m.put32(buf+8, 0)
	res := int32(m.call("ghostty_search_get", f.h, searchMatches, buf))
	n := int(m.u32(buf + 8))
	cut := false
	if res == outOfSpace {
		// More than the bound: the library writes none unless it has room for all, so
		// room for all is asked for, up to findMatchesMax, and the newest are taken.
		cut = true
		if n > findMatchesMax {
			return nil, true
		}
		size := 12 + uint32(n)*selSize
		big := m.call("ghostty_wasm_alloc", size)
		if big == 0 {
			return nil, true
		}
		defer m.call("ghostty_wasm_free", big, size)
		buf, sels = big, big+12
		m.put32(buf, sels)
		m.put32(buf+4, uint32(n))
		m.put32(buf+8, 0)
		res = int32(m.call("ghostty_search_get", f.h, searchMatches, buf))
		n = min(int(m.u32(buf+8)), most)
	}
	if res != 0 {
		panic(trap(fmt.Sprintf("ghostty_search_get matches returned %d", res)))
	}
	var out []Hit
	for i := 0; i < min(n, most); i++ {
		sel := sels + uint32(i)*selSize
		var at [2][2]int
		ok := true
		for e, off := range []uint32{0, selEnd} {
			if int32(m.call("ghostty_terminal_point_from_grid_ref", t.h, sel+off, pointScreen, f.buf)) != 0 {
				ok = false
				break
			}
			at[e] = [2]int{int(binary.LittleEndian.Uint16(m.view(f.buf, 2))), int(m.u32(f.buf + 4))}
		}
		if !ok {
			continue
		}
		h := Hit{Addr: oldest + uint64(at[0][1]), X: at[0][0], EndAddr: oldest + uint64(at[1][1]), EndX: at[1][0]}
		if h.EndAddr < h.Addr || (h.EndAddr == h.Addr && h.EndX < h.X) {
			h.Addr, h.X, h.EndAddr, h.EndX = h.EndAddr, h.EndX, h.Addr, h.X
		}
		if h.EndAddr-h.Addr > historyHitRows {
			continue
		}
		out = append(out, h)
	}
	return out, cut
}

const outOfSpace = -3
