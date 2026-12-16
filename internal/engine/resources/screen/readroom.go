// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

// readRoom gives a reader of the screen (frames, pages and finds) the room past the
// terminal's share that output is given (flushRoomy): a render state of a full scrollback is
// working memory the library makes beside the pages. Near where cutting begins, what it may
// need is taken ahead, as for a piece of output (roomFor). The function it returns ends the
// read, gives back what was taken and not grown into, and reports whether the library was
// refused memory meanwhile.
func (s *Screen) readRoom() func() (denied bool) {
	mem := s.m.mem
	if s.p.Memory() > s.p.high()-s.p.lim.Machine/16 && s.p.take(pieceRoom) {
		mem.ahead += pieceRoom
	}
	mem.open, mem.denied = s.p.roomToGrow() && !s.linked(), false
	return func() bool {
		denied := mem.denied
		mem.open, mem.denied = false, false
		mem.settle()
		return denied
	}
}

// renderUpdate brings a render state up to the terminal, and reports whether it could: one
// refused memory is dropped, and the reader makes another at its next read. A reader never
// begins the terminal again for want of memory; output alone does (flushRoomy).
func (s *Screen) renderUpdate(rs *uint32) bool {
	done := s.readRoom()
	s.p.plant("render", s.t)
	r := int32(s.m.call("ghostty_render_state_update", *rs, s.t.h))
	if done() || r != 0 {
		s.m.call("ghostty_render_state_free", *rs)
		*rs = 0
		return false
	}
	return true
}

// renderState makes a render state where a reader has none.
func (s *Screen) renderState(rs *uint32) bool {
	if *rs != 0 {
		return false
	}
	m := s.m
	*rs = m.handle(func(slot uint32) { m.ok("ghostty_render_state_new", 0, slot) })
	return true
}
