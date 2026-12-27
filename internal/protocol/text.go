// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"strings"
	"unicode/utf8"
)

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

// SpaceText is a character that shows as a gap and nothing else.
func SpaceText(r rune) bool {
	switch {
	case r == ' ', r == 0x00a0, r == 0x1680, r >= 0x2000 && r <= 0x200a, r == 0x202f, r == 0x205f, r == 0x3000:
		return true
	}
	return false
}

// UnseenText is a character that may be in a name and shows nothing by itself: a filler, a joiner,
// or a selector that picks how the one before it is drawn, as in many an emoji.
func UnseenText(r rune) bool {
	switch {
	case r == 0x034f, r == 0x115f, r == 0x1160, r == 0x17b4, r == 0x17b5, r >= 0x180b && r <= 0x180f:
		return true
	case r == 0x2065, r >= 0x206a && r <= 0x206f, r == 0x2800, r == 0x3164, r >= 0xfe00 && r <= 0xfe0f, r == 0xffa0:
		return true
	case r >= 0xfff0 && r <= 0xfff8, r >= 0x1bca0 && r <= 0x1bca3, r >= 0x1d173 && r <= 0x1d17a, r >= 0xe0080 && r <= 0xe0fff:
		return true
	}
	return false
}

// ShowsText says whether any character of a name shows.
func ShowsText(s string) bool {
	return strings.ContainsFunc(s, func(r rune) bool { return !ForbiddenText(r) && !SpaceText(r) && !UnseenText(r) })
}

// PlainLabel is a label whose every character shows or is a gap: what a machine may newly be called, so that
// no two of an account's read as one. An emoji that needs a selector or a joiner is not plain. A name stored
// before this rule stays.
func PlainLabel(s string) bool {
	return ValidLabel(s) && ShowsText(s) && !strings.ContainsFunc(s, UnseenText)
}

const maxLabel = 64

// ValidLabel is the wire format's `label`: what a machine, a terminal or an app may be called. It
// takes one that shows nothing, for some have been stored, and one such name must not cost the
// message it is in: whoever gives a new name asks ShowsText too.
func ValidLabel(s string) bool {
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
