// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"bytes"
	"encoding/binary"
	"fmt"
)

// The module is wasm32: a pointer and a size_t are 4 bytes, and every
// argument of the functions used here fits an i32.

// The values of the C header's enums (include/ghostty/vt of the pinned release).
const (
	optUserdata           = 1
	optWritePty           = 2
	optBell               = 3
	optColourFg           = 12
	optColourBg           = 13
	optColourCursor       = 14
	optColourPalette      = 15
	optKittyImageLimit    = 16
	optAPCMaxBytes        = 20
	optScrollbackMaxBytes = 28
	optScrollbackMaxLines = 29
	optModeDefault        = 34
	optMode               = 35

	dataCursorX        = 3
	dataCursorY        = 4
	dataActiveScreen   = 6
	dataTitle          = 12
	dataScrollbackRows = 15
	dataProcessError   = 33
	dataMode           = 37
	dataGround         = 38
	dataMemoryUsage    = 42

	fmtOptEmit      = 1
	fmtOptUnwrap    = 2
	fmtOptTrim      = 3
	fmtOptSelection = 4
	fmtOptExtras    = 5
	fmtVT           = 1

	extraPalette    = 1 << 0
	extraModes      = 1 << 1
	extraRegion     = 1 << 2
	extraCursor     = 1 << 6
	extraStyle      = 1 << 7
	extraHyperlink  = 1 << 8
	extraProtection = 1 << 9
	extraKittyKeys  = 1 << 10
	extraCharsets   = 1 << 11
	extrasAll       = 0xFFF

	// What the formatter writes after a screen's rows about the place the
	// next character goes and how it will look.
	extrasCursor = extraCursor | extraStyle | extraHyperlink | extraProtection | extraKittyKeys | extraCharsets
	// Everything else, without the palette: that would replace the frame's
	// theme with the library's default colours.
	extrasScreen = extrasAll &^ extraPalette &^ extrasCursor

	pointActive = 0

	// DEC private modes: bit 15, which marks an ANSI mode, is clear.
	modeCursorKeys      = 1
	modeOrigin          = 6
	modeWraparound      = 7
	modeReverseWrap     = 45
	modeFocusReports    = 1004
	modeBracketedPaste  = 2004
	modeSynchronized    = 2026
	modeAltLegacy       = 47
	modeAltScreen       = 1047
	modeAltSaveCursor   = 1049
	modeGraphemeCluster = 2027

	ioChunk = 64 << 10
	tmpSize = 256
)

// term is one terminal of the library, in one machine.
type term struct {
	m *machine
	h uint32
	// The library calls out for bells (ringing).
	rings bool
	buf   uint32 // ioChunk bytes for input
	tmp   uint32 // scratch for option values and out-parameters
	// One formatter for the whole screen, one for the active screen alone
	// and one for a single cell, kept for the terminal's life.
	whole, active, cell uint32
	// A page of it holds all the links a page may: it is not copied
	// (copyInTurn).
	fullLinks bool
}

func (m *machine) ok(name string, args ...uint32) {
	if r := int32(m.call(name, args...)); r != 0 {
		panic(trap(fmt.Sprintf("%s returned %d", name, r)))
	}
}

func (m *machine) u32(p uint32) uint32 { return binary.LittleEndian.Uint32(m.view(p, 4)) }
func (m *machine) put32(p, x uint32)   { binary.LittleEndian.PutUint32(m.view(p, 4), x) }

// handle runs a constructor that stores an opaque handle through its
// out-parameter; fn gets the slot to pass for it.
func (m *machine) handle(fn func(slot uint32)) uint32 {
	slot := m.call("ghostty_wasm_alloc_opaque")
	if slot == 0 {
		panic(trap("out of memory"))
	}
	defer m.call("ghostty_wasm_free_opaque", slot)
	fn(slot)
	return m.call("ghostty_wasm_take_opaque", slot)
}

func (m *machine) alloc(n uint32) uint32 {
	p := m.call("ghostty_wasm_alloc", n)
	if p == 0 {
		panic(trap("out of memory"))
	}
	return p
}

// adopt wraps a terminal the machine already holds.
func (m *machine) adopt(h uint32) *term {
	return &term{m: m, h: h, buf: m.alloc(ioChunk), tmp: m.alloc(tmpSize)}
}

