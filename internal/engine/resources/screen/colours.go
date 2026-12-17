// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

// PageColours are the colours a page draws the terminal in, as it said them: the default
// foreground, background and cursor, then the 16 colours of the palette.
type PageColours [19][3]byte

// Palette is the 256 colours: the page's 16, then the 6x6x6 cube and the 24 greys every
// terminal has.
func (c *PageColours) Palette() (p [256 * 3]byte) {
	for i := range 16 {
		copy(p[3*i:], c[3+i][:])
	}
	levels := [6]byte{0, 95, 135, 175, 215, 255}
	for i := range 216 {
		n := 16 + i
		p[3*n], p[3*n+1], p[3*n+2] = levels[i/36], levels[i/6%6], levels[i%6]
	}
	for i := range 24 {
		g := byte(8 + 10*i)
		n := 232 + i
		p[3*n], p[3*n+1], p[3*n+2] = g, g, g
	}
	return p
}

// SetColours gives the screen the colours of the window in use, which it answers a program's
// colour queries from; nil, none, and no colour query is answered.
func (s *Screen) SetColours(c *PageColours) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if c != nil {
		cc := *c
		c = &cc
	}
	s.colours = c
	if s.t != nil && !s.closed {
		s.guard(func() { s.t.setColours(c) })
	}
}

// configure sets up a terminal of the screen's, in a new instance or after a reset: what every
// one has, and the page's colours.
func (s *Screen) configure(t *term, scrollback uint32) {
	t.configure(scrollback, true)
	t.setColours(s.colours)
}
