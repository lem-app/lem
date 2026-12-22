// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import "unicode/utf8"

// Display text is printed by the engine and shown by the dashboard, and names are a spoofing
// surface: control, bidi and invisible characters would make one read as another.
func ForbiddenText(r rune) bool {
	switch {
	case r < 0x20, r == 0x7f, r >= 0x80 && r <= 0x9f:
		return true
	case r == 0x061c, r == 0x200e, r == 0x200f, r >= 0x202a && r <= 0x202e, r >= 0x2066 && r <= 0x2069:
		return true
	case r == 0x2028, r == 0x2029:
		return true
	case r == 0x00ad, r == 0x180e, r >= 0x200b && r <= 0x200d, r >= 0x2060 && r <= 0x2064, r == 0xfeff:
		return true
	case r >= 0xe0000 && r <= 0xe007f:
		return true
	case r >= 0xfdd0 && r <= 0xfdef, r&0xfffe == 0xfffe:
		return true
	}
	return false
}

const maxLabel = 64

// The wire format's `label`: what a machine, a terminal or an app may be called.
func validLabel(s string) bool {
	if s == "" || len(s) > maxLabel || !utf8.ValidString(s) {
		return false
	}
	for _, r := range s {
		if r == '#' || ForbiddenText(r) {
			return false
		}
	}
	return true
}
