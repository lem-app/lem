// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import "github.com/lem-app/lem/internal/engine/resources/screen"

// ColoursLen is a msgColours body: RGB triples of the page's default foreground, background
// and cursor, then its palette's colours 0 to 15.
const ColoursLen = 19 * 3

func decodeColours(b []byte) (screen.PageColours, bool) {
	var c screen.PageColours
	if len(b) != ColoursLen {
		return c, false
	}
	for i := range c {
		copy(c[i][:], b[3*i:])
	}
	return c, true
}

// colourer is a screen that answers colour queries from the page's colours.
type colourer interface {
	SetColours(c *screen.PageColours)
}

// coloursOf takes a typist's page colours. They are the screen's when the typist is the
// window in use: the last to type, or, before any typed, the last to say its colours.
func (t *term) coloursOf(s *sub, c screen.PageColours) {
	t.mu.Lock()
	s.colours = &c
	if !s.gone && (t.using == nil || t.using == s || !t.typedAny) {
		t.using = s
		t.wantColours(&c)
	}
	t.mu.Unlock()
}

// inUse makes s the window in use as it types: the screen answers from its colours, and from
// none when it gave none. A key never waits for the screen: the colours go to it after.
func (t *term) inUse(s *sub) {
	t.mu.Lock()
	t.typedAny = true
	// The last keys of one that has gone do not make it the window in use.
	if t.using != s && !s.gone {
		t.using = s
		t.wantColours(s.colours)
	}
	t.mu.Unlock()
}

// wantColours has the screen take c, the latest asked for: before the next output it is given,
// so that a program run by a key is answered from the colours of the window that typed it, or
// in a goroutine of its own, when no output comes. mu is held.
func (t *term) wantColours(c *screen.PageColours) {
	t.coloursNext, t.coloursAsked = c, true
	if t.colouring {
		return
	}
	t.colouring = true
	go func() {
		for {
			t.mu.Lock()
			if !t.coloursAsked {
				t.colouring = false
				t.mu.Unlock()
				return
			}
			t.mu.Unlock()
			t.scrMu.Lock()
			t.takeColours()
			t.scrMu.Unlock()
		}
	}()
}

// takeColours gives the screen the colours asked for, if any are. scrMu is held.
func (t *term) takeColours() {
	t.mu.Lock()
	c, asked := t.coloursNext, t.coloursAsked
	t.coloursAsked = false
	t.mu.Unlock()
	if !asked {
		return
	}
	t.call(func(scr Screen) {
		if cs, ok := scr.(colourer); ok {
			cs.SetColours(c)
		}
	})
}

// leftUse hands the window in use on when s, which was it, goes: to another typist that said
// its colours, the owner's before a guest's, or to none. One that left colours no answer.
// mu is held.
func (t *term) leftUse(s *sub) {
	if t.using != s {
		return
	}
	var next *sub
	for o := range t.subs {
		if o.colours != nil && !o.view && (next == nil || next.guest && !o.guest) {
			next = o
		}
	}
	t.using = next
	if next == nil {
		t.wantColours(nil)
		return
	}
	t.wantColours(next.colours)
}
