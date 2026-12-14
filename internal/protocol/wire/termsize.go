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

// Never frame to engine. A frame that does not know the tag ignores it.
const (
	TagSize = 7
	SizeLen = 5
)

var ErrSize = errors.New("wire: not a terminal size")

func EncodeSize(cols, rows uint16) []byte {
	b := make([]byte, SizeLen)
	b[0] = TagSize
	binary.LittleEndian.PutUint16(b[1:3], cols)
	binary.LittleEndian.PutUint16(b[3:5], rows)
	return b
}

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
