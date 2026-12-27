// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"testing"
	"unicode"
)

// The dashboard refuses by the property itself.
func TestPlainLabelRefusesWhatShowsNothing(t *testing.T) {
	ignorable := []*unicode.RangeTable{unicode.Other_Default_Ignorable_Code_Point, unicode.Variation_Selector}
	for r := rune(0); r <= unicode.MaxRune; r++ {
		if unicode.In(r, ignorable...) && PlainLabel("alpha"+string(r)) {
			t.Errorf("%U shows nothing and is taken", r)
		}
	}
	for _, r := range []rune{0x2800, 0x200b, 0x202e, 0xfeff, '#', '\n'} {
		if PlainLabel("alpha" + string(r)) {
			t.Errorf("%U is taken", r)
		}
	}
	for _, s := range []string{"build-box", "Studio ☕", "книга", "机器 2", "cafe\u0301"} {
		if !PlainLabel(s) {
			t.Errorf("%q is refused", s)
		}
	}
}
