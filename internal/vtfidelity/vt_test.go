// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package vtfidelity

import (
	"encoding/binary"
	"fmt"
	"strings"
)

// The module is wasm32: a pointer and a size_t are 4 bytes, and every
// argument of the functions used here fits an i32.

// machine is one instance of the module: its exports and its linear memory.
type machine interface {
	call(name string, args ...uint32) uint32
	// The returned slice is the memory itself and is valid until the next call.
	view(p, n uint32) []byte
	memBytes() uint32
	close()
}

// The values of the C header's enums (include/ghostty/vt of the pinned release).
const (
	optScrollbackMaxBytes = 28
	optScrollbackMaxLines = 29
	optModeDefault        = 34
	optMode               = 35

	dataActiveScreen   = 6
	dataTitle          = 12
	dataTotalRows      = 14
	dataScrollbackRows = 15
	dataMode           = 37
	dataMemoryUsage    = 42

	fmtOptEmit   = 1
	fmtOptUnwrap = 2
	fmtOptTrim   = 3
	fmtOptExtras = 5
	fmtVT        = 1

	extraPalette = 1 << 0
	extrasAll    = 0xFFF

	// DEC private modes: bit 15, which marks an ANSI mode, is clear.
	modeWraparound      = 7
	modeGraphemeCluster = 2027

	ioChunk = 64 << 10
)

type vt struct {
	m   machine
	buf uint32 // ioChunk bytes for input
	tmp uint32 // scratch for option values and out-parameters
}

const tmpSize = 256

func newVT(m machine) *vt {
	return &vt{m: m, buf: m.call("ghostty_wasm_alloc", ioChunk), tmp: m.call("ghostty_wasm_alloc", tmpSize)}
}

func (v *vt) ok(name string, args ...uint32) {
	if r := int32(v.m.call(name, args...)); r != 0 {
		panic(fmt.Sprintf("%s returned %d", name, r))
	}
}

func (v *vt) u32(p uint32) uint32 { return binary.LittleEndian.Uint32(v.m.view(p, 4)) }
func (v *vt) u64(p uint32) uint64 { return binary.LittleEndian.Uint64(v.m.view(p, 8)) }
func (v *vt) put32(p, x uint32)   { binary.LittleEndian.PutUint32(v.m.view(p, 4), x) }

// handle runs a constructor that stores an opaque handle through its
// out-parameter; fn gets the slot to pass for it.
func (v *vt) handle(fn func(slot uint32)) uint32 {
	slot := v.m.call("ghostty_wasm_alloc_opaque")
	fn(slot)
	h := v.m.call("ghostty_wasm_take_opaque", slot)
	v.m.call("ghostty_wasm_free_opaque", slot)
	return h
}

type terminal struct {
	v *vt
	h uint32
}

// newTerminal makes a terminal as a holder would: scrollback bounded by lines
// (the library's own default is 10,000 bytes, about a page), and grapheme
// clustering on, also after a reset, because the frame's xterm.js measures
// width by grapheme cluster too.
func (v *vt) newTerminal(cols, rows int, scrollbackLines uint32) *terminal {
	h := v.handle(func(slot uint32) { v.ok("ghostty_terminal_new", 0, slot, uint32(cols), uint32(rows)) })
	t := &terminal{v, h}
	v.put32(v.tmp, scrollbackLines)
	v.ok("ghostty_terminal_set", h, optScrollbackMaxLines, v.tmp)
	v.put32(v.tmp, 0xFFFFFFFF)
	v.ok("ghostty_terminal_set", h, optScrollbackMaxBytes, v.tmp)
	t.configure()
	return t
}

func (t *terminal) configure() {
	t.putMode(modeGraphemeCluster, true)
	t.v.ok("ghostty_terminal_set", t.h, optModeDefault, t.v.tmp)
}

// putMode writes a GhosttyTerminalModeConfig, a uint16 mode and a bool, to
// the scratch space.
func (t *terminal) putMode(mode uint16, on bool) {
	b := t.v.m.view(t.v.tmp, 4)
	b[0], b[1], b[2], b[3] = byte(mode), byte(mode>>8), 0, 0
	if on {
		b[2] = 1
	}
}

func (t *terminal) mode(mode uint16) bool {
	t.putMode(mode, false)
	t.v.ok("ghostty_terminal_get", t.h, dataMode, t.v.tmp)
	return t.v.m.view(t.v.tmp, 4)[2] != 0
}

// setMode changes the mode's value and nothing else: no screen is switched
// or cleared and no cursor moves, as the mode's own sequence might.
func (t *terminal) setMode(mode uint16, on bool) {
	t.putMode(mode, on)
	t.v.ok("ghostty_terminal_set", t.h, optMode, t.v.tmp)
}

func (t *terminal) free() { t.v.m.call("ghostty_terminal_free", t.h) }

func (t *terminal) write(b []byte) {
	for len(b) > 0 {
		n := min(len(b), ioChunk)
		copy(t.v.m.view(t.v.buf, uint32(n)), b[:n])
		t.v.m.call("ghostty_terminal_vt_write", t.h, t.v.buf, uint32(n))
		b = b[n:]
	}
}

func (t *terminal) resize(cols, rows int) {
	t.v.ok("ghostty_terminal_resize", t.h, uint32(cols), uint32(rows), 8, 16)
}

