// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"time"
)

// History and find for readers of frames (historywire.go has the form): rows of the primary
// screen and its scrollback by stable addresses, read a page at a time, and the library's own
// search over them, a bounded step at a time so that the screen's lock is never held long.

const (
	// Layouts the library's manifest is held to (checkLayout).
	scrollValue = 8
	scrollSize  = 24

	scrollTop    = 0
	scrollBottom = 1
	scrollRow    = 3

	pointScreen = 2

	// Addresses are brought up to date at least every this many bytes of output, so that
	// the rows pushed between two looks are never more than the scrollback holds.
	histEvery = 64 << 10
	// A find reports at most this many hits, the newest; past it, it says it was cut.
	findHitsMax = 1000
	// The cells a find reads in one hold of the screen's lock at most, the rows it reads in
	// its first, and how long it aims to hold the lock.
	findCells     = 16384
	findFirstRows = 4
	findHold      = time.Millisecond
)

// pageHold is the time a page's piece reads rows for, past the first, once the library has
// brought the rows into view: the rest of the page comes in the next piece.
var pageHold = time.Millisecond

// histState is a screen's addresses: the address of the screen's top row, and a reference
// the library keeps on that row as output pushes it into the scrollback.
type histState struct {
	m          *machine
	anchor     uint32
	p          uint64
	layout     uint32
	cols, rows int
	off        uint64
	restarts   uint64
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

// histMoved brings the addresses up to date before the terminal leaves its instance, while
// the old one can still say how many rows output pushed, and again in the new one at once, so
// that the rows output pushes there are counted from where the move left them.
func (s *Screen) histMoved() {
	if s.hist != nil && s.t != nil {
		s.histUpdate()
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
	if h.m == m && s.restarts != h.restarts {
		// Begun again empty in the instance it had (clearFor): the anchor goes with what
		// was there, and is made again below.
		m.call("ghostty_tracked_grid_ref_free", h.anchor)
		h.m = nil
	}
	if h.m != m {
		switch {
		case !h.started:
			h.p, h.started = sb, true
		case s.restarts != h.restarts:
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
		if h.reader == nil || h.reader.m != m {
			h.reader, h.tmp = nil, m.alloc(64)
		}
		h.m, h.restarts = m, s.restarts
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
		if ans.Status == HistoryBusy {
			// No room to read in: the page is asked for again later, whole.
			return ans, nil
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
		// What this piece covered: the rows gone before the oldest, and those read.
		got := ans.Gone + uint64(len(ans.Lines))
		if ans.Status == HistoryUnavailable || got == 0 || got >= uint64(a.Count) || a.From+got > ans.Newest {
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
		r.iter = m.handle(func(slot uint32) { m.ok("ghostty_render_state_row_iterator_new", 0, slot) })
		r.cells = m.handle(func(slot uint32) { m.ok("ghostty_render_state_row_cells_new", 0, slot) })
		r.tmp = m.alloc(rowScratch)
		r.prepare()
		h.reader = r
	}
	r := h.reader
	// A render state of the page's own, made for it: the library would show one kept from
	// the last page only what changed since in rows another reader has not read.
	if r.rs != 0 {
		m.call("ghostty_render_state_free", r.rs)
		r.rs = 0
	}
	sb := int(t.scrollbackRows())
	scroll := r.tmp + 224
	defer func() {
		clear(m.view(scroll, scrollSize))
		m.put32(scroll, scrollBottom)
		m.ok("ghostty_terminal_scroll_viewport", t.h, scroll)
	}()
	y0, y1 := int(first-ans.Oldest), int(last-ans.Oldest)
	t0 := time.Now()
	for y0 < y1 {
		clear(m.view(scroll, scrollSize))
		m.put32(scroll, scrollRow)
		m.put32(scroll+scrollValue, uint32(y0))
		m.ok("ghostty_terminal_scroll_viewport", t.h, scroll)
		s.renderState(&r.rs)
		// What changed is told to one render state only: the frames' reader reads every row
		// at its next read.
		s.renders++
		if !s.renderUpdate(&r.rs) {
			// Refused memory: asked again later, the page is read then.
			ans.Status, ans.Lines = HistoryBusy, nil
			return ans
		}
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
			if len(ans.Lines) > 0 && time.Since(t0) >= pageHold {
				// The lock is held for so much work at a time, whatever the rows hold: the
				// rest of the page is read in the next piece.
				return ans
			}
			rr := r.readRow(t, k, s.cols, nil, nil)
			ans.Lines = append(ans.Lines, *r.make(rr))
		}
		y0 = top + s.rows
	}
	return ans
}

// Find is a search of the screen's rows, newest first: Step reads the next rows a page's
// piece at a time (the screen's lock held for that read alone, whose cost a screen's size
// bounds) and searches their text here, in linear time, whatever the rows hold and whatever
// the needle. A match may run across rows that wrap into each other, and not across others.
// Matching is byte for byte but for ASCII letters, which match in either case.
type Find struct {
	s      *Screen
	needle []byte
	fail   []int
	// The rows not yet read are those below next, down to the oldest.
	next    uint64
	started bool
	layout  uint32
	// The start of the text of the rows read last, with where each byte is: the end of a
	// match that begins in the row above them.
	carry   []byte
	carryAt []cellAt
	found   []Hit
	done    bool
	// The longest a step held the screen's lock, for the tests, and the rows a step reads.
	held time.Duration
	rows int
}

// cellAt is where a byte of the text is: its row and its cell.
type cellAt struct {
	addr uint64
	x    int
}

// NewFind begins a search for needle.
func (s *Screen) NewFind(needle string) *Find {
	n := []byte(needle)
	for i, c := range n {
		n[i] = lower(c)
	}
	f := &Find{s: s, needle: n, fail: make([]int, len(n))}
	// Knuth, Morris and Pratt: the longest proper border of each prefix.
	for i, k := 1, 0; i < len(n); i++ {
		for k > 0 && n[i] != n[k] {
			k = f.fail[k-1]
		}
		if n[i] == n[k] {
			k++
		}
		f.fail[i] = k
	}
	return f
}

func lower(c byte) byte {
	if c >= 'A' && c <= 'Z' {
		return c + 'a' - 'A'
	}
	return c
}

// Close ends the search. It holds nothing of the screen's.
func (f *Find) Close() {}

// Layout is the layout the hits are in.
func (f *Find) Layout() uint32 { return f.layout }

// Take is the hits found since the last take, newest first.
func (f *Find) Take() []Hit {
	h := f.found
	f.found = nil
	return h
}

// Step reads the next rows and searches them, and says whether every row has been.
func (f *Find) Step() (done bool, err error) {
	if f.done {
		return true, nil
	}
	s := f.s
	if !f.started {
		p, err := s.pagePiece(Ask{Kind: AskPage, From: 0, Count: 1})
		if err != nil {
			return false, err
		}
		if p.Status == HistoryUnavailable {
			f.done = true
			return true, nil
		}
		if p.Status == HistoryBusy {
			return false, nil
		}
		f.started, f.next, f.layout = true, p.Newest+1, p.Layout
	}
	// As many rows as read in about findHold: a screen's rows of plain text, a few of
	// clusters and styles in every cell. It begins at a few and doubles while reads are short.
	s.mu.Lock()
	most := max(1, min(s.rows, findCells/max(s.cols, 1)))
	s.mu.Unlock()
	if f.rows == 0 {
		f.rows = min(findFirstRows, most)
	}
	from := f.next - min(uint64(f.rows), f.next)
	t0 := time.Now()
	p, err := s.pagePiece(Ask{Kind: AskPage, Layout: f.layout, From: from, Count: int(f.next - from)})
	took := time.Since(t0)
	f.held = max(f.held, took)
	switch {
	case took > findHold && f.rows > 1:
		f.rows /= 2
	case took < findHold/2:
		f.rows = min(f.rows*2, most)
	}
	if err != nil {
		return false, err
	}
	if p.Status == HistoryBusy {
		// No room to read in: the same rows at the next step.
		return false, nil
	}
	if p.Status == HistoryUnavailable || p.Layout != f.layout {
		// The alternate screen, or the rows laid out again: what was found stands.
		f.done = true
		return true, nil
	}
	if len(p.Lines) == 0 {
		f.done = true
		return true, nil
	}
	if want := int(f.next - from); len(p.Lines) < want && p.Gone == 0 {
		// The piece was cut for the work it took: fewer rows at a time, from the same place.
		f.rows = max(1, len(p.Lines))
		return false, nil
	}
	f.search(p)
	f.next = p.First
	if f.next <= p.Oldest || p.Gone > 0 {
		f.done = true
	}
	return f.done, nil
}

// search finds the needle in a piece's rows, and what wraps into the rows read before.
func (f *Find) search(p Answer) {
	var text []byte
	var at []cellAt
	for i, l := range p.Lines {
		addr := p.First + uint64(i)
		for x, c := range l.Cells(p.Cols) {
			switch {
			case c.Wide == 2:
				continue
			case c.Text == "":
				text, at = append(text, ' '), append(at, cellAt{addr, x})
			default:
				for j := 0; j < len(c.Text); j++ {
					text, at = append(text, lower(c.Text[j])), append(at, cellAt{addr, x})
				}
			}
		}
		if l.Flags&RowWrapped == 0 {
			// No match runs on past a row that does not wrap.
			text, at = append(text, '\n'), append(at, cellAt{addr, p.Cols - 1})
		}
	}
	own := len(text)
	last := p.Lines[len(p.Lines)-1]
	if last.Flags&RowWrapped != 0 {
		text, at = append(text, f.carry...), append(at, f.carryAt...)
	}
	var hits []Hit
	n := f.needle
	for i, k := 0, 0; i < len(text) && len(n) > 0; i++ {
		for k > 0 && text[i] != n[k] {
			k = f.fail[k-1]
		}
		if text[i] == n[k] {
			k++
		}
		if k == len(n) {
			start := i + 1 - len(n)
			if start >= own {
				// It begins in the rows read before: found then.
				break
			}
			a, b := at[start], at[i]
			hits = append(hits, Hit{Addr: a.addr, X: a.x, EndAddr: b.addr, EndX: b.x})
			k = 0
		}
	}
	for i := len(hits) - 1; i >= 0; i-- {
		f.found = append(f.found, hits[i])
	}
	keep := min(len(n)-1, own)
	if keep < 0 {
		keep = 0
	}
	f.carry, f.carryAt = append([]byte(nil), text[:keep]...), append([]cellAt(nil), at[:keep]...)
}
