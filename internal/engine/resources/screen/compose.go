// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"strconv"

	"github.com/lem-app/lem/internal/engine/resources/internal/vtparse"
)

// Back to a plain pen, the four character sets as a new terminal has them,
// and the first of them in use.
const plainPen = "\x1b[0m\x1b(B\x1b)B\x1b*B\x1b+B\x0f"

// Snapshot is VT text that redraws the terminal in a new xterm.js as it
// stood at the offset Write last reported.
//
// First the title and the program's last status record, which the program
// will not send again. Then the primary screen with its scrollback, and
// over it the alternate screen when a full-screen program is showing; each
// with its modes, its saved cursor and its cursor. Last the cursor's shape.
// No clipboard string is in it, whatever the terminal holds.
func (s *Screen) Snapshot() []byte {
	defer s.Turn()()
	return s.Composed()
}

// Turn waits for the screen's turn to compose a snapshot, and done gives it
// up. A snapshot's text, and the copy of the terminal one may need, are held
// while it is composed: only so many at once in a pool. Whoever must not
// hold a lock of its own through that wait takes the turn first and then
// calls Composed.
func (s *Screen) Turn() (done func()) {
	s.p.composing <- struct{}{}
	return func() { <-s.p.composing }
}

// TryTurn is Turn when a turn is free at once, and false when none is.
func (s *Screen) TryTurn() (done func(), ok bool) {
	select {
	case s.p.composing <- struct{}{}:
		return func() { <-s.p.composing }, true
	default:
		return nil, false
	}
}

// Composed is Snapshot for a caller that has the turn.
func (s *Screen) Composed() []byte { return s.composed(false) }

// ComposedScreen is Composed without the scrollback: the screen as it
// shows, and under a full-screen program's the primary screen without its
// scrollback, for a reader that already has a screen drawn and is to be
// drawn this one at once. What it leaves out comes in a whole snapshot
// after it.
func (s *Screen) ComposedScreen() []byte { return s.composed(true) }

func (s *Screen) composed(only bool) (out []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.dead {
		return nil
	}
	defer func() {
		if s.rescue(recover()) {
			out = nil
		}
	}()
	// Once more after a failure of the library: the terminal has begun
	// again by then, and is described as the empty one it is.
	drawn := false
	for try := 0; try < 2 && s.t != nil && !drawn; try++ {
		out = out[:0]
		if s.title != "" {
			out = append(append(append(out, "\x1b]2;"...), s.title...), "\x1b\\"...)
		}
		if s.st.status != "" {
			out = append(append(append(out, "\x1b]7501;"...), s.st.status...), "\x1b\\"...)
		}
		s.guard(func() {
			s.p.plant("snapshot", s.t)
			i := 0
			if s.t.alternate() {
				out = s.under(out, only)
				i = 1
			}
			if only {
				out = s.composeActive(&s.saved[i], out)
			} else {
				out = s.compose(s.t, &s.saved[i], false, out)
			}
			// Writing the terminal out for the copy may have grown its
			// instance past its share.
			s.settle()
			s.account()
			drawn = true
		})
	}
	if s.dead || !drawn {
		return nil
	}
	if n := s.st.cursorStyle; n >= 0 {
		out = append(strconv.AppendInt(append(out, "\x1b["...), int64(n), 10), " q"...)
	}
	return sieve(s.reprintHeld(out))
}

// under appends the primary screen while the alternate one is showing.
//
// The formatter writes the active screen only, so the primary one is taken
// from a copy of the terminal that has left the alternate screen as the
// program will. The copy lives in an instance of its own, for as long as
// this takes: the terminal's own has no room for two.
//
// Writing the terminal out and reading the copy in take working memory past
// the terminal's share (settle), so a terminal that has filled its share is
// copied whole. Should the copy fail all the same, the library failing or
// the machine's limit leaving no room for it, the snapshot goes on without
// the primary screen, which a browser then shows empty once the full-screen
// program leaves; the terminal itself is as it was, and so is the next
// snapshot's chance.
func (s *Screen) under(out []byte, only bool) (res []byte) {
	head := len(out)
	eng, err := s.p.engine()
	if err != nil {
		return out
	}
	m, err := eng.machine()
	if err != nil {
		return out
	}
	defer func() {
		r := recover()
		m.close()
		if r != nil {
			if _, library := r.(trap); !library {
				panic(r)
			}
			res = out[:head]
		}
	}()
	c, ok := s.t.copyTo(m, nil)
	if !ok {
		return out
	}
	s.p.plant("under", c)
	leave := "\x1b[?47l"
	switch {
	case c.mode(modeAltSaveCursor):
		leave = "\x1b[?1049l"
	case c.mode(modeAltScreen):
		leave = "\x1b[?1047l"
	}
	c.write([]byte(leave))
	if c.alternate() {
		return out
	}
	return s.composeRows(c, &s.saved[0], true, only, out)
}

