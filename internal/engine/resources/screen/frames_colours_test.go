// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import "testing"

// The page's colours are the library's defaults, not the program's: a frame carries only what
// the program set.
func TestFramesCarryOnlyTheProgramsColours(t *testing.T) {
	p := NewPool(Limits{})
	defer p.Close()
	s, _ := p.New(20, 4)
	pc := &PageColours{{1, 2, 3}, {4, 5, 6}, {7, 8, 9}}
	pc[3+1] = [3]byte{9, 9, 9}
	s.SetColours(pc)
	s.Write([]byte("x\x1b[m"))
	var v View
	f, _, err := s.FrameWith(0, 0, false, false)
	if err != nil || v.Apply(f) != nil {
		t.Fatal(err)
	}
	if v.Colours.Fg != nil || v.Colours.Bg != nil || v.Colours.Cursor != nil || len(v.Colours.Palette) != 0 {
		t.Fatalf("a frame carries the page's own colours: %+v", v.Colours)
	}
	s.Write([]byte("\x1b]11;rgb:10/20/30\x07\x1b]4;2;rgb:01/01/01\x07y\x1b[m"))
	f, _, _ = s.FrameWith(v.Epoch, v.Seq, false, false)
	if err := v.Apply(f); err != nil {
		t.Fatal(err)
	}
	if v.Colours.Bg == nil || *v.Colours.Bg != (RGB{0x10, 0x20, 0x30}) || v.Colours.Fg != nil || len(v.Colours.Palette) != 1 {
		t.Fatalf("the program's colours: %+v", v.Colours)
	}
}
