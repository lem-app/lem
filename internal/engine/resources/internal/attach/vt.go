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

package attach

// Must stay in step with the frame's parser (vendored xterm.js 6.0.0): a copy is put in the
// output only in its ground state, never inside something tmux wrote. Should they disagree,
// ESC still restarts any sequence, so the cost is a garbled tmux sequence, never a new meaning.
type vt struct {
	st   uint8
	need int
	n    int
	cp   rune
}

const (
	vtGround uint8 = iota
	vtEscape
	vtEscapeIntermediate
	vtCSIEntry
	vtCSIParam
	vtCSIIntermediate
	vtCSIIgnore
	vtSOSPMAPCString
	vtOSCString
	vtDCSEntry
	vtDCSParam
	vtDCSIgnore
	vtDCSIntermediate
	vtDCSPassthrough
	vtStates
)

const vtNonASCII = 0xa0

// Built call for call as xterm.js builds VT500_TRANSITION_TABLE; later entries override earlier ones.
var vtNext = func() (t [vtStates][vtNonASCII + 1]uint8) {
	r := func(lo, hi int) []int {
		s := make([]int, 0, hi-lo)
		for c := lo; c < hi; c++ {
			s = append(s, c)
		}
		return s
	}
	add := func(codes []int, st, next uint8) {
		for _, c := range codes {
			t[st][c] = next
		}
	}
	one := func(c int, st, next uint8) { t[st][c] = next }
	printables := r(0x20, 0x7f)
	executables := append(append(r(0x00, 0x18), 0x19), r(0x1c, 0x20)...)

	add(printables, vtGround, vtGround)
	for st := range vtStates {
		s := uint8(st)
		add([]int{0x18, 0x1a, 0x99, 0x9a}, s, vtGround)
		add(r(0x80, 0x90), s, vtGround)
		add(r(0x90, 0x98), s, vtGround)
		one(0x9c, s, vtGround)
		one(0x1b, s, vtEscape)
		one(0x9d, s, vtOSCString)
		add([]int{0x98, 0x9e, 0x9f}, s, vtSOSPMAPCString)
		one(0x9b, s, vtCSIEntry)
		one(0x90, s, vtDCSEntry)
	}
	add(executables, vtGround, vtGround)
	add(executables, vtEscape, vtEscape)
	one(0x7f, vtEscape, vtEscape)
	add(executables, vtOSCString, vtOSCString)
	add(executables, vtCSIEntry, vtCSIEntry)
	one(0x7f, vtCSIEntry, vtCSIEntry)
	add(executables, vtCSIParam, vtCSIParam)
	one(0x7f, vtCSIParam, vtCSIParam)
	add(executables, vtCSIIgnore, vtCSIIgnore)
	add(executables, vtCSIIntermediate, vtCSIIntermediate)
	one(0x7f, vtCSIIntermediate, vtCSIIntermediate)
	add(executables, vtEscapeIntermediate, vtEscapeIntermediate)
	one(0x7f, vtEscapeIntermediate, vtEscapeIntermediate)
	one(0x5d, vtEscape, vtOSCString)
	add(printables, vtOSCString, vtOSCString)
	one(0x7f, vtOSCString, vtOSCString)
	add([]int{0x9c, 0x1b, 0x18, 0x1a, 0x07}, vtOSCString, vtGround)
	one(0x1b, vtOSCString, vtEscape) // OSC_END on ESC goes on to ESCAPE
	add(r(0x1c, 0x20), vtOSCString, vtOSCString)
	add([]int{0x58, 0x5e, 0x5f}, vtEscape, vtSOSPMAPCString)
	add(printables, vtSOSPMAPCString, vtSOSPMAPCString)
	add(executables, vtSOSPMAPCString, vtSOSPMAPCString)
	one(0x9c, vtSOSPMAPCString, vtGround)
	one(0x7f, vtSOSPMAPCString, vtSOSPMAPCString)
	one(0x5b, vtEscape, vtCSIEntry)
	add(r(0x40, 0x7f), vtCSIEntry, vtGround)
	add(r(0x30, 0x3c), vtCSIEntry, vtCSIParam)
	add([]int{0x3c, 0x3d, 0x3e, 0x3f}, vtCSIEntry, vtCSIParam)
	add(r(0x30, 0x3c), vtCSIParam, vtCSIParam)
	add(r(0x40, 0x7f), vtCSIParam, vtGround)
	add([]int{0x3c, 0x3d, 0x3e, 0x3f}, vtCSIParam, vtCSIIgnore)
	add(r(0x20, 0x40), vtCSIIgnore, vtCSIIgnore)
	one(0x7f, vtCSIIgnore, vtCSIIgnore)
	add(r(0x40, 0x7f), vtCSIIgnore, vtGround)
	add(r(0x20, 0x30), vtCSIEntry, vtCSIIntermediate)
	add(r(0x20, 0x30), vtCSIIntermediate, vtCSIIntermediate)
	add(r(0x30, 0x40), vtCSIIntermediate, vtCSIIgnore)
	add(r(0x40, 0x7f), vtCSIIntermediate, vtGround)
	add(r(0x20, 0x30), vtCSIParam, vtCSIIntermediate)
	add(r(0x20, 0x30), vtEscape, vtEscapeIntermediate)
	add(r(0x20, 0x30), vtEscapeIntermediate, vtEscapeIntermediate)
	add(r(0x30, 0x7f), vtEscapeIntermediate, vtGround)
	add(r(0x30, 0x50), vtEscape, vtGround)
	add(r(0x51, 0x58), vtEscape, vtGround)
	add([]int{0x59, 0x5a, 0x5c}, vtEscape, vtGround)
	add(r(0x60, 0x7f), vtEscape, vtGround)
	one(0x50, vtEscape, vtDCSEntry)
	add(executables, vtDCSEntry, vtDCSEntry)
	one(0x7f, vtDCSEntry, vtDCSEntry)
	add(r(0x1c, 0x20), vtDCSEntry, vtDCSEntry)
	add(r(0x20, 0x30), vtDCSEntry, vtDCSIntermediate)
	add(r(0x30, 0x3c), vtDCSEntry, vtDCSParam)
	add([]int{0x3c, 0x3d, 0x3e, 0x3f}, vtDCSEntry, vtDCSParam)
	add(executables, vtDCSIgnore, vtDCSIgnore)
	add(r(0x20, 0x80), vtDCSIgnore, vtDCSIgnore)
	add(r(0x1c, 0x20), vtDCSIgnore, vtDCSIgnore)
	add(executables, vtDCSParam, vtDCSParam)
	one(0x7f, vtDCSParam, vtDCSParam)
	add(r(0x1c, 0x20), vtDCSParam, vtDCSParam)
	add(r(0x30, 0x3c), vtDCSParam, vtDCSParam)
	add([]int{0x3c, 0x3d, 0x3e, 0x3f}, vtDCSParam, vtDCSIgnore)
	add(r(0x20, 0x30), vtDCSParam, vtDCSIntermediate)
	add(executables, vtDCSIntermediate, vtDCSIntermediate)
	one(0x7f, vtDCSIntermediate, vtDCSIntermediate)
	add(r(0x1c, 0x20), vtDCSIntermediate, vtDCSIntermediate)
	add(r(0x20, 0x30), vtDCSIntermediate, vtDCSIntermediate)
	add(r(0x30, 0x40), vtDCSIntermediate, vtDCSIgnore)
	add(r(0x40, 0x7f), vtDCSIntermediate, vtDCSPassthrough)
	add(r(0x40, 0x7f), vtDCSParam, vtDCSPassthrough)
	add(r(0x40, 0x7f), vtDCSEntry, vtDCSPassthrough)
	add(executables, vtDCSPassthrough, vtDCSPassthrough)
	add(printables, vtDCSPassthrough, vtDCSPassthrough)
	one(0x7f, vtDCSPassthrough, vtDCSPassthrough)
	add([]int{0x1b, 0x9c, 0x18, 0x1a}, vtDCSPassthrough, vtGround)
	one(0x1b, vtDCSPassthrough, vtEscape) // DCS_UNHOOK on ESC goes on to ESCAPE
	one(vtNonASCII, vtGround, vtGround)
	one(vtNonASCII, vtOSCString, vtOSCString)
	one(vtNonASCII, vtCSIIgnore, vtCSIIgnore)
	one(vtNonASCII, vtDCSIgnore, vtDCSIgnore)
	one(vtNonASCII, vtDCSPassthrough, vtDCSPassthrough)
	return t
}()