func (m *machine) newTerm(cols, rows int) *term {
	return m.adopt(m.handle(func(slot uint32) { m.ok("ghostty_terminal_new", 0, slot, uint32(cols), uint32(rows)) }))
}

func (t *term) set32(opt, x uint32) {
	t.m.put32(t.tmp, x)
	t.m.ok("ghostty_terminal_set", t.h, opt, t.tmp)
}

// configure sets what a decoded copy does not carry over and a new terminal
// does not default to.
//
// Scrollback is bounded by bytes alone; the library's own default is 10,000
// bytes, about a page. Grapheme clustering is on, also after a reset,
// because the frame's xterm.js measures width by grapheme cluster too.
// Images are off: the frame draws none, and their pixels would be held here
// for nothing. No string the library buffers may be longer than strMax.
func (t *term) configure(scrollback uint32, replies bool) {
	t.set32(optScrollbackMaxLines, 0xFFFFFFFF)
	t.set32(optScrollbackMaxBytes, scrollback)
	t.putMode(modeGraphemeCluster, true)
	t.m.ok("ghostty_terminal_set", t.h, optModeDefault, t.tmp)
	clear(t.m.view(t.tmp, 8))
	// Refused by a build without images, which is as good.
	t.m.call("ghostty_terminal_set", t.h, optKittyImageLimit, t.tmp)
	t.set32(optAPCMaxBytes, strMax)
	if replies {
		// A callback is passed as the pointer itself, not through one.
		t.m.ok("ghostty_terminal_set", t.h, optWritePty, t.m.fnReply)
	}
}

// ringing has the library call out for each bell the program rings, from when frames are
// read: a call for every BEL costs five times the output's own work, for nobody when no one
// reads frames.
func (t *term) ringing() {
	if !t.rings {
		t.m.ok("ghostty_terminal_set", t.h, optBell, t.m.fnBell)
		t.rings = true
	}
}

func (t *term) setScrollback(bytes uint32) { t.set32(optScrollbackMaxBytes, bytes) }

// setColours makes the page's colours the library's defaults, which it answers a program's
// colour queries from (a colour the program set wins), or clears them.
func (t *term) setColours(c *PageColours) {
	m := t.m
	m.coloured = c != nil
	if c == nil {
		for _, o := range []uint32{optColourFg, optColourBg, optColourCursor, optColourPalette} {
			m.ok("ghostty_terminal_set", t.h, o, 0)
		}
		return
	}
	buf := m.alloc(256 * 3)
	defer m.call("ghostty_wasm_free", buf, 256*3)
	for i, o := range []uint32{optColourFg, optColourBg, optColourCursor} {
		copy(m.view(buf, 3), c[i][:])
		m.ok("ghostty_terminal_set", t.h, o, buf)
	}
	pal := c.Palette()
	copy(m.view(buf, 256*3), pal[:])
	m.ok("ghostty_terminal_set", t.h, optColourPalette, buf)
}

// putMode writes a GhosttyTerminalModeConfig, a uint16 mode and a bool, to
// the scratch space.
func (t *term) putMode(mode uint16, on bool) {
	b := t.m.view(t.tmp, 4)
	b[0], b[1], b[2], b[3] = byte(mode), byte(mode>>8), 0, 0
	if on {
		b[2] = 1
	}
}

func (t *term) mode(mode uint16) bool {
	t.putMode(mode, false)
	t.m.ok("ghostty_terminal_get", t.h, dataMode, t.tmp)
	return t.m.view(t.tmp, 4)[2] != 0
}

// setMode changes the mode's value and nothing else: no screen is switched
// or cleared and no cursor moves, as the mode's own sequence might.
func (t *term) setMode(mode uint16, on bool) {
	t.putMode(mode, on)
	t.m.ok("ghostty_terminal_set", t.h, optMode, t.tmp)
}

func (t *term) free() {
	for _, f := range []uint32{t.whole, t.active, t.cell} {
		if f != 0 {
			t.m.call("ghostty_formatter_free", f)
		}
	}
	t.m.call("ghostty_terminal_free", t.h)
}

func (t *term) write(b []byte) {
	for len(b) > 0 {
		n := min(len(b), ioChunk)
		copy(t.m.view(t.buf, uint32(n)), b[:n])
		t.m.call("ghostty_terminal_vt_write", t.h, t.buf, uint32(n))
		b = b[n:]
	}
}