// compose appends t's active screen.
//
// The formatter writes the modes, the rows, the scroll region and then the
// cursor with its pen and character sets. The saved cursor goes between
// the last two: after the rows, because xterm.js counts its row from the
// top of the scrollback, and before the cursor, because saving one means
// moving there.
//
// The formatter sets the modes first and writes each soft-wrapped line as
// one line. With wraparound off the reader would cut such a line at the
// right edge, so the rows are written as if it were on and it is turned off
// after them.
func (s *Screen) compose(t *term, saved *savedCursor, under bool, out []byte) []byte {
	return s.composeRows(t, saved, under, false, out)
}

// composeActive is compose of the terminal's active screen, without its
// scrollback.
func (s *Screen) composeActive(saved *savedCursor, out []byte) []byte {
	return s.composeRows(s.t, saved, false, true, out)
}

func (s *Screen) composeRows(t *term, saved *savedCursor, under, only bool, out []byte) []byte {
	wrap := t.mode(modeWraparound)
	if !wrap {
		t.setMode(modeWraparound, true)
	}
	if only && under {
		out = append(t.activeScreen(s.cols, s.rows, extrasScreen&^extraRegion, out), s.region...)
	} else if only {
		out = t.activeScreen(s.cols, s.rows, extrasScreen, out)
	} else if under {
		// The library's one scroll region is the alternate screen's
		// now; the primary screen's is the one it had when left.
		out = append(t.screen(extrasScreen&^extraRegion, out), s.region...)
	} else {
		out = t.screen(extrasScreen, out)
	}
	origin := t.mode(modeOrigin)
	cursor := t.state(extraModes|extraRegion, extrasCursor, nil)
	if !wrap {
		t.setMode(modeWraparound, false)
	}
	if saved.set {
		row := min(max(saved.row-base(t.scrollbackRows()), 0), s.rows-1)
		x := saved.x
		if under && saved.stale {
			// The row kept is from before the screen was resized or its
			// scrollback cut. t is a copy that nothing more is read from,
			// so it can be asked where a restore puts the cursor.
			t.write([]byte("\x1b8"))
			x, row = t.cursor()
		}
		if origin {
			// So that the position counts from the screen's corner; it
			// is not part of what is saved.
			out = append(out, "\x1b[?6l"...)
		}
		out = append(out, "\x1b["...)
		out = strconv.AppendInt(out, int64(row+1), 10)
		out = append(out, ';')
		out = strconv.AppendInt(out, int64(x+1), 10)
		out = append(out, 'H')
		out = append(out, plainPen...)
		out = append(out, saved.pen...)
		out = append(out, "\x1b7"...)
		out = append(out, plainPen...)
		if origin {
			out = append(out, "\x1b[?6h"...)
		}
	}
	out = append(out, cursor...)
	if !wrap {
		out = append(out, "\x1b[?7l"...)
	}
	return out
}

// sieve is the last thing a snapshot passes: the same reading that takes
// clipboard strings out of the live bytes, so that none is in a snapshot
// whatever the library kept and however it wrote it. A snapshot also ends
// between sequences, so that the bytes after it are read as themselves.
func sieve(snap []byte) []byte {
	var st stream
	st.init()
	st.quiet = true
	st.out = make([]byte, 0, len(snap)+1)
	st.feed(snap)
	if st.st != vtparse.Ground || st.nmb != 0 {
		st.out = append(st.out, can)
	}
	return st.out
}
