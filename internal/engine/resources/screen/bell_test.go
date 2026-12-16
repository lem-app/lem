// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import "testing"

// A bell the program rings is an effect; a BEL that ends a string is none.
func TestBells(t *testing.T) {
	p := NewPool(Limits{})
	defer p.Close()
	s, _ := p.New(20, 4)
	s.Write([]byte("a\ab\a\x1b]2;title\a\x1b]0;other\a.\x1b[m"))
	if e := s.Effects(); e.Bells != 2 {
		t.Fatalf("%d bells, want 2", e.Bells)
	}
	if e := s.Effects(); e.Bells != 0 {
		t.Fatalf("%d bells asked for twice", e.Bells)
	}
}
