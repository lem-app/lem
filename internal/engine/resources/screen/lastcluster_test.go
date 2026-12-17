// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"fmt"
	"strings"
	"testing"
)

// The planted attack: a program prints a character, or the first part of one, and then nothing
// more, anywhere on a row, the last columns too. The control: the frame made after the last
// write shows what xterm.js shows of the same bytes at once, not after the next output; a
// character not yet whole is not shown, and what comes before it is.
func TestTheLastCharacterIsShownAtOnce(t *testing.T) {
	cases := []struct {
		name   string
		writes []string
		want   string
	}{
		{"ô precomposed", []string{"ô"}, "ô"},
		{"o and a mark in one write", []string{"ô"}, "ô"},
		{"o and a mark in two writes", []string{"o", "̂"}, "ô"},
		{"a space, then o and two marks", []string{" ộ"}, " ộ"},
		{"a family in pieces", []string{"👩", "‍👩", "‍👧"}, "👩‍👩‍👧"},
		{"a flag in halves", []string{"\U0001F1EB", "\U0001F1F7"}, "\U0001F1EB\U0001F1F7"},
		{"a wide character", []string{"漢"}, "漢"},
		{"text that ends inside a character", []string{"ab\xe6\xbc"}, "ab"},
	}
	// One pool for every case: compiling the library is most of a case's time, many seconds
	// under the race detector, and each case has a terminal of its own all the same.
	p := NewPool(Limits{})
	defer p.Close()
	for _, col := range []int{1, 40, 76, 78, 79} {
		for _, c := range cases {
			s, _ := p.New(80, 4)
			var v View
			take := func() {
				f, _, err := s.FrameWith(v.Epoch, v.Seq, false, false)
				if err != nil {
					t.Fatal(err)
				}
				if f != nil {
					if err := v.Apply(f); err != nil {
						t.Fatal(err)
					}
				}
			}
			s.Write([]byte(fmt.Sprintf("\x1b[2;%dH", col)))
			take()
			for _, w := range c.writes {
				s.Write([]byte(w))
				take()
			}
			var row strings.Builder
			for _, cell := range v.Lines[1].Cells(v.Cols) {
				row.WriteString(cell.Text)
			}
			want := strings.ReplaceAll(c.want, " ", "")
			if !strings.Contains(row.String(), want) {
				t.Errorf("column %d, %s: the frame after the last write shows %q", col, c.name, row.String())
			}
			s.Close()
		}
	}
}
