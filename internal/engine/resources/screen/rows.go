// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"hash/maphash"
	"slices"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/lem-app/lem/internal/engine/resources/internal/vtparse"
)

// The row stream: frames of the finished screen for a reader to draw,
// instead of the program's output for it to read again (rowwire.go has the
// form). A frame is made when a reader asks for one, from the library's
// render state, which tells the rows that changed since the last frame; a
// reader at an older frame is sent the rows that differ from the ones it
// has, and told to move those it has that only moved.
//
// Nothing selects the row stream yet.

// The library's render state and what this package keeps of it.
const (
	rsDataDirty       = 3
	rsDataRowIterator = 4
	rsDataCursor      = 18
	rsOptDirty        = 1

	rsRowRaw      = 2
	rsRowID       = 7
	rsRowCells    = 3
	rsRowCellsRaw = 5
	rsRowOptDirty = 1

	rsCellStyle     = 2
	rsCellGraphemes = 9

	rowDataWrap         = 1
	rowDataContinuation = 2

	dataKittyKeys = 8
	pointViewport = 1

	// The packed cell's fields (GhosttyCell in the module's type manifest,
	// which checkLayout holds these to).
	cellTagBits   = 0
	cellCodeBits  = 2
	cellStyleBits = 26
	cellWideBits  = 42
	cellLinkBits  = 45

	tagCodepoint = 0
	tagGrapheme  = 1
	tagBgPalette = 2
	tagBgRGB     = 3

	wideWide = 1
	wideTail = 2
	wideHead = 3

	// The modes read for a frame, DEC private all.
	modeKeypad      = 66
	modeX10Mouse    = 9
	modeNormalMouse = 1000
	modeButtonMouse = 1002
	modeAnyMouse    = 1003
	modeUTF8Mouse   = 1005
	modeSGRMouse    = 1006
	modeURXVTMouse  = 1015
	modePixelMouse  = 1016
	modeAltScroll   = 1007
	modeReverse     = 5

	// Frames a reader can be behind and still be sent a change, not the
	// whole screen.
	framesKept = 64
	// The longest a program's hold on output (mode 2026) keeps frames back.
	holdMax = time.Second

	// Scratch in the module's memory: out-parameters, a cell's characters
	// and a link.
	rowTmp     = 256
	rowText    = 512
	rowLink    = 4096
	rowScratch = rowTmp + rowText + rowLink
)

// The offsets in the structs read here, from the pinned module's manifest.
const (
	curHasValue = 4
	curX        = 6
	curY        = 8
	curWideTail = 10
	curVisible  = 11
	curBlinking = 12
	curStyle    = 16
	curSize     = 20

	pointX    = 8
	pointY    = 12
	pointSize = 24
)

var (
	layouts sync.Map // *engine to error: what checkLayout found
	seed    = maphash.MakeSeed()
)

// checkLayout holds the module's own account of the structs and the packed
// cell to what this file reads: a module with another layout makes no frame.
func (m *machine) checkLayout() {
	if err, ok := layouts.Load(m.e); ok {
		if err != nil {
			panic(trap(err.(error).Error()))
		}
		return
	}
	err := m.layoutErr()
	layouts.Store(m.e, err)
	if err != nil {
		panic(trap(err.Error()))
	}
}