func (t *term) resize(cols, rows int) {
	t.m.ok("ghostty_terminal_resize", t.h, uint32(cols), uint32(rows), 8, 16)
}

func (t *term) get32(data uint32) uint32 {
	t.m.put32(t.tmp, 0)
	t.m.ok("ghostty_terminal_get", t.h, data, t.tmp)
	return t.m.u32(t.tmp)
}

func (t *term) scrollbackRows() int { return int(t.get32(dataScrollbackRows)) }
func (t *term) alternate() bool     { return t.get32(dataActiveScreen) == 1 }
func (t *term) ground() bool        { return t.get32(dataGround)&0xff != 0 }
func (t *term) failed() bool        { return t.get32(dataProcessError)&0xff != 0 }

// cursor is the active screen's cursor, counted from 0.
func (t *term) cursor() (x, y int) {
	return int(t.get32(dataCursorX) & 0xffff), int(t.get32(dataCursorY) & 0xffff)
}

// title is what the program last set with OSC 0 or 2.
func (t *term) title() string {
	// GhosttyString: a pointer and a length.
	t.m.ok("ghostty_terminal_get", t.h, dataTitle, t.tmp)
	p, n := t.m.u32(t.tmp), t.m.u32(t.tmp+4)
	if n == 0 {
		return ""
	}
	return string(t.m.view(p, n))
}

func (t *term) formatter() uint32 {
	m := t.m
	f := m.handle(func(slot uint32) { m.ok("ghostty_formatter_terminal_new", 0, slot, t.h) })
	m.put32(t.tmp, fmtVT)
	m.ok("ghostty_formatter_set", f, fmtOptEmit, t.tmp)
	// A soft-wrapped line goes out as one line, so the reader wraps it again
	// and marks its rows as wrapped.
	m.view(t.tmp, 1)[0] = 1
	m.ok("ghostty_formatter_set", f, fmtOptUnwrap, t.tmp)
	m.view(t.tmp, 1)[0] = 0
	m.ok("ghostty_formatter_set", f, fmtOptTrim, t.tmp)
	return f
}

// run streams a formatter's output to dst and returns it grown: nothing of
// it is held in the module's memory, which the terminal's rows may fill.
func (t *term) run(f, extras uint32, dst []byte) []byte {
	m := t.m
	m.put32(t.tmp, extras)
	m.ok("ghostty_formatter_set", f, fmtOptExtras, t.tmp)
	m.sink = func(p []byte) bool { dst = append(dst, p...); return true }
	defer func() { m.sink = nil }()
	// GhosttyWriter: the function and its userdata.
	m.put32(t.tmp, m.fnWrite)
	m.put32(t.tmp+4, 0)
	m.ok("ghostty_formatter_format", f, t.tmp)
	return dst
}

// screen appends the active screen with its scrollback as VT text, with the
// given extras.
func (t *term) screen(extras uint32, dst []byte) []byte {
	if t.whole == 0 {
		t.whole = t.formatter()
	}
	return t.run(t.whole, extras, dst)
}

// activeScreen appends the active screen without its scrollback, cols by
// rows, as screen does the whole: what a reader that is to be drawn the
// screen at once is sent first, the scrollback after.
func (t *term) activeScreen(cols, rows int, extras uint32, dst []byte) []byte {
	m := t.m
	if t.active == 0 {
		t.active = t.formatter()
	}
	// Its top left and bottom right cells, as state names one (see there):
	// a GhosttyPoint's column is a uint16 at 8 and its row a uint32 at 12.
	const point, ref, sel = 32, 64, 96
	clear(m.view(t.tmp+sel, 20))
	for i, at := range [2][2]int{{0, 0}, {cols - 1, rows - 1}} {
		clear(m.view(t.tmp+point, 24))
		m.put32(t.tmp+point, pointActive)
		binary.LittleEndian.PutUint16(m.view(t.tmp+point+8, 2), uint16(at[0]))
		m.put32(t.tmp+point+12, uint32(at[1]))
		m.ok("ghostty_terminal_grid_ref", t.h, t.tmp+point, t.tmp+ref)
		copy(m.view(t.tmp+sel+uint32(8*i), 8), m.view(t.tmp+ref, 8))
	}
	m.ok("ghostty_formatter_set", t.active, fmtOptSelection, t.tmp+sel)
	return t.run(t.active, extras, dst)
}

