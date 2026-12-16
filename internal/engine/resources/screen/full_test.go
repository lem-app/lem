// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"bytes"
	"fmt"
	"strings"
	"testing"
)

// Output that fills a terminal's memory with what each cell of a page keeps
// beside its character: clusters of code points, wide characters, a link of
// its own and a colour of its own for every cell; and plain lines of a log
// for comparison.
var fullKinds = []struct {
	name    string
	pattern func() []byte
}{
	{"lines of a log", floods[0].pattern},
	{"emoji with modifiers and joiners", func() []byte {
		var b strings.Builder
		for i := 0; i < 2000; i++ {
			fmt.Fprintf(&b, "%05d ", i)
			b.WriteString(strings.Repeat("👍🏽👨‍👩‍👧‍👦🇨🇦🧑🏿‍🚀", 12))
			b.WriteString("\r\n")
		}
		return []byte(b.String())
	}},
	{"wide text", func() []byte {
		var b strings.Builder
		for i := 0; i < 2000; i++ {
			fmt.Fprintf(&b, "%05d ", i)
			b.WriteString(strings.Repeat("你好世界한국어日本語", 20))
			b.WriteString("\r\n")
		}
		return []byte(b.String())
	}},
	{"a link of its own for every cell", floods[3].pattern},
	{"a colour of its own for every cell", floods[2].pattern},
}

var fullSizes = [][2]uint16{{80, 24}, {240, 80}}

// fill writes pattern until the terminal has held its whole scrollback
// several times over, then ends whatever the pattern left open and writes
// rows lines a reader can find, so that they fill the screen.
func fill(t *testing.T, s *Screen, pattern []byte, rows int) {
	t.Helper()
	flood(t, s, pattern, 24<<20, s.p.lim.Terminal, func() { s.Effects() })
	s.Write([]byte("\x1b[0m\x1b]8;;\x1b\\\r\n"))
	for i := 0; i < rows; i++ {
		fmt.Fprintf(writer{s}, "\r\nvisible-%03d", i)
	}
	// The last character is held until what follows shows it whole.
	s.Write([]byte("\r"))
}

// ample is a pool whose terminals have far more memory than they keep
// scrollback for: the library never runs short in them.
func ample(t *testing.T) *Pool { return livePool(t, Limits{Terminal: 128 << 20, Machine: 1 << 30}) }

// twin is a copy of s in a terminal of an ample pool, which the library
// never runs short in.
func twin(t *testing.T, p *Pool, s *Screen) *Screen {
	t.Helper()
	r, err := p.New(uint16(s.cols), uint16(s.rows))
	if err != nil {
		t.Fatal(err)
	}
	m, err := r.m.e.machine()
	if err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	c, ok := s.t.copyTo(m, nil)
	saved, region, title := s.saved, s.region, s.title
	s.mu.Unlock()
	if !ok {
		m.close()
		t.Fatal("the terminal could not be written out")
	}
	r.mu.Lock()
	c.configure(r.budget, true)
	r.m.close()
	r.m, r.t = m, c
	r.saved, r.region, r.title = saved, region, title
	r.mu.Unlock()
	return r
}

// format runs a formatter of its own over t: the active area alone, as VT
// text, when visible; else the whole screen with its scrollback, as plain
// text, a line of it for each line however it wraps.
func format(t *term, visible bool) []byte {
	m := t.m
	f := m.handle(func(slot uint32) { m.ok("ghostty_formatter_terminal_new", 0, slot, t.h) })
	defer m.call("ghostty_formatter_free", f)
	if !visible {
		m.put32(t.tmp, 0)
		m.ok("ghostty_formatter_set", f, fmtOptEmit, t.tmp)
		m.view(t.tmp, 1)[0] = 1
		m.ok("ghostty_formatter_set", f, fmtOptUnwrap, t.tmp)
		return t.run(f, 0, nil)
	}
	m.put32(t.tmp, fmtVT)
	m.ok("ghostty_formatter_set", f, fmtOptEmit, t.tmp)
	// Two GhosttyPoints in the active area, their GhosttyGridRefs, and the
	// GhosttySelection from the first to the second.
	const a, b, ra, rb, sel = 32, 56, 80, 88, 96
	clear(m.view(t.tmp+a, 48))
	m.put32(t.tmp+a, pointActive)
	m.put32(t.tmp+b, pointActive)
	x, y := t.size()
	m.view(t.tmp+b+8, 2)[0], m.view(t.tmp+b+8, 2)[1] = byte(x-1), byte((x-1)>>8)
	m.put32(t.tmp+b+12, uint32(y-1))
	m.ok("ghostty_terminal_grid_ref", t.h, t.tmp+a, t.tmp+ra)
	m.ok("ghostty_terminal_grid_ref", t.h, t.tmp+b, t.tmp+rb)
	clear(m.view(t.tmp+sel, 20))
	copy(m.view(t.tmp+sel, 8), m.view(t.tmp+ra, 8))
	copy(m.view(t.tmp+sel+8, 8), m.view(t.tmp+rb, 8))
	m.ok("ghostty_formatter_set", f, fmtOptSelection, t.tmp+sel)
	return t.run(f, extraStyle|extraHyperlink, nil)
}