func (m *machine) layoutErr() error {
	p := m.call("ghostty_type_json")
	var b []byte
	for i := uint32(0); i < 4<<20; i++ {
		c := m.view(p+i, 1)[0]
		if c == 0 {
			break
		}
		b = append(b, c)
	}
	type field struct {
		Offset int                        `json:"offset"`
		Lsb    int                        `json:"lsb"`
		Width  int                        `json:"width"`
		Arms   map[string]json.RawMessage `json:"arms"`
	}
	var doc struct {
		Types map[string]struct {
			Size   int              `json:"size"`
			Fields map[string]field `json:"fields"`
			Bits   map[string]field `json:"bits"`
		} `json:"types"`
	}
	if err := json.Unmarshal(b, &doc); err != nil {
		return fmt.Errorf("screen: the module's type manifest: %v", err)
	}
	cell := doc.Types["GhosttyCell"].Bits
	// An arm of a union is a packed struct of bits, or the name of a type.
	arm := func(name, bit string) field {
		var a struct {
			Bits map[string]field `json:"bits"`
		}
		json.Unmarshal(cell["content"].Arms[name], &a)
		return a.Bits[bit]
	}
	buf := doc.Types["GhosttyBuffer"]
	cur := doc.Types["GhosttyRenderStateCursor"]
	pt := doc.Types["GhosttyPoint"]
	co := doc.Types["GhosttyPointCoordinate"]
	st := doc.Types["GhosttyStyle"]
	want := []struct {
		what      string
		got, want int
	}{
		{"cell tag", cell["content_tag"].Lsb, cellTagBits},
		{"cell content", cell["content"].Lsb, cellCodeBits},
		{"cell codepoint", arm("CODEPOINT", "codepoint").Width, 21},
		{"cell grapheme", arm("CODEPOINT_GRAPHEME", "codepoint").Width, 21},
		{"cell palette", arm("BG_COLOR_PALETTE", "index").Width, 8},
		{"cell green", arm("BG_COLOR_RGB", "g").Lsb, 8},
		{"cell blue", arm("BG_COLOR_RGB", "b").Lsb, 16},
		{"buffer capacity", buf.Fields["cap"].Offset, 4},
		{"buffer length", buf.Fields["len"].Offset, 8},
		{"cell style", cell["style_id"].Lsb, cellStyleBits},
		{"cell wide", cell["wide"].Lsb, cellWideBits},
		{"cell link", cell["hyperlink"].Lsb, cellLinkBits},
		{"cursor size", cur.Size, curSize},
		{"cursor has value", cur.Fields["viewport_has_value"].Offset, curHasValue},
		{"cursor x", cur.Fields["viewport_x"].Offset, curX},
		{"cursor y", cur.Fields["viewport_y"].Offset, curY},
		{"cursor wide tail", cur.Fields["wide_tail"].Offset, curWideTail},
		{"cursor visible", cur.Fields["visible"].Offset, curVisible},
		{"cursor blinking", cur.Fields["blinking"].Offset, curBlinking},
		{"cursor style", cur.Fields["visual_style"].Offset, curStyle},
		{"point size", pt.Size, pointSize},
		{"point value", pt.Fields["value"].Offset, pointX},
		{"point y", co.Fields["y"].Offset, pointY - pointX},
		{"style size", st.Size, 16},
		{"style bg", st.Fields["bg_color"].Offset, 4},
		{"style underline", st.Fields["underline_color"].Offset, 8},
		{"style flags", st.Fields["flags"].Offset, 12},
	}
	for _, w := range want {
		if w.got != w.want {
			return fmt.Errorf("screen: the module's %s is at %d, not %d", w.what, w.got, w.want)
		}
	}
	return nil
}

// call64 is call for a function that takes a 64-bit argument.
func (m *machine) call64(name string, args ...uint64) uint32 {
	if m.closed {
		panic(used)
	}
	f := m.fn[name]
	if f == nil {
		if f = m.mod.ExportedFunction(name); f == nil {
			panic(trap("the module exports no " + name))
		}
		m.fn[name] = f
	}
	stack := m.args[:max(len(args), 1)]
	copy(stack, args)
	if err := f.CallWithStack(m.ctx, stack); err != nil {
		panic(trap(fmt.Sprintf("%s: %v", name, err)))
	}
	return uint32(stack[0])
}

// A capture is what a reader that has a frame has of its rows: their
// hashes, and for the last few frames the rows themselves, which a change
// to one of them is made against.
type capture struct {
	seq        uint64
	cols, rows int
	hashes     []uint64
	lines      []*Line
}

// The frames whose rows are kept, for patches against them.
const linesKept = 8

// A rowRead is a row as the library had it: its packed cells and what of
// them is not in the cells, read under the screen's lock; line is made of
// it after, under the row stream's own.
type rowRead struct {
	id    [2]uint64
	sum   uint64
	raw   []uint64
	flags byte
	// Whether the cells hold a character joined to another or a link, which
	// the packed cells do not show a change of.
	rich   bool
	styles []styleAt
	joins  map[int][]byte
	links  map[int]string
	line   *Line
	hash   uint64
}

var emptyRead = func() *rowRead { return &rowRead{line: &Line{}} }