func (v *vt) ground() bool { return v.st == vtGround && v.need == 0 }

func (v *vt) feed(p []byte) {
	for i := 0; i < len(p); i++ {
		b := p[i]
		if v.need > 0 {
			if b&0xc0 != 0x80 {
				v.need = 0
				i--
				continue
			}
			v.cp = v.cp<<6 | rune(b&0x3f)
			if v.need--; v.need > 0 {
				continue
			}
			if c := v.cp; v.valid(c) {
				v.code(c)
			}
			continue
		}
		switch {
		case b < 0x80:
			v.code(rune(b))
		case b&0xe0 == 0xc0:
			v.need, v.n, v.cp = 1, 2, rune(b&0x1f)
		case b&0xf0 == 0xe0:
			v.need, v.n, v.cp = 2, 3, rune(b&0x0f)
		case b&0xf8 == 0xf0:
			v.need, v.n, v.cp = 3, 4, rune(b&0x07)
		default:
		}
	}
}

func (v *vt) valid(c rune) bool {
	switch v.n {
	case 2:
		return c >= 0x80
	case 3:
		return c >= 0x800 && (c < 0xd800 || c > 0xdfff) && c != 0xfeff
	default:
		return c >= 0x10000 && c <= 0x10ffff
	}
}

func (v *vt) code(c rune) {
	if c > vtNonASCII {
		c = vtNonASCII
	}
	v.st = vtNext[v.st][c]
}
