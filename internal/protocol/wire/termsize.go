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

package wire

import (
	"encoding/binary"
	"errors"
)

// Terminal stream DAT tag 7: the window's new size, engine→frame, on a
// view stream only (ADR-0010 §16 item 18). A view attachment opens at the
// window's size (the SYN reply's cols and rows); when the owner's window
// changes size, the engine resizes the view's PTY itself and first sends
//
//	[7][cols u16 LE][rows u16 LE]
//
// exactly SizeLen bytes, each 2 to 1000, for the frame to draw at, with
// nothing sent back. It is never frame→engine: on a view stream the
// engine passes only tag 6, and on a control stream it has no meaning (a
// frame's own size is tag 4). An engine sends it only on a view stream,
// which only a frame that reads it opens (term.js, init's mode); a frame
// without it would ignore the tag, as it ignores every tag it does not know.
const (
	TagSize = 7
	SizeLen = 5
)

// ErrSize is returned for a tag 7 payload outside the rules above.
var ErrSize = errors.New("wire: not a terminal size")

// EncodeSize is the size message, tag included. It does not check its
// arguments.
func EncodeSize(cols, rows uint16) []byte {
	b := make([]byte, SizeLen)
	b[0] = TagSize
	binary.LittleEndian.PutUint16(b[1:3], cols)
	binary.LittleEndian.PutUint16(b[3:5], rows)
	return b
}

// DecodeSize parses and checks a size message, tag included: what the
// frame accepts (term.js sizeMessage agrees, by the vectors).
func DecodeSize(p []byte) (cols, rows uint16, err error) {
	if len(p) != SizeLen || p[0] != TagSize {
		return 0, 0, ErrSize
	}
	cols = binary.LittleEndian.Uint16(p[1:3])
	rows = binary.LittleEndian.Uint16(p[3:5])
	if cols < 2 || cols > 1000 || rows < 2 || rows > 1000 {
		return 0, 0, ErrSize
	}
	return cols, rows, nil
}
