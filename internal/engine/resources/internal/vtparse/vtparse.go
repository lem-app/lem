// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package vtparse follows a terminal's output the way the frame's parser
// (the vendored xterm.js) does: which state each byte leaves it in. What is
// put into a terminal's output, or cut out of it, is decided on the reader's
// own reading of it, so that the two cannot be made to disagree.
package vtparse

import "encoding/binary"

// State is a state of xterm.js's escape-sequence parser.
type State uint8

const (
	Ground State = iota
	Escape
	EscapeIntermediate
	CSIEntry
	CSIParam
	CSIIntermediate
	CSIIgnore
	SOSPMAPCString
	OSCString
	DCSEntry
	DCSParam
	DCSIgnore
	DCSIntermediate
	DCSPassthrough
	States
)

// Every code point past 0x9f is this one to the parser.
const NonASCII = 0xa0

// Must stay in step with the frame's parser (vendored xterm.js 6.0.0); the test reads the table
// out of that file. Built call for call as xterm.js builds VT500_TRANSITION_TABLE; later entries override earlier ones.
var next = func() (t [States][NonASCII + 1]State) {
	r := func(lo, hi int) []int {
		s := make([]int, 0, hi-lo)
		for c := lo; c < hi; c++ {
			s = append(s, c)
		}
		return s
	}
	add := func(codes []int, st, next State) {
		for _, c := range codes {
			t[st][c] = next
		}
	}
	one := func(c int, st, next State) { t[st][c] = next }
	printables := r(0x20, 0x7f)
	executables := append(append(r(0x00, 0x18), 0x19), r(0x1c, 0x20)...)

	add(printables, Ground, Ground)
	for st := range States {
		s := State(st)
		add([]int{0x18, 0x1a, 0x99, 0x9a}, s, Ground)
		add(r(0x80, 0x90), s, Ground)
		add(r(0x90, 0x98), s, Ground)
		one(0x9c, s, Ground)
		one(0x1b, s, Escape)
		one(0x9d, s, OSCString)
		add([]int{0x98, 0x9e, 0x9f}, s, SOSPMAPCString)
		one(0x9b, s, CSIEntry)
		one(0x90, s, DCSEntry)
	}
	add(executables, Ground, Ground)
	add(executables, Escape, Escape)
	one(0x7f, Escape, Escape)
	add(executables, OSCString, OSCString)
	add(executables, CSIEntry, CSIEntry)
	one(0x7f, CSIEntry, CSIEntry)
	add(executables, CSIParam, CSIParam)
	one(0x7f, CSIParam, CSIParam)
	add(executables, CSIIgnore, CSIIgnore)
	add(executables, CSIIntermediate, CSIIntermediate)
	one(0x7f, CSIIntermediate, CSIIntermediate)
	add(executables, EscapeIntermediate, EscapeIntermediate)
	one(0x7f, EscapeIntermediate, EscapeIntermediate)
	one(0x5d, Escape, OSCString)
	add(printables, OSCString, OSCString)
	one(0x7f, OSCString, OSCString)
	add([]int{0x9c, 0x1b, 0x18, 0x1a, 0x07}, OSCString, Ground)
	one(0x1b, OSCString, Escape) // OSC_END on ESC goes on to ESCAPE
	add(r(0x1c, 0x20), OSCString, OSCString)
	add([]int{0x58, 0x5e, 0x5f}, Escape, SOSPMAPCString)
	add(printables, SOSPMAPCString, SOSPMAPCString)
	add(executables, SOSPMAPCString, SOSPMAPCString)
	one(0x9c, SOSPMAPCString, Ground)
	one(0x7f, SOSPMAPCString, SOSPMAPCString)
	one(0x5b, Escape, CSIEntry)
	add(r(0x40, 0x7f), CSIEntry, Ground)
	add(r(0x30, 0x3c), CSIEntry, CSIParam)
	add([]int{0x3c, 0x3d, 0x3e, 0x3f}, CSIEntry, CSIParam)
	add(r(0x30, 0x3c), CSIParam, CSIParam)
	add(r(0x40, 0x7f), CSIParam, Ground)
	add([]int{0x3c, 0x3d, 0x3e, 0x3f}, CSIParam, CSIIgnore)
	add(r(0x20, 0x40), CSIIgnore, CSIIgnore)
	one(0x7f, CSIIgnore, CSIIgnore)
	add(r(0x40, 0x7f), CSIIgnore, Ground)
	add(r(0x20, 0x30), CSIEntry, CSIIntermediate)
	add(r(0x20, 0x30), CSIIntermediate, CSIIntermediate)
	add(r(0x30, 0x40), CSIIntermediate, CSIIgnore)
	add(r(0x40, 0x7f), CSIIntermediate, Ground)
	add(r(0x20, 0x30), CSIParam, CSIIntermediate)
	add(r(0x20, 0x30), Escape, EscapeIntermediate)
	add(r(0x20, 0x30), EscapeIntermediate, EscapeIntermediate)
	add(r(0x30, 0x7f), EscapeIntermediate, Ground)
	add(r(0x30, 0x50), Escape, Ground)
	add(r(0x51, 0x58), Escape, Ground)
	add([]int{0x59, 0x5a, 0x5c}, Escape, Ground)
	add(r(0x60, 0x7f), Escape, Ground)
	one(0x50, Escape, DCSEntry)
	add(executables, DCSEntry, DCSEntry)
	one(0x7f, DCSEntry, DCSEntry)
	add(r(0x1c, 0x20), DCSEntry, DCSEntry)
	add(r(0x20, 0x30), DCSEntry, DCSIntermediate)
	add(r(0x30, 0x3c), DCSEntry, DCSParam)
	add([]int{0x3c, 0x3d, 0x3e, 0x3f}, DCSEntry, DCSParam)
	add(executables, DCSIgnore, DCSIgnore)
	add(r(0x20, 0x80), DCSIgnore, DCSIgnore)
	add(r(0x1c, 0x20), DCSIgnore, DCSIgnore)
	add(executables, DCSParam, DCSParam)
	one(0x7f, DCSParam, DCSParam)
	add(r(0x1c, 0x20), DCSParam, DCSParam)
	add(r(0x30, 0x3c), DCSParam, DCSParam)
	add([]int{0x3c, 0x3d, 0x3e, 0x3f}, DCSParam, DCSIgnore)
	add(r(0x20, 0x30), DCSParam, DCSIntermediate)
	add(executables, DCSIntermediate, DCSIntermediate)
	one(0x7f, DCSIntermediate, DCSIntermediate)
	add(r(0x1c, 0x20), DCSIntermediate, DCSIntermediate)
	add(r(0x20, 0x30), DCSIntermediate, DCSIntermediate)
	add(r(0x30, 0x40), DCSIntermediate, DCSIgnore)
	add(r(0x40, 0x7f), DCSIntermediate, DCSPassthrough)
	add(r(0x40, 0x7f), DCSParam, DCSPassthrough)
	add(r(0x40, 0x7f), DCSEntry, DCSPassthrough)
	add(executables, DCSPassthrough, DCSPassthrough)
	add(printables, DCSPassthrough, DCSPassthrough)
	one(0x7f, DCSPassthrough, DCSPassthrough)
	add([]int{0x1b, 0x9c, 0x18, 0x1a}, DCSPassthrough, Ground)
	one(0x1b, DCSPassthrough, Escape) // DCS_UNHOOK on ESC goes on to ESCAPE
	one(NonASCII, Ground, Ground)
	one(NonASCII, OSCString, OSCString)
	one(NonASCII, CSIIgnore, CSIIgnore)
	one(NonASCII, DCSIgnore, DCSIgnore)
	one(NonASCII, DCSPassthrough, DCSPassthrough)
	return t
}()