// state appends the VT text of the given extras alone, no row with them.
//
// The formatter always writes rows, so it is given one cell to write, twice:
// with the extras that come before the cell's text and those that are
// asked for, and with the first alone, which is then a prefix of the other.
func (t *term) state(lead, extras uint32, dst []byte) []byte {
	m := t.m
	if t.cell == 0 {
		t.cell = t.formatter()
	}
	// A GhosttyPoint (a tag, padding, a column and a row) names the top
	// left cell of the active screen; the library answers with a
	// GhosttyGridRef, 8 bytes, and a GhosttySelection is two of those and
	// a flag. A selection is good until the terminal next changes.
	const point, ref, sel = 32, 64, 96
	clear(m.view(t.tmp+point, 24))
	m.put32(t.tmp+point, pointActive)
	m.ok("ghostty_terminal_grid_ref", t.h, t.tmp+point, t.tmp+ref)
	clear(m.view(t.tmp+sel, 20))
	copy(m.view(t.tmp+sel, 8), m.view(t.tmp+ref, 8))
	copy(m.view(t.tmp+sel+8, 8), m.view(t.tmp+ref, 8))
	m.ok("ghostty_formatter_set", t.cell, fmtOptSelection, t.tmp+sel)
	at := len(dst)
	dst = t.run(t.cell, lead, dst)
	head := len(dst) - at
	dst = t.run(t.cell, lead|extras, dst)
	both := dst[at+head:]
	if len(both) < head || !bytes.Equal(both[:head], dst[at:at+head]) {
		panic(trap("the formatter's output with extras does not begin with its output without them"))
	}
	return append(dst[:at], both[head:]...)
}

// settings is VT text that sets what the given extras cover as the active
// screen has it, followed by its first cell: what a reset is to be given
// again (Screen.clearFor), the cell to be cleared after it.
func (t *term) settings(extras uint32) []byte {
	m := t.m
	if t.cell == 0 {
		t.cell = t.formatter()
	}
	const point, ref, sel = 32, 64, 96
	clear(m.view(t.tmp+point, 24))
	m.put32(t.tmp+point, pointActive)
	m.ok("ghostty_terminal_grid_ref", t.h, t.tmp+point, t.tmp+ref)
	clear(m.view(t.tmp+sel, 20))
	copy(m.view(t.tmp+sel, 8), m.view(t.tmp+ref, 8))
	copy(m.view(t.tmp+sel+8, 8), m.view(t.tmp+ref, 8))
	m.ok("ghostty_formatter_set", t.cell, fmtOptSelection, t.tmp+sel)
	return t.run(t.cell, extras, nil)
}

// scrollbackBytes is the library's own account of the memory the primary
// screen's pages hold.
func (t *term) scrollbackBytes() uint64 {
	primary, _ := t.usage()
	return primary
}

// pageBytes is that account for both screens together.
func (t *term) pageBytes() uint64 {
	primary, alternate := t.usage()
	return primary + alternate
}

func (t *term) usage() (primary, alternate uint64) {
	// GhosttyTerminalMemoryUsage: size_t size, bool, padding to 8, then
	// twelve uint64, six a screen; resident bytes is the third of each six.
	const size = 8 + 12*8
	clear(t.m.view(t.tmp, size))
	t.m.put32(t.tmp, size)
	t.m.ok("ghostty_terminal_get", t.h, dataMemoryUsage, t.tmp)
	return binary.LittleEndian.Uint64(t.m.view(t.tmp+8+2*8, 8)), binary.LittleEndian.Uint64(t.m.view(t.tmp+8+8*8, 8))
}

// copyTo makes a copy of the terminal in another machine, through the
// library's binary form of one. It reports false when the library cannot
// give that form, which is when it stands inside a sequence.
//
// The binary form is held in the collector's memory until the other machine
// has read it, so only so many copies are made at once in a pool. The turn
// is waited for with the terminal's lock held, and a snapshot's turn with
// it when the copy is for one; whoever has the turn takes no lock of a
// terminal's and waits for no other turn, it only runs the two instances
// and gives the turn up, so no wait for a lock or for a snapshot's turn can
// stand behind it in a ring. A cut has the turn from before it takes its
// room until it is done, and copies with copyInTurn: a second turn taken
// under the first could wait for ever.
func (t *term) copyTo(to *machine, more func(c *term) bool) (*term, bool) {
	defer t.m.e.copyTurn()()
	return t.copyInTurn(to, more, true, false)
}

