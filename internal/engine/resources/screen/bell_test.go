// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import "testing"

// A bell the program rings is an effect; a BEL that ends a string is none.
func TestBells(t *testing.T) {
	p := NewPool(Limits{})
	defer p.Close()
	s, _ := p.New(20, 4)
	// Bells are counted for a reader of frames.
	if _, _, err := s.Frame(0, 0); err != nil {
		t.Fatal(err)
	}
	s.Write([]byte("a\ab\a\x1b]2;title\a\x1b]0;other\a.\x1b[m"))
	if e := s.Effects(); e.Bells != 2 {
		t.Fatalf("%d bells, want 2", e.Bells)
	}
	if e := s.Effects(); e.Bells != 0 {
		t.Fatalf("%d bells asked for twice", e.Bells)
	}
}

// The planted cost: the library calls out for every BEL, a million of them in a MiB. The
// control: with nobody reading frames, nobody is told of a bell, and the library is not asked
// to call out for one.
func TestBellsCostNothingWithNobodyAsking(t *testing.T) {
	p := NewPool(Limits{})
	defer p.Close()
	s, _ := p.New(20, 4)
	s.Write([]byte("a\ab\a.\x1b[m"))
	if e := s.Effects(); e.Bells != 0 {
		t.Fatalf("%d bells counted with no reader of frames", e.Bells)
	}
	if _, _, err := s.Frame(0, 0); err != nil {
		t.Fatal(err)
	}
	s.Write([]byte("\a.\x1b[m"))
	if e := s.Effects(); e.Bells != 1 {
		t.Fatalf("%d bells, want 1, once frames are read", e.Bells)
	}
}