// Step is the state the parser is in after code point c in state st.
func Step(st State, c rune) State {
	if c > NonASCII {
		c = NonASCII
	}
	return next[st][c]
}

// Decoder reads UTF-8 as xterm.js does: a byte that fits no character is
// dropped, and so are an overlong form, a surrogate and U+FEFF.
type Decoder struct {
	need int
	n    int
	cp   rune
}

// Pending reports whether a character has begun and not ended.
func (d *Decoder) Pending() bool { return d.need > 0 }

// Byte takes the next byte. ok is set when it completes code point c. again
// is set when the byte broke off a character instead of continuing it: the
// byte is not taken and has to be given once more.
func (d *Decoder) Byte(b byte) (c rune, ok, again bool) {
	if d.need > 0 {
		if b&0xc0 != 0x80 {
			d.need = 0
			return 0, false, true
		}
		d.cp = d.cp<<6 | rune(b&0x3f)
		if d.need--; d.need > 0 {
			return 0, false, false
		}
		return d.cp, d.valid(d.cp), false
	}
	switch {
	case b < 0x80:
		return rune(b), true, false
	case b&0xe0 == 0xc0:
		d.need, d.n, d.cp = 1, 2, rune(b&0x1f)
	case b&0xf0 == 0xe0:
		d.need, d.n, d.cp = 2, 3, rune(b&0x0f)
	case b&0xf8 == 0xf0:
		d.need, d.n, d.cp = 3, 4, rune(b&0x07)
	}
	return 0, false, false
}

func (d *Decoder) valid(c rune) bool {
	switch d.n {
	case 2:
		return c >= 0x80
	case 3:
		return c >= 0x800 && (c < 0xd800 || c > 0xdfff) && c != 0xfeff
	default:
		return c >= 0x10000 && c <= 0x10ffff
	}
}

// Tracker follows a stream only far enough to say whether it stands between
// sequences and characters.
type Tracker struct {
	st  State
	dec Decoder
}

// Ground reports whether the bytes fed so far end outside any escape
// sequence and any character.
func (t *Tracker) Ground() bool { return t.st == Ground && !t.dec.Pending() }

// Feed follows p. Between sequences, with no character begun, every ASCII
// byte but ESC leaves the parser where it is, so a run of them is passed over
// eight bytes at a time; the rest is read a code point at a time.
func (t *Tracker) Feed(p []byte) {
	for i := 0; i < len(p); i++ {
		if t.st == Ground && t.dec.need == 0 {
			i += quiet(p[i:])
			if i == len(p) {
				return
			}
		}
		c, ok, again := t.dec.Byte(p[i])
		if again {
			i--
			continue
		}
		if ok {
			t.st = Step(t.st, c)
		}
	}
}

// quiet is how many bytes at the start of p are ASCII and not ESC.
func quiet(p []byte) int {
	const (
		ones = 0x0101010101010101
		high = 0x8080808080808080
		escs = 0x1b1b1b1b1b1b1b1b
	)
	i := 0
	for ; i+8 <= len(p); i += 8 {
		v := binary.LittleEndian.Uint64(p[i:])
		// A byte past ASCII, or a byte that is ESC: a zero byte of v^escs.
		x := v ^ escs
		if (v|((x-ones)&^x))&high != 0 {
			break
		}
	}
	for ; i < len(p) && p[i] < 0x80 && p[i] != 0x1b; i++ {
	}
	return i
}

// feedSlow is Feed a code point at a time: what the run over quiet bytes is
// held to.
func (t *Tracker) feedSlow(p []byte) {
	for i := 0; i < len(p); i++ {
		c, ok, again := t.dec.Byte(p[i])
		if again {
			i--
			continue
		}
		if ok {
			t.st = Step(t.st, c)
		}
	}
}
