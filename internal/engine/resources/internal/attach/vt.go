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

// vt follows the attach client's output closely enough to tell when the
// frame's parser (xterm.js's, over UTF-8 decoded code points) is in its
// ground state: not inside an escape sequence, a control string or a
// UTF-8 character. A program's copy is put into the output only there
// (Stream.Copy), so it never lands inside something tmux wrote. Where vt
// and the frame could disagree, a copy goes in mid-sequence: the frame's
// parser takes ESC as the start of a new sequence wherever it comes, so the
// copy is still read whole and the cost is a garbled cell, never a
// different meaning for the copy.
type vt struct {
	st   uint8
	need int  // UTF-8 continuation bytes still expected
	cp   rune // the code point being assembled
}

const (
	vtGround uint8 = iota
	vtEsc
	vtEscInter // ESC then intermediates (0x20-0x2f)
	vtCSI
	vtOSC   // ends at BEL, ST, or any ESC
	vtOther // DCS, SOS, PM, APC: ends at ST or any ESC
)

func (v *vt) ground() bool { return v.st == vtGround && v.need == 0 }

func (v *vt) feed(p []byte) {
	for _, b := range p {
		if v.need > 0 {
			if b&0xc0 == 0x80 {
				v.cp = v.cp<<6 | rune(b&0x3f)
				if v.need--; v.need == 0 {
					v.code(v.cp)
				}
				continue
			}
			v.need = 0 // malformed: the frame's decoder drops it
		}
		switch {
		case b >= 0xc0 && b < 0xe0:
			v.need, v.cp = 1, rune(b&0x1f)
		case b >= 0xe0 && b < 0xf0:
			v.need, v.cp = 2, rune(b&0x0f)
		case b >= 0xf0 && b < 0xf8:
			v.need, v.cp = 3, rune(b&0x07)
		case b >= 0x80:
			// a stray continuation or an invalid byte: no state change
		default:
			v.code(rune(b))
		}
	}
}

// code advances on one code point.
func (v *vt) code(c rune) {
	switch c {
	case 0x18, 0x1a: // CAN, SUB
		v.st = vtGround
		return
	case 0x1b:
		v.st = vtEsc
		return
	case 0x9c: // ST
		v.st = vtGround
		return
	}
	switch v.st {
	case vtGround:
		switch c {
		case 0x9b:
			v.st = vtCSI
		case 0x9d:
			v.st = vtOSC
		case 0x90, 0x98, 0x9e, 0x9f:
			v.st = vtOther
		}
	case vtEsc:
		switch {
		case c == '[':
			v.st = vtCSI
		case c == ']':
			v.st = vtOSC
		case c == 'P' || c == 'X' || c == '^' || c == '_':
			v.st = vtOther
		case c >= 0x20 && c <= 0x2f:
			v.st = vtEscInter
		case c < 0x20:
			// a C0 control inside an escape is executed; still in it
		default:
			v.st = vtGround
		}
	case vtEscInter:
		if c >= 0x30 && c <= 0x7e {
			v.st = vtGround
		}
	case vtCSI:
		if c >= 0x40 && c <= 0x7e {
			v.st = vtGround
		}
	case vtOSC:
		if c == 0x07 {
			v.st = vtGround
		}
	case vtOther:
	}
}
