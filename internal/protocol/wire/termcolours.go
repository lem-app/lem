// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package wire

import "errors"

// Tag 14, frame to engine, on a terminal stream whose SYN reply said "colours":true and that
// may type: the colours the page draws the terminal in, which the engine answers a program's
// colour queries from (OSC 10, 11, 12 and 4). Exactly ColoursLen bytes: the tag, then RGB
// triples of the default foreground, background and cursor, then the palette's colours 0 to 15.
const (
	TagColours = 14
	ColoursLen = 1 + 19*3
)

var ErrColours = errors.New("wire: not the page's colours")

// EncodeColours is tag 14 of these colours: foreground, background, cursor, then 0 to 15.
func EncodeColours(c [19][3]byte) []byte {
	b := make([]byte, 1, ColoursLen)
	b[0] = TagColours
	for _, x := range c {
		b = append(b, x[:]...)
	}
	return b
}

// DecodeColours reads tag 14; anything but exactly its length is refused.
func DecodeColours(p []byte) (c [19][3]byte, err error) {
	if len(p) != ColoursLen || p[0] != TagColours {
		return c, ErrColours
	}
	for i := range c {
		copy(c[i][:], p[1+3*i:])
	}
	return c, nil
}
