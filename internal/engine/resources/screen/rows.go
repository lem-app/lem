// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"hash/maphash"
	"math/rand/v2"
	"slices"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/lem-app/lem/internal/engine/resources/internal/vtparse"
	"github.com/tetratelabs/wazero/api"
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

	dataPendingWrap = 5
	// Insert mode, an ANSI mode: bit 15 marks one.
	modeInsert   = 4 | 1<<15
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
	// The frames made for readers that are kept for others at the same frame: one for each
	// frame kept, with the digest and without, and the whole screen.
	builtMax = 2*framesKept + 2
	// The longest a program's hold on output (mode 2026) keeps frames back.
	holdMax = time.Second
	// A read refused memory is tried again after this, output or not.
	refusedAgain = 50 * time.Millisecond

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

var seed = maphash.MakeSeed()

// checkLayout holds the module's own account of the structs and the packed
// cell to what this file reads: a module with another layout makes no frame.
// What it finds is kept on the engine, once for all its instances, and goes
// with it: kept anywhere else, it would keep every closed pool's engine, and
// its compiled module, for as long as the process lives.
func (m *machine) checkLayout() {
	if err := m.e.layoutOf(m); err != nil {
		panic(trap(err.Error()))
	}
}

// layoutOf is what checkLayout found, looked for once. A trap while it looks
// leaves it to be looked for again.
func (e *engine) layoutOf(m *machine) error {
	e.layoutMu.Lock()
	defer e.layoutMu.Unlock()
	if !e.layoutChecked {
		e.layout = m.layoutErr()
		e.layoutChecked = true
	}
	return e.layout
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
		{"scroll value", doc.Types["GhosttyTerminalScrollViewport"].Fields["value"].Offset, scrollValue},
		{"scroll size", doc.Types["GhosttyTerminalScrollViewport"].Size, scrollSize},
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
	// The frame, and the last of the frames made after it that change nothing (mint).
	seq, to    uint64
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
	sum   uint64
	node  uint32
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
	// The screen's own number: no reader of another's frames builds on these.
	epoch uint64
	// The colours the program set, as last read and as last framed, and the frame they
	// changed at.
	nextColours, colours Colours
	coloursAt            uint64
	// The digest of the last frame, once one was asked for.
	digestSeq        uint64
	digest           uint32
	kept             []capture
	built            map[uint64][]byte
	builtBytes       atomic.Int64
	canon            []byte
	tokA, tokB, tokC []tok
	// The styles looked up in this read, by page and number (stylesHold).
	styleNow map[[2]uint32]Style
	raw      []uint64

	// The screen's count of other render states brought up to the terminal, at this one's
	// last update; and a read of every row asked for, for a whole frame or a digest.
	rendersAt uint64
	fresh     atomic.Bool
	// When a read that showed nothing new is to be made again, in Unix nanoseconds: the end
	// of a hold of the program's, or a while after the library was refused memory.
	again atomic.Int64

	// The functions called for every row, found once.
	fnMulti, fnGridRef, fnNextDirty, fnRowSet api.Function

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
//
// epoch is the screen's, as the reader's frames said it: a reader of another screen's frames
// is sent the whole of this one.
func (s *Screen) Frame(epoch, since uint64) (frame []byte, seq uint64, err error) {
	return s.frame(epoch, since, false, false, false)
}

// FrameWith is Frame, made anew when fresh as FrameNow is, and carrying the digest of the
// reader's rows when digest: a reader is promised one now and then (rowsDigestEvery in the
// holder), whoever else asks for frames.
func (s *Screen) FrameWith(epoch, since uint64, fresh, digest bool) (frame []byte, seq uint64, err error) {
	return s.frame(epoch, since, false, fresh, digest)
}

// FrameWhole is the whole screen for a reader that asked for it, under a number past have,
// the last it was sent: every frame sent has its own, so that its ack names it alone.
func (s *Screen) FrameWhole(epoch, have uint64, digest bool) (frame []byte, seq uint64, err error) {
	return s.frameFrom(epoch, 0, have, false, false, digest)
}

// Again is how long until a read that could show nothing new is to be made again with no
// output to wake its reader: the end of the program's hold, or a while after a read refused
// memory. Zero when there is none.
func (s *Screen) Again() time.Duration {
	r := s.frames.Load()
	if r == nil {
		return 0
	}
	at := r.again.Load()
	if at == 0 {
		return 0
	}
	return max(time.Unix(0, at).Sub(s.p.now()), time.Millisecond)
}

// FrameNow is Frame that always makes a frame: for a reader at the last frame already, one
// that changes nothing, under a new number. A subscription's first frame is one, so that a
// reader that resumes on an idle screen is told it is where it was.
func (s *Screen) FrameNow(epoch, since uint64) (frame []byte, seq uint64, err error) {
	return s.frame(epoch, since, false, true, false)
}

// Whole says whether the frame from since would be the whole screen: a reader of another
// epoch, at no frame, or at one too old or of another size. Nothing is read or made.
func (s *Screen) Whole(epoch, since uint64) bool {
	r := s.frames.Load()
	if r == nil {
		return true
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.base(epoch, since) == nil
}

func (s *Screen) frame(epoch, since uint64, now, fresh, digest bool) (frame []byte, seq uint64, err error) {
	return s.frameFrom(epoch, since, 0, now, fresh, digest)
}

// frameFrom is frame; a frame whose number would be have or less is made anew past it.
func (s *Screen) frameFrom(epoch, since, have uint64, now, fresh, digest bool) (frame []byte, seq uint64, err error) {
	if r := s.frames.Load(); r != nil && (digest || s.Whole(epoch, since)) {
		r.fresh.Store(true)
	}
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
	if r.base(epoch, since) == nil {
		// Another screen's, no frame, one let go of, or one never sent: the whole screen,
		// one frame for all of them.
		since = 0
	}
	if since == r.seq {
		if !fresh {
			return nil, r.seq, nil
		}
		r.mint()
	} else if have != 0 && epoch == r.epoch && r.seq <= have {
		r.mint()
	}
	digest = digest || digestEvery == 0
	memo := since << 1
	if digest {
		memo |= 1
	}
	if f, ok := r.built[memo]; ok {
		return f, r.seq, nil
	}
	f := r.build(since, digest)
	if len(r.built) < builtMax {
		r.built[memo] = f
		r.builtBytes.Add(int64(len(f)))
	}
	return f, r.seq, nil
}

// forget lets go of the frames made for readers. mu is held.
func (r *rowState) forget() {
	clear(r.built)
	r.builtBytes.Store(0)
}

// mint makes a frame that changes nothing. mu is held.
//
// It takes no place among the frames kept: the last one kept stands for it as well, so a
// subscriber that comes again and again pushes nobody's base out.
func (r *rowState) mint() {
	r.seq++
	r.forget()
	if n := len(r.kept); n > 0 {
		r.kept[n-1].to = r.seq
		return
	}
	r.keep()
}

// keep keeps the frame just made, for readers that will build on it.
func (r *rowState) keep() {
	if len(r.kept) == framesKept {
		copy(r.kept, r.kept[1:])
		r.kept = r.kept[:framesKept-1]
	}
	if n := len(r.kept); n >= linesKept {
		r.kept[n-linesKept].lines = nil
	}
	r.kept = append(r.kept, capture{seq: r.seq, to: r.seq, cols: r.cols, rows: r.rows, hashes: slices.Clone(r.hashes), lines: slices.Clone(r.lines)})
}

// base is the frame a reader at since of epoch has, or nil when it has none that is kept.
func (r *rowState) base(epoch, since uint64) *capture {
	if epoch != r.epoch || since == 0 {
		return nil
	}
	for i := range r.kept {
		if c := &r.kept[i]; c.seq <= since && since <= c.to && c.cols == r.cols && c.rows == r.rows {
			return c
		}
	}
	return nil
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
	s.histTrack()
}

// readRows reads what changed in the library since the last read: the rows
// the render state marks, the cursor and the modes. The screen's lock is
// held.
func (s *Screen) readRows(now bool) {
	r := s.frames.Load()
	if r == nil {
		r = &rowState{built: map[uint64][]byte{}, wake: make(chan struct{}, 1), epoch: newEpoch()}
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
	if !s.releaseHeld() && r.m == s.m && r.off == s.off && r.read && r.rendersAt == s.renders && !r.fresh.Load() && r.again.Load() == 0 {
		return
	}
	t := s.t
	m := s.m
	t.ringing()
	moved := r.m != m
	if moved {
		// A new instance: the library failed, or the terminal was resized,
		// cut or moved. The render state is made again and reads every row.
		m.checkLayout()
		r.m = m
		r.rs = 0
		r.iter = m.handle(func(slot uint32) { m.ok("ghostty_render_state_row_iterator_new", 0, slot) })
		r.cells = m.handle(func(slot uint32) { m.ok("ghostty_render_state_row_cells_new", 0, slot) })
		r.tmp = m.alloc(rowScratch)
		r.prepare()
	}
	if !now && t.mode(modeSynchronized) {
		if r.heldSince.IsZero() {
			r.heldSince = s.p.now()
		}
		if s.p.now().Sub(r.heldSince) < holdMax && r.read {
			r.again.Store(r.heldSince.Add(holdMax).UnixNano())
			return
		}
	} else {
		r.heldSince = time.Time{}
	}
	// The library tells what changed to one render state only: once another has been
	// brought up to the terminal (a page's), or a whole frame or a digest is to be made, this
	// one is made again and reads every row, so that no change is missed, and nothing
	// rests on what the library said changed.
	if fresh := r.fresh.Swap(false); (fresh || r.rendersAt != s.renders) && r.rs != 0 && !moved {
		m.call("ghostty_render_state_free", r.rs)
		r.rs = 0
	}
	// A render state made again reads every row, as one of a new instance does.
	if s.renderState(&r.rs) {
		moved = true
	}
	if !s.renderUpdate(&r.rs) {
		// Refused memory: no frame now, and the next read reads every row.
		r.read = false
		r.again.Store(s.p.now().Add(refusedAgain).UnixNano())
		return
	}
	r.again.Store(0)
	r.rendersAt = s.renders
	r.off = s.off
	r.read = true
	// at is only ever written here, so it is read here without mu.
	prev := r.at
	at := slices.Clone(prev)
	if moved {
		// Another instance's pages: a row of the same packed cells may be another row with
		// other styles. Nothing of the last read is taken again.
		prev = nil
	}
	if r.readCols != s.cols || r.readRows != s.rows {
		prev, at = nil, make([]*rowRead, s.rows)
		for y := range at {
			at[y] = emptyRead()
		}
	}
	var read []int
	clear(r.styleNow)
	if r.get32(rsDataDirty) != 0 {
		// Where each row of the last read was, by its cells: a row that only
		// moved is not read again.
		var bySum map[uint64]int
		m.put32(r.tmp, r.iter)
		m.ok("ghostty_render_state_get", r.rs, rsDataRowIterator, r.tmp)
		for {
			if r.fast(r.fnNextDirty, r.iter, r.tmp) == 0 {
				break
			}
			y := int(binary.LittleEndian.Uint16(m.view(r.tmp, 2)))
			if y >= s.rows {
				panic(trap(fmt.Sprintf("the render state has a row %d of %d", y, s.rows)))
			}
			// A map only once there are rows enough to pay for it.
			if bySum == nil && prev != nil && len(read) >= 4 {
				bySum = make(map[uint64]int, len(prev))
				for i, p := range prev {
					if _, ok := bySum[p.sum]; !ok {
						bySum[p.sum] = i
					}
				}
			}
			at[y] = r.readRow(t, y, s.cols, prev, bySum)
			read = append(read, y)
			m.view(r.tmp+multiFalse, 1)[0] = 0
			r.fast(r.fnRowSet, r.iter, rsRowOptDirty, r.tmp+multiFalse)
		}
		m.put32(r.tmp, 0)
		m.ok("ghostty_render_state_set", r.rs, rsOptDirty, r.tmp)
	}
	if !moved && len(read) > 0 && r.stale(t, at, read) {
		// Every row is read again, of a render state made anew.
		m.call("ghostty_render_state_free", r.rs)
		r.rs = 0
		r.read = false
		s.readRows(now)
		return
	}
	head := r.state(s)
	colours := r.coloursOf(t)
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
	r.nextColours = colours
	r.pending = true
}

// releaseHeld gives the library the characters the stream keeps from it
// after a printed one, when nothing else is unfinished, and reports whether
// it gave any: without this a frame would show a key's echo only when the
// next output came. The library joins a character that comes later itself.
//
// The stream keeps them so that a snapshot is not cut between a character
// and one that joins it later, which xterm.js would draw apart, and they
// stay after the snapshot's offset: a snapshot made now draws them, and
// then puts the cursor back where they began (reprintHeld), so that the
// bytes after the offset print them again on the same cells and what joins
// them follows. That is only sure to draw the same cells when printing them
// cannot wrap or scroll, insert or count from a margin; otherwise they stay
// held.
func (s *Screen) releaseHeld() bool {
	st := &s.st
	if st.ground != 0 || s.early >= len(st.lib) || st.st != vtparse.Ground || st.osc.phase != oscNone ||
		st.drop || st.gap != 0 || len(st.marks) != 0 {
		return false
	}
	// The bytes of a character not yet whole are not in lib: what comes before them is shown.
	end := len(st.lib)
	text := st.lib[s.early:end]
	x, y := s.t.cursor()
	if s.early > 0 && s.held != nil {
		x, y = s.heldX, s.heldY
	}
	if s.early > 0 && s.held == nil || x+2*utf8.RuneCount(st.lib[:end]) >= s.cols || s.t.get32(dataPendingWrap)&0xff != 0 ||
		s.t.mode(modeInsert) || s.t.mode(modeOrigin) {
		// Printed here they could wrap, scroll, insert or count from a margin, and a snapshot
		// could not put the cursor back to print them again: they go to the library all the
		// same, and the snapshot's offset moves past them (settleEarly). A frame shows them
		// at once; what is lost is only a character that joins them in the very next write,
		// to a reader that attaches by a snapshot made in between.
		st.ground = end
		s.flushRoomy()
		return true
	}
	// Output, given room as output is (flushRoomy).
	done := s.readRoom()
	s.t.write(text)
	if done() {
		panic(short("the library was refused memory for the output"))
	}
	s.early = end
	s.held, s.heldX, s.heldY = st.lib[:s.early:s.early], x, y
	return true
}

// settleEarly moves the snapshot's offset past characters given to the library early,
// before the terminal is laid out again: where they then stand is not where they were
// printed, and a snapshot could not put the cursor back to print them again. A snapshot
// made after it is cut after them, which loses only a character that joins them in the very
// next write.
func (s *Screen) settleEarly() {
	if s.early == 0 {
		return
	}
	st := &s.st
	st.ground = max(st.ground, s.early)
	s.flushRoomy()
}

// relocateHeld finds, after a resize, where characters given to the library early now
// stand: the cells just before the cursor, when they hold them. Otherwise the snapshot's
// offset moves past them (settleEarly).
func (s *Screen) relocateHeld() {
	if s.early == 0 {
		return
	}
	if s.held == nil || s.t == nil {
		s.settleEarly()
		return
	}
	want := string(s.st.lib[:s.early])
	m, t := s.m, s.t
	x, y := t.cursor()
	tmp := m.alloc(64 + 4*16)
	defer m.call("ghostty_wasm_free", tmp, 64+4*16)
	pt, ref, n, buf := tmp, tmp+32, tmp+40, tmp+64
	got := ""
	// A cursor waiting to wrap stands on the last character printed, not after it.
	k0 := 1
	if t.get32(dataPendingWrap)&0xff != 0 {
		k0 = 0
	}
	for k := k0; k <= x && k <= 64; k++ {
		clear(m.view(pt, pointSize))
		m.put32(pt, pointActive)
		binary.LittleEndian.PutUint16(m.view(pt+pointX, 2), uint16(x-k))
		m.put32(pt+pointY, uint32(y))
		if int32(m.call("ghostty_terminal_grid_ref", t.h, pt, ref)) != 0 ||
			int32(m.call("ghostty_grid_ref_graphemes", ref, buf, 16, n)) != 0 {
			break
		}
		cell := ""
		for i := uint32(0); i < min(m.u32(n), 16); i++ {
			cell += string(rune(m.u32(buf + 4*i)))
		}
		got = cell + got
		if got == want {
			s.heldX, s.heldY = x-k, y
			return
		}
		if len(got) > len(want) {
			break
		}
	}
	s.held = nil
	s.settleEarly()
}

// reprintHeld appends to a snapshot, when the library has characters the
// snapshot's offset is before, the cursor's move back to where they begin.
func (s *Screen) reprintHeld(out []byte) []byte {
	if s.early == 0 || s.held == nil {
		return out
	}
	return fmt.Appendf(out, "\x1b[%d;%dH", s.heldY+1, s.heldX+1)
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
	if !sameColours(r.nextColours, r.colours) {
		r.colours, changed = r.nextColours, true
		r.coloursAt = r.seq + 1
	}
	if !changed && r.seq > 0 {
		return
	}
	r.seq++
	r.forget()
	r.keep()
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
// what is not in them for the cells that need it. A row with the same
// packed cells as one of the last read, styles from the same page, and no
// character joined or link, which can change while the packed cell does
// not, is that read again: a row that only moved costs a hash.
func (r *rowState) readRow(t *term, y, cols int, prev []*rowRead, bySum map[uint64]int) *rowRead {
	m := r.m
	// The row's value and its cells in one call (the keys and the places
	// for the values are set where the render state is made).
	if res := int32(r.fast(r.fnMulti, r.iter, 2, r.tmp+multiKeys, r.tmp+multiVals, 0)); res != 0 {
		panic(trap(fmt.Sprintf("ghostty_render_state_row_get_multi returned %d", res)))
	}
	head := m.view(r.tmp, 24)
	p, n := binary.LittleEndian.Uint32(head), binary.LittleEndian.Uint32(head[4:])
	row := binary.LittleEndian.Uint64(head[16:])
	if int(n) > cols {
		panic(trap(fmt.Sprintf("a row of %d cells on a screen of %d columns", n, cols)))
	}
	// The cells are hashed and copied out before the next call into the
	// module, which may move its memory. The row's value is not: it says where
	// in its page the row's cells are, which a row moved by copying its cells
	// does not keep. Its flags are hashed instead.
	var h maphash.Hash
	h.SetSeed(seed)
	raw := r.raw[:0]
	styled := false
	if n > 0 {
		b := m.view(p, n*8)
		h.Write(b)
		for i := uint32(0); i < n; i++ {
			c := binary.LittleEndian.Uint64(b[i*8:])
			raw = append(raw, c)
			styled = styled || uint16(c>>cellStyleBits) != 0
		}
	}
	var flags byte
	m.ok64("ghostty_row_get", row, rowDataWrap, uint64(r.tmp))
	if m.view(r.tmp, 1)[0] != 0 {
		flags |= RowWrapped
	}
	m.ok64("ghostty_row_get", row, rowDataContinuation, uint64(r.tmp))
	if m.view(r.tmp, 1)[0] != 0 {
		flags |= RowContinuation
	}
	h.WriteByte(flags)
	sum := h.Sum64()
	// A style id means something only in its page: a styled row is the
	// same only in the same page.
	var node uint32
	if styled {
		pt, ref := r.tmp+32, r.tmp+64
		clear(m.view(pt, pointSize))
		m.put32(pt, pointViewport)
		m.put32(pt+pointY, uint32(y))
		if res := int32(r.fast(r.fnGridRef, t.h, pt, ref)); res != 0 {
			panic(trap(fmt.Sprintf("ghostty_terminal_grid_ref returned %d", res)))
		}
		node = m.u32(ref)
	}
	r.raw = raw
	cellsReady := false
	at := func(x int) {
		if !cellsReady {
			m.put32(r.tmp, r.cells)
			m.ok("ghostty_render_state_row_get", r.iter, rsRowCells, r.tmp)
			cellsReady = true
		}
		m.ok("ghostty_render_state_row_cells_select", r.cells, uint32(x))
	}
	i, ok := 0, bySum == nil
	if !ok {
		i, ok = bySum[sum]
	}
	if ok {
		// The first row of the last read with these cells, or failing that
		// any other, rarely.
		for ; i < len(prev); i++ {
			if q := prev[i]; q.sum == sum && !q.rich && q.node == node && r.stylesHold(q, raw, node, at) {
				return q
			}
		}
	}
	rr := &rowRead{sum: sum, node: node, raw: slices.Clone(raw), flags: flags}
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

// stylesHold says whether the styles a row of the last read had are what its style numbers
// mean now, in this row's page. A page's memory may be freed and made a page again, under the
// same name, with other styles behind the same numbers: so each number a reused row has is
// looked up once a read in each page, and compared.
func (r *rowState) stylesHold(q *rowRead, raw []uint64, node uint32, at func(int)) bool {
	for _, st := range q.styles {
		key := [2]uint32{node, uint32(st.id)}
		now, ok := r.styleNow[key]
		if !ok {
			x := slices.IndexFunc(raw, func(c uint64) bool { return uint16(c>>cellStyleBits) == st.id })
			if x < 0 {
				return false
			}
			now = r.style(x, at)
			if r.styleNow == nil {
				r.styleNow = map[[2]uint32]Style{}
			}
			r.styleNow[key] = now
		}
		if now != st.s {
			return false
		}
	}
	return true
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
func (r *rowState) build(since uint64, digest bool) []byte {
	h := r.head
	h.seq, h.cols, h.rows, h.epoch = r.seq, r.cols, r.rows, r.epoch
	base := r.base(r.epoch, since)
	if base == nil {
		h.key = true
		if !sameColours(r.colours, Colours{}) {
			h.colours = &r.colours
		}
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
	if r.coloursAt > since {
		h.colours = &r.colours
	}
	// What the reader's rows hash to once the frame is applied, when it is due.
	if digest {
		if r.digestSeq != r.seq {
			lines := make([]Line, len(r.lines))
			for i, l := range r.lines {
				lines[i] = *l
			}
			r.digest, r.digestSeq = digestOf(lines, r.cols), r.seq
		}
		d := r.digest
		h.digest = &d
	}
	if r.statusAt > since {
		h.status = &r.status
	}
	old := base.hashes
	// Where each line the reader has is, for the rows that moved: a map
	// when many rows changed, else a look along the rows.
	changed := 0
	for y, hh := range r.hashes {
		if old[y] != hh {
			changed++
		}
	}
	var at map[uint64]int
	if changed > 4 {
		at = make(map[uint64]int, len(old))
		for y := len(old) - 1; y >= 0; y-- {
			at[old[y]] = y
		}
	}
	find := func(hh uint64) (int, bool) {
		if at != nil {
			p, ok := at[hh]
			return p, ok
		}
		p := slices.Index(old, hh)
		return p, p >= 0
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
		} else if p, ok := find(hh); ok {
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

// Where in the scratch the keys of the row's multiple read are, the places
// its values go, and a false to clear a row's dirty mark with.
const (
	multiKeys  = 200
	multiVals  = 208
	multiFalse = 216
)

// prepare finds the functions called for every row, and sets the keys of
// the row's multiple read: its cells, into the scratch's first 8 bytes,
// and its value, into the 8 from 16.
func (r *rowState) prepare() {
	m := r.m
	find := func(name string) api.Function {
		f := m.mod.ExportedFunction(name)
		if f == nil {
			panic(trap("the module exports no " + name))
		}
		return f
	}
	r.fnMulti = find("ghostty_render_state_row_get_multi")
	r.fnGridRef = find("ghostty_terminal_grid_ref")
	r.fnNextDirty = find("ghostty_render_state_row_iterator_next_dirty")
	r.fnRowSet = find("ghostty_render_state_row_set")
	m.put32(r.tmp+multiKeys, rsRowCellsRaw)
	m.put32(r.tmp+multiKeys+4, rsRowRaw)
	m.put32(r.tmp+multiVals, r.tmp)
	m.put32(r.tmp+multiVals+4, r.tmp+16)
}

// fast is machine.call for a function found already.
func (r *rowState) fast(f api.Function, args ...uint32) uint32 {
	m := r.m
	if m.closed {
		panic(used)
	}
	stack := m.args[:max(len(args), 1)]
	for i, a := range args {
		stack[i] = uint64(a)
	}
	if err := f.CallWithStack(m.ctx, stack); err != nil {
		panic(trap(fmt.Sprintf("a call into the module: %v", err)))
	}
	return uint32(stack[0])
}

// digestEvery 0 has every change carry the digest of the reader's rows: for the tests. A
// reader is otherwise promised one by whoever asks frames for it (FrameWith).
var digestEvery = time.Second

// sameColours says whether two sets of the program's colours are one.
func sameColours(a, b Colours) bool {
	eq := func(x, y *RGB) bool { return (x == nil) == (y == nil) && (x == nil || *x == *y) }
	if !eq(a.Fg, b.Fg) || !eq(a.Bg, b.Bg) || !eq(a.Cursor, b.Cursor) || len(a.Palette) != len(b.Palette) {
		return false
	}
	for i, x := range a.Palette {
		if y, ok := b.Palette[i]; !ok || x != y {
			return false
		}
	}
	return true
}

// The terminal's colours, as ghostty_terminal_get has them.
const (
	dataColourFg             = 18
	dataColourBg             = 19
	dataColourCursor         = 20
	dataColourPalette        = 21
	dataColourPaletteDefault = 25
)

// coloursOf reads the colours the program set: the default foreground, background and
// cursor colour, which the terminal has none of until the program sets them, and the palette
// entries that are not the library's defaults.
func (r *rowState) coloursOf(t *term) Colours {
	m := r.m
	var c Colours
	// A colour the program set: one there is that is not the default, which may be the page's
	// (SetColours).
	for _, x := range []struct {
		data, def uint32
		dst       **RGB
	}{{dataColourFg, dataColourFg + 4, &c.Fg}, {dataColourBg, dataColourBg + 4, &c.Bg}, {dataColourCursor, dataColourCursor + 4, &c.Cursor}} {
		clear(m.view(r.tmp, 8))
		if int32(m.call("ghostty_terminal_get", t.h, x.data, r.tmp)) != 0 {
			continue
		}
		hasDef := int32(m.call("ghostty_terminal_get", t.h, x.def, r.tmp+4)) == 0
		if b := m.view(r.tmp, 7); !hasDef || b[0] != b[4] || b[1] != b[5] || b[2] != b[6] {
			*x.dst = &RGB{b[0], b[1], b[2]}
		}
	}
	cur, def := r.tmp+rowTmp+rowText, r.tmp+rowTmp+rowText+768
	m.ok("ghostty_terminal_get", t.h, dataColourPalette, cur)
	m.ok("ghostty_terminal_get", t.h, dataColourPaletteDefault, def)
	a, b := m.view(cur, 768), m.view(def, 768)
	for i := 0; i < 256; i++ {
		if a[3*i] != b[3*i] || a[3*i+1] != b[3*i+1] || a[3*i+2] != b[3*i+2] {
			if c.Palette == nil {
				c.Palette = map[byte]RGB{}
			}
			c.Palette[byte(i)] = RGB{a[3*i], a[3*i+1], a[3*i+2]}
		}
	}
	return c
}

// Epoch is the screen's number for its frames, 0 before any frame was asked for.
func (s *Screen) Epoch() uint64 {
	if r := s.frames.Load(); r != nil {
		return r.epoch
	}
	return 0
}

// newEpoch numbers a new screen's frames.
var newEpoch = func() uint64 { return rand.Uint64() | 1 }

// stale says whether a row next to one read changed without the render state being told:
// the library changes whether a row wraps into the next, or is wrapped into, and what stands
// in its last cell for a wide character that did not fit, without marking the row it did not
// write. Its flags and its last cell are read of the library itself.
func (r *rowState) stale(t *term, at []*rowRead, read []int) bool {
	m := r.m
	seen := make(map[int]bool, len(read)*2)
	for _, y := range read {
		seen[y] = true
	}
	pt, ref, out := r.tmp+32, r.tmp+64, r.tmp+96
	look := func(z, x int) {
		clear(m.view(pt, pointSize))
		m.put32(pt, pointViewport)
		binary.LittleEndian.PutUint16(m.view(pt+pointX, 2), uint16(x))
		m.put32(pt+pointY, uint32(z))
		if int32(r.fast(r.fnGridRef, t.h, pt, ref)) != 0 {
			panic(trap("ghostty_terminal_grid_ref failed on a row of the screen"))
		}
	}
	for _, y := range read {
		for _, z := range [2]int{y - 1, y + 1} {
			if z < 0 || z >= len(at) || seen[z] {
				continue
			}
			seen[z] = true
			a := at[z]
			if n := len(a.raw); n > 0 {
				look(z, n-1)
				m.ok("ghostty_grid_ref_cell", ref, out)
				if binary.LittleEndian.Uint64(m.view(out, 8)) != a.raw[n-1] {
					return true
				}
			} else {
				look(z, 0)
			}
			m.ok("ghostty_grid_ref_row", ref, out)
			row := binary.LittleEndian.Uint64(m.view(out, 8))
			var flags byte
			m.ok64("ghostty_row_get", row, rowDataWrap, uint64(out))
			if m.view(out, 1)[0] != 0 {
				flags |= RowWrapped
			}
			m.ok64("ghostty_row_get", row, rowDataContinuation, uint64(out))
			if m.view(out, 1)[0] != 0 {
				flags |= RowContinuation
			}
			if flags != a.flags {
				return true
			}
		}
	}
	return false
}