func (t *terminal) get32(data uint32) uint32 {
	t.v.put32(t.v.tmp, 0)
	t.v.ok("ghostty_terminal_get", t.h, data, t.v.tmp)
	return t.v.u32(t.v.tmp)
}

func (t *terminal) scrollbackRows() int { return int(t.get32(dataScrollbackRows)) }
func (t *terminal) totalRows() int      { return int(t.get32(dataTotalRows)) }
func (t *terminal) alternate() bool     { return t.get32(dataActiveScreen) == 1 }

// title is what the program last set with OSC 0 or 2.
func (t *terminal) title() string {
	v := t.v
	// GhosttyString: a pointer and a length.
	v.ok("ghostty_terminal_get", t.h, dataTitle, v.tmp)
	return string(v.m.view(v.u32(v.tmp), v.u32(v.tmp+4)))
}

// residentBytes is the library's own account of the memory its pages hold,
// both screens together.
func (t *terminal) residentBytes() uint64 {
	v := t.v
	// GhosttyTerminalMemoryUsage: size_t size, bool, padding to 8, then
	// twelve uint64, six a screen; resident bytes is the third of each six.
	const size = 8 + 12*8
	clear(v.m.view(v.tmp, size))
	v.put32(v.tmp, size)
	v.ok("ghostty_terminal_get", t.h, dataMemoryUsage, v.tmp)
	return v.u64(v.tmp+8+2*8) + v.u64(v.tmp+8+8*8)
}

// format writes the active screen, with its scrollback, as VT text.
func (t *terminal) format(extras uint32) []byte {
	v := t.v
	f := v.handle(func(slot uint32) { v.ok("ghostty_formatter_terminal_new", 0, slot, t.h) })
	defer v.m.call("ghostty_formatter_free", f)
	set32 := func(opt, x uint32) {
		v.put32(v.tmp, x)
		v.ok("ghostty_formatter_set", f, opt, v.tmp)
	}
	setBool := func(opt uint32, x byte) {
		v.m.view(v.tmp, 1)[0] = x
		v.ok("ghostty_formatter_set", f, opt, v.tmp)
	}
	set32(fmtOptEmit, fmtVT)
	// A soft-wrapped line goes out as one line, so the reader wraps it again
	// and marks its rows as wrapped.
	setBool(fmtOptUnwrap, 1)
	setBool(fmtOptTrim, 0)
	set32(fmtOptExtras, extras)
	out := v.tmp + 16
	v.ok("ghostty_formatter_format_alloc", f, 0, out, out+4)
	p, n := v.u32(out), v.u32(out+4)
	res := append([]byte(nil), v.m.view(p, n)...)
	v.m.call("ghostty_free", 0, p, n)
	return res
}

// clone copies the whole terminal through the library's binary snapshot.
func (t *terminal) clone() *terminal {
	v := t.v
	out := v.tmp + 16
	v.ok("ghostty_snapshot_encode_alloc", t.h, 0, out, out+4)
	p, n := v.u32(out), v.u32(out+4)
	dec := v.handle(func(slot uint32) { v.ok("ghostty_snapshot_decoder_new_buf", 0, slot, p, n) })
	h := v.handle(func(slot uint32) { v.ok("ghostty_snapshot_decoder_decode", dec, slot) })
	v.m.call("ghostty_snapshot_decoder_free", dec)
	v.m.call("ghostty_free", 0, p, n)
	return &terminal{v, h}
}

// What a snapshot carries beyond text and styles: everything but the palette,
// which would replace the frame's theme with the library's default colours.
const snapshotExtras = extrasAll &^ extraPalette

// snapshot is the VT text a browser attaching now would be sent.
//
// The formatter writes the active screen only. While a full-screen program
// holds the alternate screen, the primary screen and its scrollback come
// from a copy of the terminal that has left the alternate screen as the
// program will; the alternate screen's own text follows, and begins with
// the switch to it. Last, the title.
func (t *terminal) snapshot() []byte {
	var out []byte
	if t.alternate() {
		c := t.clone()
		c.write([]byte("\x1b[?1049l"))
		out = c.screen()
		c.free()
	}
	out = append(out, t.screen()...)
	// The formatter leaves the title out. Without the control characters,
	// which would end the sequence early and leave the rest as text.
	title := strings.Map(func(r rune) rune {
		if r < 0x20 || (r >= 0x7f && r <= 0x9f) {
			return -1
		}
		return r
	}, strings.ToValidUTF8(t.title(), ""))
	if title != "" {
		out = append(out, "\x1b]2;"+title+"\x1b\\"...)
	}
	return out
}

// screen is the active screen as VT text that a reader can take with any
// mode the program left set.
//
// The formatter sets the modes first and writes the rows after them, each
// soft-wrapped line as one line. With wraparound off the reader would cut
// such a line at the right edge, so the rows are written as if it were on
// and it is turned off after them.
func (t *terminal) screen() []byte {
	if t.mode(modeWraparound) {
		return t.format(snapshotExtras)
	}
	t.setMode(modeWraparound, true)
	out := t.format(snapshotExtras)
	t.setMode(modeWraparound, false)
	return append(out, "\x1b[?7l"...)
}