// The values of GhosttyTerminalData for the screen's size.
const dataCols, dataRows = 1, 2

// size is the active screen's, asked of the library.
func (t *term) size() (cols, rows int) {
	return int(t.get32(dataCols) & 0xffff), int(t.get32(dataRows) & 0xffff)
}

// sameScreen compares s with r, its twin of an ample pool. The text of the
// scrollback and the screen, every line unwrapped, must be the newest of
// r's; and where s kept all of it, the screen must be r's cell by cell. Where
// s went without the oldest, a line that was cut there wraps from another
// place, as it would in any terminal that kept less.
func sameScreen(t *testing.T, s, r *Screen, when string) {
	t.Helper()
	s.mu.Lock()
	sv, sh := format(s.t, true), format(s.t, false)
	s.mu.Unlock()
	r.mu.Lock()
	rv, rh := format(r.t, true), format(r.t, false)
	r.mu.Unlock()
	if !newest(sh, rh) {
		al, bl := bytes.Split(sh, []byte("\n")), bytes.Split(rh, []byte("\n"))
		t.Errorf("%s: the text, %d bytes in %d lines, is not the newest of its twin's %d in %d: %q %q / %q %q", when, len(sh), len(al), len(rh), len(bl),
			tail(al[0]), tail(al[len(al)-1]), tail(bl[max(len(bl)-len(al), 0)]), tail(bl[len(bl)-1]))
	}
	if bytes.Equal(sh, rh) && !bytes.Equal(sv, rv) {
		at := 0
		for at < min(len(sv), len(rv)) && sv[at] == rv[at] {
			at++
		}
		t.Errorf("%s: the screen differs from its twin's at byte %d of %d and %d:\n%q\n%q", when, at, len(sv), len(rv),
			sv[max(at-200, 0):min(at+200, len(sv))], rv[max(at-200, 0):min(at+200, len(rv))])
	}
	if len(sh) < len(rh) {
		t.Logf("%s: %d bytes of text of the twin's %d", when, len(sh), len(rh))
	}
}

// newest reports whether the lines of a, plain text, are the last of b's:
// all but the first, which may be the end of a longer line of b's.
func newest(a, b []byte) bool {
	al, bl := bytes.Split(a, []byte("\n")), bytes.Split(b, []byte("\n"))
	if len(a) == 0 || len(al) > len(bl) {
		return false
	}
	off := len(bl) - len(al)
	for i := range al {
		if i == 0 && !bytes.HasSuffix(bl[off], al[0]) || i > 0 && !bytes.Equal(al[i], bl[off+i]) {
			return false
		}
	}
	return true
}

func tail(b []byte) []byte { return b[max(len(b)-400, 0):] }

// The planted attack: output that fills a terminal's memory, of each kind,
// at a small and a large size. The control: the terminal is resized larger
// and back smaller, each time cell for cell as a terminal with memory to
// spare is, with the newest of its scrollback, never over its limit.
func TestAFullTerminalIsResized(t *testing.T) {
	if testing.Short() || raceBuild {
		t.Skip("writes hundreds of megabytes")
	}
	p, big := livePool(t, Limits{}), ample(t)
	for _, k := range fullKinds {
		for _, size := range fullSizes {
			t.Run(fmt.Sprintf("%s at %dx%d", k.name, size[0], size[1]), func(t *testing.T) {
				s, err := p.New(size[0], size[1])
				if err != nil {
					t.Fatal(err)
				}
				defer s.Close()
				fill(t, s, k.pattern(), s.rows)
				r := twin(t, big, s)
				defer r.Close()
				t.Logf("%d bytes held, %d of the instance's %d; %d rows of scrollback", s.Memory(), s.m.memBytes(), s.p.eng.max, s.t.scrollbackRows())
				sameScreen(t, s, r, "full")
				for _, to := range [][2]uint16{{size[0] + 20, size[1] + 10}, {size[0] - 30, size[1] - 12}} {
					if err := s.Resize(to[0], to[1]); err != nil {
						t.Fatalf("a resize to %dx%d: %v", to[0], to[1], err)
					}
					if err := r.Resize(to[0], to[1]); err != nil {
						t.Fatal(err)
					}
					sameScreen(t, s, r, fmt.Sprintf("at %dx%d", to[0], to[1]))
					if m := s.Memory(); m > p.lim.Terminal {
						t.Errorf("at %dx%d the terminal holds %d bytes, over its limit of %d", to[0], to[1], m, p.lim.Terminal)
					}
					if s.t.scrollbackRows() == 0 {
						t.Errorf("at %dx%d no scrollback is left", to[0], to[1])
					}
				}
				if n := instances(p); n != 1 {
					t.Errorf("%d instances are open, the terminal has one", n)
				}
			})
		}
	}
}