// rowState is a screen's row stream: the render state in the terminal's
// instance, and the frames made from it.
type rowState struct {
	// Under the screen's lock: what is read of the library.
	m               *machine
	rs, iter, cells uint32
	tmp             uint32
	off             uint64
	heldSince       time.Time
	read            bool

	// Under mu, which is taken after the screen's lock and never before it:
	// what the last read found, and the frames made of it.
	mu                 sync.Mutex
	readCols, readRows int
	at                 []*rowRead
	dirty              []bool
	pending            bool
	next               frameHead
	nextTitle          string
	nextStatus         string
	cols, rows         int
	lines              []*Line
	hashes             []uint64
	seq                uint64
	head               frameHead
	title, status      string
	titleAt, statusAt  uint64
	kept               []capture
	built              map[uint64][]byte
	canon              []byte
	tokA, tokB, tokC   []tok

	// A reader that wants a read while a Write holds the screen: the Write
	// reads for it between its pieces, and counts the reads.
	want  atomic.Bool
	reads atomic.Uint64
	wake  chan struct{}
}

type styleAt struct {
	id uint16
	s  Style
}

// Frame is the frame that brings a reader at frame since to the screen as
// it stands, and the frame's number; nil when the reader is there already.
// A reader at frame 0, or at one too old or of another size, is sent the
// whole screen. The frame is shared with other readers and is not to be
// changed.
//
// The screen's lock is held only to read the library; the frame is made
// after. A reader that comes while output is being written is read for by
// the writer, between two of its pieces, and does not wait for the rest.
//
// While the program holds its output (mode 2026) the last frame stands, for
// at most a second.
func (s *Screen) Frame(since uint64) (frame []byte, seq uint64, err error) {
	return s.frame(since, false)
}

