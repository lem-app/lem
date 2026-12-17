// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"bytes"
	"fmt"
	"strings"
	"testing"
	"time"
)

// takeFrame brings v up to the screen with a frame that carries the digest, and says how
// what v holds differs from the screen read fresh, with the digest's word on it.
func takeFrame(t *testing.T, s *Screen, v *View) string {
	t.Helper()
	f, _, err := s.FrameWith(v.Epoch, v.Seq, false, true)
	if err != nil {
		return "frame: " + err.Error()
	}
	if f != nil {
		if err := v.Apply(f); err != nil {
			return "refused: " + err.Error()
		}
	}
	d := differs(t, s, v)
	if v.Wrong {
		d += " [the digest says wrong]"
	}
	return d
}

func fullScreen(t *testing.T) *Screen {
	t.Helper()
	p := NewPool(Limits{})
	t.Cleanup(p.Close)
	s, _ := p.New(60, 20)
	for i := range 500 {
		s.Write(fmt.Appendf(nil, "row %d\r\n", i))
	}
	return s
}

// The planted attack: a page or a find reads the screen's rows between output and the next
// frame, or between a frame and the next page; the library tells only one reader what
// changed. The control: every reader is shown every change, whatever the others read.
func TestEveryReaderSeesEveryChange(t *testing.T) {
	t.Run("a page of the screen's rows before a frame", func(t *testing.T) {
		s := fullScreen(t)
		var v View
		if d := takeFrame(t, s, &v); d != "" {
			t.Fatal(d)
		}
		a := page(t, s, Ask{Kind: AskPage, From: 0, Count: 1})
		s.Write([]byte("\x1b[3;1Hchanged under a page\x1b[m"))
		page(t, s, Ask{Kind: AskPage, Layout: a.Layout, From: a.Newest - 19, Count: 20})
		if d := takeFrame(t, s, &v); d != "" {
			t.Error(d)
		}
	})
	t.Run("a find before a frame", func(t *testing.T) {
		s := fullScreen(t)
		var v View
		takeFrame(t, s, &v)
		s.Write([]byte("\x1b[3;1HCHANGED\x1b[4;1HCHANGED\x1b[18;1Hchanged\x1b[1;1H\x1b[m"))
		f := s.NewFind("zzz")
		for done := false; !done; {
			done, _ = f.Step()
		}
		if d := takeFrame(t, s, &v); d != "" {
			t.Error(d)
		}
	})
	t.Run("a page of a short terminal before a frame", func(t *testing.T) {
		p := NewPool(Limits{})
		defer p.Close()
		s, _ := p.New(60, 20)
		s.Write([]byte("hello\r\n\x1b[m"))
		var v View
		takeFrame(t, s, &v)
		page(t, s, Ask{Kind: AskPage, From: 0, Count: 1})
		s.Write([]byte("second line\r\n\x1b[m"))
		page(t, s, Ask{Kind: AskPage, From: 0, Count: 1})
		if d := takeFrame(t, s, &v); d != "" {
			t.Error(d)
		}
	})
	t.Run("a page after a frame", func(t *testing.T) {
		s := fullScreen(t)
		var v View
		takeFrame(t, s, &v)
		a := page(t, s, Ask{Kind: AskPage, From: 0, Count: 1})
		ask := Ask{Kind: AskPage, Layout: a.Layout, From: a.Newest - 19, Count: 20}
		page(t, s, ask)
		s.Write([]byte("\x1b[3;1HFRESH\x1b[m"))
		takeFrame(t, s, &v)
		got := page(t, s, ask)
		if l := lineString(got.Lines[2].Cells(got.Cols)); !strings.Contains(l, "FRESH") {
			t.Errorf("a page after a frame: %q", l)
		}
	})
}

// A whole frame is the screen as the library has it, whatever any reader was told of changes:
// a reader that asks for one, or a new one, is never sent rows that are not there.
func TestAWholeFrameIsTheScreen(t *testing.T) {
	s := fullScreen(t)
	var v View
	takeFrame(t, s, &v)
	// Rows the frames' reader is not told of: a render state of nobody's takes the word.
	s.Write([]byte("\x1b[3;1HUNTOLD\x1b[m"))
	s.mu.Lock()
	m := s.m
	rs := m.handle(func(slot uint32) { m.ok("ghostty_render_state_new", 0, slot) })
	m.ok("ghostty_render_state_update", rs, s.t.h)
	m.call("ghostty_render_state_free", rs)
	s.mu.Unlock()
	f, _, err := s.FrameWith(s.Epoch(), 0, false, false)
	if err != nil {
		t.Fatal(err)
	}
	var w View
	if err := w.Apply(f); err != nil {
		t.Fatal(err)
	}
	if d := differs(t, s, &w); d != "" {
		t.Errorf("a whole frame: %s", d)
	}
}