// The same terminals while a full-screen program shows. The control: the
// snapshot holds the primary screen under the program's, every row of what
// it shows.
func TestAFullTerminalsSnapshotHoldsBothScreens(t *testing.T) {
	if testing.Short() || raceBuild {
		t.Skip("writes hundreds of megabytes")
	}
	p, big := livePool(t, Limits{}), ample(t)
	for _, k := range fullKinds {
		for _, size := range fullSizes {
			t.Run(fmt.Sprintf("%s at %dx%d", k.name, size[0], size[1]), func(t *testing.T) {
				s, err := p.New(size[0], size[1])
				if err != nil {
					t.Fatal(err)
				}
				defer s.Close()
				fill(t, s, k.pattern(), s.rows)
				s.Write([]byte("\x1b[?1049h\x1b[Hthe full-screen program\r"))
				r := twin(t, big, s)
				defer r.Close()
				snap := s.Snapshot()
				if want := r.Snapshot(); !bytes.Equal(snap, want) {
					t.Errorf("the snapshot, %d bytes, is not its twin's, %d bytes", len(snap), len(want))
				}
				if !bytes.Contains(snap, []byte("the full-screen program")) {
					t.Fatalf("the snapshot lacks the full-screen program's screen: %v %q", s.Fault(), tail(snap))
				}
				if m := s.Memory(); m > p.lim.Terminal {
					t.Errorf("the terminal holds %d bytes, over its limit of %d", m, p.lim.Terminal)
				}
				if n := instances(p); n != 1 {
					t.Errorf("%d instances are open, the terminal has one", n)
				}
			})
		}
	}
}

// The same terminals, their scrollback cut for room. The control: a cut
// that drops rows gives memory back, and one that cannot leaves every row.
func TestCuttingAFullTerminalGainsRoom(t *testing.T) {
	if testing.Short() || raceBuild {
		t.Skip("writes hundreds of megabytes")
	}
	p := livePool(t, Limits{})
	for _, k := range fullKinds {
		for _, size := range fullSizes {
			t.Run(fmt.Sprintf("%s at %dx%d", k.name, size[0], size[1]), func(t *testing.T) {
				s, err := p.New(size[0], size[1])
				if err != nil {
					t.Fatal(err)
				}
				defer s.Close()
				fill(t, s, k.pattern(), s.rows)
				s.mu.Lock()
				rows, held := s.t.scrollbackRows(), s.Memory()
				screen, scrollback := format(s.t, true), format(s.t, false)
				cut := s.shrink()
				after, now := s.t.scrollbackRows(), s.Memory()
				if v := format(s.t, true); !bytes.Equal(v, screen) {
					t.Errorf("the screen changed in the cut:\n%q\n%q", tail(v), tail(screen))
				}
				if h := format(s.t, false); !newest(h, scrollback) {
					t.Errorf("the scrollback after the cut, %d bytes, is not the newest of the %d before it", len(h), len(scrollback))
				}
				s.mu.Unlock()
				t.Logf("cut %v: %d rows in %d bytes, then %d rows in %d bytes", cut, rows, held, after, now)
				if after < rows && now >= held {
					t.Errorf("the cut dropped %d of %d rows and gave nothing back", rows-after, rows)
				}
				// A terminal whose share is mostly pieces of memory it no longer
				// uses gives them back with every row kept.
				if !cut || now >= held {
					t.Errorf("a full terminal gave nothing back")
				}
				if snap := s.Snapshot(); !bytes.Contains(snap, []byte(fmt.Sprintf("visible-%03d", s.rows-1))) {
					t.Errorf("the screen was lost in the cut: %v %q", s.Fault(), tail(snap))
				}
			})
		}
	}
}