func (s *Screen) frame(since uint64, now bool) (frame []byte, seq uint64, err error) {
	if err := s.readFor(now); err != nil {
		return nil, 0, err
	}
	r := s.frames.Load()
	if r == nil {
		return nil, 0, nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.settle()
	if r.seq == 0 {
		return nil, 0, nil
	}
	if since == r.seq {
		return nil, r.seq, nil
	}
	if f, ok := r.built[since]; ok {
		return f, r.seq, nil
	}
	f := r.build(since)
	r.built[since] = f
	return f, r.seq, nil
}

// readFor reads the library for a frame: under the screen's lock, or by
// the writer that has it.
func (s *Screen) readFor(now bool) (err error) {
	if r := s.frames.Load(); r != nil && !now && !s.mu.TryLock() {
		n := r.reads.Load()
		r.want.Store(true)
		t := time.NewTimer(time.Millisecond)
		defer t.Stop()
		for {
			if r.reads.Load() != n {
				return nil
			}
			if s.mu.TryLock() {
				break
			}
			t.Reset(200 * time.Microsecond)
			select {
			case <-r.wake:
			case <-t.C:
			}
		}
	} else if r == nil || now {
		s.mu.Lock()
	}
	defer s.mu.Unlock()
	if s.closed {
		return ErrClosed
	}
	if s.dead {
		return s.fault
	}
	defer func() {
		if s.rescue(recover()) {
			err = s.fault
		}
	}()
	s.guard(func() { s.readRows(now) })
	if s.dead {
		return s.fault
	}
	return nil
}

// serveFrames reads for a reader that waits, when one does; Write calls it
// between its pieces, with the screen's lock.
func (s *Screen) serveFrames() {
	if r := s.frames.Load(); r != nil && r.want.Load() {
		s.guard(func() { s.readRows(false) })
	}
}

// readRows reads what changed in the library since the last read: the rows
// the render state marks, the cursor and the modes. The screen's lock is
// held.
func (s *Screen) readRows(now bool) {
	r := s.frames.Load()
	if r == nil {
		r = &rowState{built: map[uint64][]byte{}, wake: make(chan struct{}, 1)}
		s.frames.Store(r)
	}
	defer func() {
		r.want.Store(false)
		r.reads.Add(1)
		select {
		case r.wake <- struct{}{}:
		default:
		}
	}()
	s.releaseHeld()
	if r.m == s.m && r.off == s.off && r.read {
		return
	}
	t := s.t
	m := s.m
	if r.m != m {
		// A new instance: the library failed, or the terminal was resized,
		// cut or moved. The render state is made again and reads every row.
		m.checkLayout()
		r.m = m
		r.rs = m.handle(func(slot uint32) { m.ok("ghostty_render_state_new", 0, slot) })
		r.iter = m.handle(func(slot uint32) { m.ok("ghostty_render_state_row_iterator_new", 0, slot) })
		r.cells = m.handle(func(slot uint32) { m.ok("ghostty_render_state_row_cells_new", 0, slot) })
		r.tmp = m.alloc(rowScratch)
	}
	if !now && t.mode(modeSynchronized) {
		if r.heldSince.IsZero() {
			r.heldSince = s.p.now()
		}
		if s.p.now().Sub(r.heldSince) < holdMax && r.read {
			return
		}
	} else {
		r.heldSince = time.Time{}
	}
	r.off = s.off
	r.read = true
	m.ok("ghostty_render_state_update", r.rs, t.h)
	// at is only ever written here, so it is read here without mu.
	prev := r.at
	at := slices.Clone(prev)
	if r.readCols != s.cols || r.readRows != s.rows {
		prev, at = nil, make([]*rowRead, s.rows)
		for y := range at {
			at[y] = emptyRead()
		}
	}
	var read []int
	if r.get32(rsDataDirty) != 0 {
		// Where each row of the last read was, by the library's identity of
		// it: a row that only moved is not read again.
		var byID map[[2]uint64]int
		m.put32(r.tmp, r.iter)
		m.ok("ghostty_render_state_get", r.rs, rsDataRowIterator, r.tmp)
		for {
			if m.call("ghostty_render_state_row_iterator_next_dirty", r.iter, r.tmp) == 0 {
				break
			}
			y := int(binary.LittleEndian.Uint16(m.view(r.tmp, 2)))
			if y >= s.rows {
				panic(trap(fmt.Sprintf("the render state has a row %d of %d", y, s.rows)))
			}
			if byID == nil && prev != nil {
				byID = make(map[[2]uint64]int, len(prev))
				for i, p := range prev {
					if p.id != [2]uint64{} {
						byID[p.id] = i
					}
				}
			}
			at[y] = r.readRow(t, y, s.cols, prev, byID)
			read = append(read, y)
			m.view(r.tmp, 1)[0] = 0
			m.ok("ghostty_render_state_row_set", r.iter, rsRowOptDirty, r.tmp)
		}
		m.put32(r.tmp, 0)
		m.ok("ghostty_render_state_set", r.rs, rsOptDirty, r.tmp)
	}
	head := r.state(s)
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.readCols != s.cols || r.readRows != s.rows {
		r.readCols, r.readRows = s.cols, s.rows
		r.dirty = make([]bool, s.rows)
		for y := range r.dirty {
			r.dirty[y] = true
		}
	}
	r.at = at
	for _, y := range read {
		r.dirty[y] = true
	}
	r.next, r.nextTitle, r.nextStatus = head, s.title, s.st.status
	r.pending = true
}

// releaseHeld gives the library the characters the stream keeps from it
// after a printed one, when nothing else is unfinished. The stream keeps
// them so that a snapshot is never cut between a character and one that
// joins it later, which xterm.js would not join; the library joins them
// itself, whenever they come. Without this a frame would show a key's echo
// only when the next output came. Where a frame was taken, a snapshot can
// now be cut after a character: a character joined to it by the very next
// write is then drawn apart by a browser that attached there.
func (s *Screen) releaseHeld() {
	st := &s.st
	if st.ground >= 0 && st.ground < len(st.lib) && st.st == vtparse.Ground && st.nmb == 0 && st.osc.phase == oscNone && !st.drop {
		st.ground = len(st.lib)
		s.flush()
	}
}

// settle makes a frame of what was read since the last, when anything of
// it changed. mu is held.
func (r *rowState) settle() {
	if !r.pending {
		return
	}
	r.pending = false
	resized := r.cols != r.readCols || r.rows != r.readRows
	if resized {
		r.cols, r.rows = r.readCols, r.readRows
		r.lines = make([]*Line, r.rows)
		r.hashes = make([]uint64, r.rows)
		empty := r.hash(&Line{})
		for y := range r.lines {
			r.lines[y], r.hashes[y] = &Line{}, empty
		}
	}
	changed := resized
	for y, d := range r.dirty {
		if !d {
			continue
		}
		r.dirty[y] = false
		rr := r.at[y]
		if rr.line == nil {
			rr.line = r.make(rr)
			rr.hash = r.hash(rr.line)
		} else if rr.hash == 0 {
			rr.hash = r.hash(rr.line)
		}
		if rr.hash != r.hashes[y] {
			r.hashes[y], r.lines[y], changed = rr.hash, rr.line, true
		}
	}
	if r.nextTitle != r.title {
		r.title, changed = r.nextTitle, true
		r.titleAt = r.seq + 1
	}
	if r.nextStatus != r.status {
		r.status, changed = r.nextStatus, true
		r.statusAt = r.seq + 1
	}
	if r.next != r.head {
		r.head, changed = r.next, true
	}
	if !changed && r.seq > 0 {
		return
	}
	r.seq++
	clear(r.built)
	if len(r.kept) == framesKept {
		copy(r.kept, r.kept[1:])
		r.kept = r.kept[:framesKept-1]
	}
	if n := len(r.kept); n >= linesKept {
		r.kept[n-linesKept].lines = nil
	}
	r.kept = append(r.kept, capture{seq: r.seq, cols: r.cols, rows: r.rows, hashes: slices.Clone(r.hashes), lines: slices.Clone(r.lines)})
}

func (r *rowState) get32(data uint32) uint32 {
	r.m.put32(r.tmp, 0)
	r.m.ok("ghostty_render_state_get", r.rs, data, r.tmp)
	return r.m.u32(r.tmp)
}

// state reads the cursor and the modes.
func (r *rowState) state(s *Screen) frameHead {
	m, t := r.m, s.t
	var h frameHead
	clear(m.view(r.tmp, curSize))
	m.put32(r.tmp, curSize)
	m.ok("ghostty_render_state_get", r.rs, rsDataCursor, r.tmp)
	c := m.view(r.tmp, curSize)
	if c[curHasValue] != 0 {
		h.cursor.X = min(int(binary.LittleEndian.Uint16(c[curX:])), s.cols-1)
		h.cursor.Y = min(int(binary.LittleEndian.Uint16(c[curY:])), s.rows-1)
		h.cursor.Flags |= CursorInView
		if c[curWideTail] != 0 {
			h.cursor.Flags |= CursorWideTail
		}
	}
	if c[curVisible] != 0 {
		h.cursor.Flags |= CursorVisible
	}
	if c[curBlinking] != 0 {
		h.cursor.Flags |= CursorBlinking
	}
	h.cursor.Shape = byte(min(binary.LittleEndian.Uint32(c[curStyle:]), wireShapeMax))
	for _, mo := range []struct {
		mode uint16
		bit  uint32
	}{
		{modeCursorKeys, ModeCursorKeys}, {modeKeypad, ModeKeypad}, {modeBracketedPaste, ModeBracketedPaste},
		{modeFocusReports, ModeFocusReports}, {modeAltScroll, ModeAltScroll}, {modeReverse, ModeReverse},
		{modeSynchronized, ModeHeld},
	} {
		if t.mode(mo.mode) {
			h.modes |= mo.bit
		}
	}
	if t.alternate() {
		h.modes |= ModeAltScreen
	}
	for i, mo := range []uint16{modeX10Mouse, modeNormalMouse, modeButtonMouse, modeAnyMouse} {
		if t.mode(mo) {
			h.mouse = h.mouse&^7 | byte(i+1)
		}
	}
	for i, mo := range []uint16{modeUTF8Mouse, modeURXVTMouse, modeSGRMouse, modePixelMouse} {
		if t.mode(mo) {
			h.mouse = h.mouse&7 | byte(i+1)<<3
		}
	}
	h.kitty = byte(t.get32(dataKittyKeys)) & wireKittyKnown
	return h
}

// hash is a line's identity: two lines with one hash are drawn the same.
func (r *rowState) hash(l *Line) uint64 {
	b := append(r.canon[:0], l.Flags)
	for _, run := range l.Runs {
		w := frameWriter{b: b}
		w.uv(uint64(run.Style.Attrs))
		w.color(run.Style.Fg)
		w.color(run.Style.Bg)
		w.color(run.Style.Underl)
		w.str(run.Link)
		w.uv(uint64(len(run.Text)))
		b = append(w.b, run.Text...)
	}
	r.canon = b
	return maphash.Bytes(seed, b)
}

// readRow reads row y, where the iterator stands: the packed cells, and
// what is not in them for the cells that need it. A row of the last read
// that only moved here is that read again.
func (r *rowState) readRow(t *term, y, cols int, prev []*rowRead, byID map[[2]uint64]int) *rowRead {
	m := r.m
	m.ok("ghostty_render_state_row_get", r.iter, rsRowID, r.tmp)
	var id [2]uint64
	id[0] = binary.LittleEndian.Uint64(m.view(r.tmp, 8))
	id[1] = binary.LittleEndian.Uint64(m.view(r.tmp+8, 8))
	m.ok("ghostty_render_state_row_get", r.iter, rsRowCellsRaw, r.tmp)
	p, n := m.u32(r.tmp), m.u32(r.tmp+4)
	if int(n) > cols {
		panic(trap(fmt.Sprintf("a row of %d cells on a screen of %d columns", n, cols)))
	}
	// The cells are copied out before the next call into the module, which
	// may move its memory.
	raw := make([]uint64, n)
	var h maphash.Hash
	h.SetSeed(seed)
	if n > 0 {
		b := m.view(p, n*8)
		h.Write(b)
		for i := range raw {
			raw[i] = binary.LittleEndian.Uint64(b[i*8:])
		}
	}
	m.ok("ghostty_render_state_row_get", r.iter, rsRowRaw, r.tmp+16)
	row := binary.LittleEndian.Uint64(m.view(r.tmp+16, 8))
	h.Write(m.view(r.tmp+16, 8))
	sum := h.Sum64()
	// The same row of the library, with the same cells: unless a cell has a
	// character joined or a link, which can change while its packed cell
	// does not, it is drawn the same.
	if i, ok := byID[id]; ok && prev[i].sum == sum && !prev[i].rich && id != [2]uint64{} {
		return prev[i]
	}
	rr := &rowRead{id: id, sum: sum, raw: raw}
	m.ok64("ghostty_row_get", row, rowDataWrap, uint64(r.tmp))
	if m.view(r.tmp, 1)[0] != 0 {
		rr.flags |= RowWrapped
	}
	m.ok64("ghostty_row_get", row, rowDataContinuation, uint64(r.tmp))
	if m.view(r.tmp, 1)[0] != 0 {
		rr.flags |= RowContinuation
	}
	cellsReady := false
	at := func(x int) {
		if !cellsReady {
			m.put32(r.tmp, r.cells)
			m.ok("ghostty_render_state_row_get", r.iter, rsRowCells, r.tmp)
			cellsReady = true
		}
		m.ok("ghostty_render_state_row_cells_select", r.cells, uint32(x))
	}
	for x, c := range rr.raw {
		if id := uint16(c >> cellStyleBits); id != 0 && !slices.ContainsFunc(rr.styles, func(s styleAt) bool { return s.id == id }) {
			rr.styles = append(rr.styles, styleAt{id, r.style(x, at)})
		}
		if c&3 == tagGrapheme {
			if rr.joins == nil {
				rr.joins = map[int][]byte{}
			}
			rr.joins[x] = r.joined(nil, x, at)
			rr.rich = true
		}
		if (c>>cellLinkBits)&1 != 0 {
			if rr.links == nil {
				rr.links = map[int]string{}
			}
			rr.links[x] = r.link(t, x, y)
			rr.rich = true
		}
	}
	return rr
}

// make makes a row read into a line, out of the screen's lock. The runs'
// texts share one buffer.
func (r *rowState) make(rr *rowRead) *Line {
	l := &Line{Flags: rr.flags}
	end := len(rr.raw)
	for end > 0 && blankCell(rr.raw[end-1]) {
		end--
	}
	buf := make([]byte, 0, end+8)
	type cut struct {
		style Style
		link  string
		at    int
	}
	var cuts []cut
	for x := 0; x < end; x++ {
		c := rr.raw[x]
		wide := (c >> cellWideBits) & 3
		if wide == wideTail {
			continue
		}
		var st Style
		tag := c & 3
		content := uint32(c>>cellCodeBits) & (1<<24 - 1)
		switch tag {
		case tagBgPalette:
			st.Bg = Color{Tag: 1, R: byte(content)}
		case tagBgRGB:
			st.Bg = Color{Tag: 2, R: byte(content), G: byte(content >> 8), B: byte(content >> 16)}
		}
		if id := uint16(c >> cellStyleBits); id != 0 {
			for _, s := range rr.styles {
				if s.id == id {
					st = s.s
					break
				}
			}
		}
		link := ""
		if (c>>cellLinkBits)&1 != 0 {
			link = rr.links[x]
		}
		if n := len(cuts); n == 0 || cuts[n-1].style != st || cuts[n-1].link != link {
			cuts = append(cuts, cut{st, link, len(buf)})
		}
		cp := rune(content & (1<<21 - 1))
		switch {
		case wide == wideHead:
			buf = append(buf, cellHead)
		case (tag != tagCodepoint && tag != tagGrapheme) || cp == 0:
			buf = append(buf, cellEmpty)
		default:
			if control(cp) || !utf8.ValidRune(cp) {
				cp = utf8.RuneError
			}
			if wide == wideWide {
				buf = append(buf, cellWide)
			}
			if cp < utf8.RuneSelf {
				buf = append(buf, byte(cp))
			} else {
				buf = utf8.AppendRune(buf, cp)
			}
			if tag == tagGrapheme {
				buf = append(buf, rr.joins[x]...)
			}
		}
	}
	if len(cuts) > 0 {
		l.Runs = make([]Run, len(cuts))
		for i, c := range cuts {
			e := len(buf)
			if i+1 < len(cuts) {
				e = cuts[i+1].at
			}
			l.Runs[i] = Run{Style: c.style, Link: c.link, Text: buf[c.at:e:e]}
		}
	}
	return l
}

// blankCell is a cell with nothing in it to draw: no character, style,
// colour or link, and one column wide.
func blankCell(c uint64) bool {
	tag := c & 3
	return (tag == tagCodepoint || tag == tagGrapheme) && uint32(c>>cellCodeBits)&(1<<21-1) == 0 &&
		uint16(c>>cellStyleBits) == 0 && (c>>cellWideBits)&3 == 0 && (c>>cellLinkBits)&1 == 0
}

// joined appends the characters of the cell at x beyond its first.
func (r *rowState) joined(dst []byte, x int, at func(int)) []byte {
	m := r.m
	at(x)
	buf := r.tmp + rowTmp
	// GhosttyBuffer: a pointer, its capacity and the length written.
	m.put32(r.tmp, buf)
	m.put32(r.tmp+4, rowText)
	m.put32(r.tmp+8, 0)
	if int32(m.call("ghostty_render_state_row_cells_get", r.cells, rsCellGraphemes, r.tmp)) != 0 {
		return dst
	}
	n := m.u32(r.tmp + 8)
	b := m.view(buf, min(n, rowText))
	_, size := utf8.DecodeRune(b)
	b = b[size:]
	for k := 0; len(b) > 0 && k < wireJoinMax; k++ {
		c, size := utf8.DecodeRune(b)
		b = b[size:]
		if control(c) || c == utf8.RuneError {
			c = utf8.RuneError
		}
		dst = utf8.AppendRune(append(dst, cellJoin), c)
	}
	return dst
}

// style is the style of the cell at x.
func (r *rowState) style(x int, at func(int)) Style {
	m := r.m
	at(x)
	m.ok("ghostty_render_state_row_cells_get", r.cells, rsCellStyle, r.tmp)
	b := m.view(r.tmp, 16)
	color := func(c []byte) Color {
		switch c[0] {
		case 1:
			return Color{Tag: 1, R: c[1]}
		case 2:
			return Color{Tag: 2, R: c[1], G: c[2], B: c[3]}
		}
		return Color{}
	}
	return Style{Attrs: binary.LittleEndian.Uint16(b[12:]) & wireStyleAttrsK, Fg: color(b[0:4]), Bg: color(b[4:8]), Underl: color(b[8:12])}
}

// link is the link of the cell at x, y of the screen; none when it is too
// long for a frame or has a control character in it.
func (r *rowState) link(t *term, x, y int) string {
	m := r.m
	pt, ref := r.tmp+32, r.tmp+64
	clear(m.view(pt, pointSize))
	m.put32(pt, pointViewport)
	binary.LittleEndian.PutUint16(m.view(pt+pointX, 2), uint16(x))
	m.put32(pt+pointY, uint32(y))
	if int32(m.call("ghostty_terminal_grid_ref", t.h, pt, ref)) != 0 {
		return ""
	}
	buf := r.tmp + rowTmp + rowText
	if int32(m.call("ghostty_grid_ref_hyperlink_uri", ref, buf, rowLink, r.tmp)) != 0 {
		return ""
	}
	n := m.u32(r.tmp)
	if n == 0 || n > wireLinkMax {
		return ""
	}
	b := m.view(buf, n)
	if !utf8.Valid(b) {
		return ""
	}
	for _, c := range string(b) {
		if control(c) {
			return ""
		}
	}
	return string(b)
}

func (m *machine) ok64(name string, args ...uint64) {
	if r := int32(m.call64(name, args...)); r != 0 {
		panic(trap(fmt.Sprintf("%s returned %d", name, r)))
	}
}

// build makes the frame from since to the last one.
func (r *rowState) build(since uint64) []byte {
	h := r.head
	h.seq, h.cols, h.rows = r.seq, r.cols, r.rows
	var base *capture
	for i := range r.kept {
		if c := &r.kept[i]; c.seq == since && c.cols == r.cols && c.rows == r.rows {
			base = c
		}
	}
	if base == nil {
		h.key = true
		if r.title != "" {
			h.title = &r.title
		}
		if r.status != "" {
			h.status = &r.status
		}
		var rows []sentRow
		for y, l := range r.lines {
			if l.Flags != 0 || len(l.Runs) > 0 {
				rows = append(rows, sentRow{y: y, line: l})
			}
		}
		return encodeFrame(nil, h, nil, rows)
	}
	h.base = since
	if r.titleAt > since {
		h.title = &r.title
	}
	if r.statusAt > since {
		h.status = &r.status
	}
	old := base.hashes
	// Where each line the reader has is, for the rows that moved.
	at := make(map[uint64]int, len(old))
	for y := len(old) - 1; y >= 0; y-- {
		at[old[y]] = y
	}
	var moves []move
	var rows []sentRow
	last := -2 // the row of the base frame the row before came from
	for y, hh := range r.hashes {
		if old[y] == hh {
			last = -2
			continue
		}
		src := -1
		if last >= 0 && last+1 < len(old) && old[last+1] == hh {
			src = last + 1
		} else if p, ok := at[hh]; ok {
			src = p
		}
		if src < 0 {
			rows = append(rows, r.change(base, y))
			last = -2
			continue
		}
		if n := len(moves); n > 0 && last == src-1 && moves[n-1].src+moves[n-1].n == src && moves[n-1].dst+moves[n-1].n == y {
			moves[n-1].n++
		} else {
			moves = append(moves, move{src: src, dst: y, n: 1})
		}
		last = src
	}
	return encodeFrame(nil, h, moves, rows)
}

// change is row y as the reader at base is to be sent it: its cells that
// differ from the row the reader has there, when that row is kept and they
// are fewer, or else the whole row.
func (r *rowState) change(base *capture, y int) sentRow {
	whole := sentRow{y: y, line: r.lines[y]}
	if base.lines == nil {
		return whole
	}
	x, p, ok := r.patchOf(base.lines[y], r.lines[y])
	if !ok || textBytes(&p)+2 >= textBytes(r.lines[y]) {
		return whole
	}
	return sentRow{y: y, line: &p, x: x, patch: true}
}

func textBytes(l *Line) int {
	n := 0
	for _, run := range l.Runs {
		n += len(run.Text) + 3
	}
	return n
}

// patchOf is the patch that makes old into new: its column and its cells,
// from the first cell that differs to the last, neither end inside a wide
// character of either; false when no cell differs.
func (r *rowState) patchOf(old, new *Line) (int, Line, bool) {
	r.tokA, r.tokB = toks(old, r.tokA[:0]), toks(new, r.tokB[:0])
	ot, nt := r.tokA, r.tokB
	same := func(a, b tok) bool {
		return a.col == b.col && a.w == b.w && a.style == b.style && a.link == b.link && string(a.b) == string(b.b)
	}
	i := 0
	for i < len(ot) && i < len(nt) && same(ot[i], nt[i]) {
		i++
	}
	end := func(ts []tok) int {
		if len(ts) == 0 {
			return 0
		}
		return ts[len(ts)-1].col + ts[len(ts)-1].w
	}
	x0 := max(end(ot[:i]), 0)
	oj, nj := len(ot), len(nt)
	for oj > i && nj > i && same(ot[oj-1], nt[nj-1]) {
		oj, nj = oj-1, nj-1
	}
	x1 := max(end(ot[:oj]), end(nt[:nj]))
	if x1 <= x0 {
		return 0, Line{}, false
	}
	for x0 > 0 && (!boundary(ot, x0) || !boundary(nt, x0)) {
		x0--
	}
	for !boundary(ot, x1) || !boundary(nt, x1) {
		x1++
	}
	pt := r.tokC[:0]
	defer func() { r.tokC = pt[:0] }()
	at := x0
	for _, t := range nt {
		if t.col >= x0 && t.col < x1 {
			pt = append(pt, t)
			at = t.col + t.w
		}
	}
	for ; at < x1; at++ {
		pt = append(pt, tok{col: at, w: 1, b: emptyCell})
	}
	return x0, Line{Flags: new.Flags, Runs: runsOf(pt)}, true
}