// The writer makes nothing its reader refuses: at the largest screen there is, every cell of
// its own style and link, a whole frame and a page of history are read back as written. The
// frame's reader in the browser is held to the same in the vectors.
func TestTheWorstScreenIsRead(t *testing.T) {
	if testing.Short() {
		t.Skip("a screen of a million cells")
	}
	p := NewPool(Limits{Terminal: 1 << 30, Machine: 4 << 30})
	defer p.Close()
	sizes := [][3]int{{167, 46, 600}, {sideMax, sideMax, 20000}}
	if raceBuild {
		// A million cells take over a minute under the race detector, where what is sought is a
		// race, not a size: the largest screen is read whole in the run without it.
		sizes = sizes[:1]
	}
	for _, sz := range sizes {
		s, err := p.New(uint16(sz[0]), uint16(sz[1]))
		if err != nil {
			t.Fatalf("%dx%d: %v", sz[0], sz[1], err)
		}
		in := []byte(manyStyles(sz[0], sz[1], sz[2]) + "\x1b[m")
		for len(in) > 0 {
			n := min(len(in), 1<<20)
			s.Write(in[:n])
			in = in[n:]
		}
		var v View
		f, _, err := s.FrameWith(0, 0, false, false)
		if err != nil {
			t.Fatal(err)
		}
		if err := v.Apply(f); err != nil {
			t.Fatalf("%dx%d: a whole frame of %d bytes refused: %v", sz[0], sz[1], len(f), err)
		}
		if d := differs(t, s, &v); d != "" {
			t.Fatalf("%dx%d: %s", sz[0], sz[1], d)
		}
		styles, links := map[Style]bool{}, map[string]bool{}
		for _, l := range v.Lines {
			for _, r := range l.Runs {
				styles[r.Style], links[r.Link] = true, true
			}
		}
		a := page(t, s, Ask{Kind: AskPage, From: 0, Count: historyPageMax})
		t.Logf("%dx%d: a whole frame of %d bytes with %d styles and %d links; a page of %d rows", sz[0], sz[1], len(f), len(styles), len(links)-1, len(a.Lines))
		s.Close()
	}
}

// The planted attack: readers that say they are at frames never sent, thousands of them, on an
// idle screen. The control: each is sent the whole screen, the frames kept for readers are
// bounded, and the screen counts what they hold.
func TestFramesForMadeUpNumbersAreBounded(t *testing.T) {
	p := NewPool(Limits{})
	defer p.Close()
	s, _ := p.New(167, 46)
	s.Write([]byte(strings.Repeat("abcdefgh ", 800) + "\x1b[m"))
	var v View
	takeFrame(t, s, &v)
	whole, _, _ := s.FrameWith(0, 0, false, false)
	for i := range 5000 {
		f, _, err := s.FrameWith(s.Epoch(), uint64(1<<20+i), true, false)
		if err != nil {
			t.Fatal(err)
		}
		if i == 0 && !bytes.Equal(f, whole) {
			t.Error("a reader at a frame never sent was not sent the whole screen")
		}
	}
	r := s.frames.Load()
	r.mu.Lock()
	n, held := len(r.built), 0
	for _, f := range r.built {
		held += len(f)
	}
	r.mu.Unlock()
	t.Logf("after 5000 readers at made-up frames: %d frames kept, %d bytes", n, held)
	if n > builtMax {
		t.Errorf("%d frames kept for readers", n)
	}
	s.Write([]byte("x\x1b[m"))
	if s.Memory() < uint64(held) {
		t.Errorf("the screen counts %d bytes, and its frames alone hold %d", s.Memory(), held)
	}
}

// While the program holds its output (mode 2026) the last frame stands, until the hold ends or
// for holdMax at most; then the screen is shown, and its reader was told when to ask.
func TestAHoldKeepsTheLastFrame(t *testing.T) {
	p := NewPool(Limits{})
	defer p.Close()
	clock := time.Now()
	p.now = func() time.Time { return clock }
	s, _ := p.New(40, 5)
	s.Write([]byte("before\r\n\x1b[m"))
	var v View
	takeFrame(t, s, &v)
	shows := func(text string) bool {
		for _, l := range v.Lines {
			if strings.Contains(lineString(l.Cells(v.Cols)), text) {
				return true
			}
		}
		return false
	}
	s.Write([]byte("\x1b[?2026hHELD\x1b[m"))
	takeFrame(t, s, &v)
	if shows("HELD") {
		t.Fatal("a frame showed output the program holds")
	}
	if d := s.Again(); d <= 0 || d > holdMax {
		t.Fatalf("the reader is to ask again in %v", d)
	}
	clock = clock.Add(holdMax)
	if d := takeFrame(t, s, &v); d != "" || !shows("HELD") {
		t.Fatalf("after the longest hold: %s", d)
	}
	s.Write([]byte("\x1b[?2026l\x1b[m"))
	takeFrame(t, s, &v)
	s.Write([]byte("\x1b[?2026hAGAIN\x1b[m"))
	takeFrame(t, s, &v)
	if shows("AGAIN") {
		t.Fatal("a frame showed output held again")
	}
	s.Write([]byte("\x1b[?2026l\x1b[m"))
	if d := takeFrame(t, s, &v); d != "" || !shows("AGAIN") {
		t.Fatalf("after the hold ended: %s", d)
	}
}
