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

package enroll

import (
	"strings"

	"github.com/lem-app/lem/internal/protocol/wire"
)

// Sanitize prepares text from the control plane for a terminal (ADR-0002
// App. B, R2-2): escape sequences are removed whole (CSI, OSC, and any
// other ESC-introduced sequence, in their 7-bit and 8-bit forms), then
// every character the wire display-text rule refuses is dropped (C0, DEL,
// C1, bidi controls, separators, invisible and tag characters).
//
// The wire contract already refuses such text in an exchange response, so
// this is the second line: whatever reaches the terminal has passed both.
func Sanitize(s string, maxBytes int) string {
	var b strings.Builder
	rs := []rune(s)
	for i := 0; i < len(rs); i++ {
		r := rs[i]
		switch {
		case r == 0x1b && i+1 < len(rs) && rs[i+1] == '[', r == 0x9b:
			// CSI: parameters and intermediates, then one final byte.
			if r == 0x1b {
				i++
			}
			for i+1 < len(rs) && rs[i+1] >= 0x20 && rs[i+1] <= 0x3f {
				i++
			}
			if i+1 < len(rs) && rs[i+1] >= 0x40 && rs[i+1] <= 0x7e {
				i++
			}
		case r == 0x1b && i+1 < len(rs) && (rs[i+1] == ']' || rs[i+1] == 'P' || rs[i+1] == '_' || rs[i+1] == '^'), r == 0x9d, r == 0x90:
			// OSC, DCS, APC, PM: up to BEL or ST (ESC \ or 0x9c).
			if r == 0x1b {
				i++
			}
			for i+1 < len(rs) {
				i++
				if rs[i] == 0x07 || rs[i] == 0x9c {
					break
				}
				if rs[i] == 0x1b && i+1 < len(rs) && rs[i+1] == '\\' {
					i++
					break
				}
			}
		case r == 0x1b:
			// Any other escape: ESC and the character it introduces.
			if i+1 < len(rs) {
				i++
			}
		default:
			b.WriteRune(r)
		}
	}
	return wire.SanitizeText(b.String(), maxBytes)
}