// copyInTurn is copyTo for a caller that has the turn. With more set, the
// copy is given both screens whole and then its scrollback a page at a time,
// newest first, for as long as more says: the oldest is what it goes
// without. With grow, the terminal's own instance may grow past its share
// while it is written out; without, a terminal that has filled its share
// may not be copied.
//
// With wary, a terminal with a page that holds all the links a page may is
// not copied (linksFull).
func (t *term) copyInTurn(to *machine, more func(c *term) bool, grow, wary bool) (*term, bool) {
	m := t.m
	m.e.p.plant("copying", t)
	defer m.e.p.plant("copied", t)
	var b []byte
	m.sink = func(p []byte) bool { b = append(b, p...); return true }
	defer func() { m.sink = nil }()
	// GhosttyWriter and GhosttyReader: the function and its userdata.
	m.put32(t.tmp, m.fnWrite)
	m.put32(t.tmp+4, 0)
	// The working memory this takes is past the terminal's share when the
	// terminal fills it (Screen.settle).
	m.mem.open = grow
	defer func() { m.mem.open = false }()
	if r := int32(m.call("ghostty_snapshot_encode", t.h, t.tmp)); r != 0 {
		return nil, false
	}
	// The library reads the last page back with room for more rows than
	// it had, and in a copy whose page held all the links a page may, rows
	// later moved into it by lines inserted or deleted find no room for
	// their links: the library fails where the original goes on (an
	// upstream defect). Output that moved such a terminal every half
	// megabyte would have it fail as often.
	if wary {
		if t.fullLinks = linksFull(b); t.fullLinks {
			return nil, false
		}
	}
	// And reading it in takes working memory of the same size in the copy.
	to.mem.open = true
	defer func() { to.mem.open = false }()
	to.src = func(p []byte) int {
		n := copy(p, b)
		b = b[n:]
		return n
	}
	defer func() { to.src = nil }()
	tmp := to.alloc(8)
	defer to.call("ghostty_wasm_free", tmp, 8)
	to.put32(tmp, to.fnRead)
	to.put32(tmp+4, 0)
	dec := to.handle(func(slot uint32) { to.ok("ghostty_snapshot_decoder_new", 0, slot, tmp) })
	defer to.call("ghostty_snapshot_decoder_free", dec)
	if more == nil {
		return to.adopt(to.handle(func(slot uint32) { to.ok("ghostty_snapshot_decoder_decode", dec, slot) })), true
	}
	c := to.adopt(to.handle(func(slot uint32) { to.ok("ghostty_snapshot_decoder_ready", dec, slot) }))
	for more(c) {
		switch r := int32(to.call("ghostty_snapshot_decoder_next", dec)); r {
		case 0:
		case resultNoValue:
			return c, true
		default:
			panic(trap(fmt.Sprintf("ghostty_snapshot_decoder_next returned %d", r)))
		}
	}
	// A decoder left before its end leaves the terminal as far as it came.
	return c, true
}

// linksFull reports whether a snapshot holds a page whose links take all
// the room a page has for them: a PAGE record (tag 3) whose header gives the
// largest capacity for links there is.
func linksFull(snap []byte) bool {
	const envelope, header, page, linkCapacity = 10, 10, 3, 10
	if len(snap) < envelope {
		return false
	}
	for b := snap[envelope:]; len(b) >= header; {
		tag, n := binary.LittleEndian.Uint16(b), binary.LittleEndian.Uint32(b[2:])
		if uint64(n) > uint64(len(b)-header) {
			return false
		}
		if p := b[header : header+n]; tag == page && len(p) >= linkCapacity+2 &&
			binary.LittleEndian.Uint16(p[linkCapacity:]) == 0xffff {
			return true
		}
		b = b[header+n:]
	}
	return false
}

// GHOSTTY_NO_VALUE: the decoder has come to the snapshot's end.
const resultNoValue = -4
