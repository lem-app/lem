// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"bytes"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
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
func format(t *term, visible bool, links ...bool) []byte {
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
	out := t.run(f, extraStyle|extraHyperlink, nil)
	if len(links) > 0 && !links[0] {
		out = noLinks(out)
	}
	return out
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

// noLinks is VT text without its links (OSC 8).
func noLinks(vt []byte) []byte {
	var out []byte
	for {
		i := bytes.Index(vt, []byte("\x1b]8;"))
		if i < 0 {
			return append(out, vt...)
		}
		out = append(out, vt[:i]...)
		end := bytes.Index(vt[i:], []byte("\x1b\\"))
		if end < 0 {
			return out
		}
		vt = vt[i+end+2:]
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
				// uses gives them back with every row kept; one whose screens
				// alone fill its pages has nothing to give and keeps its rows.
				if (!cut || now >= held) && after < rows {
					t.Errorf("a full terminal gave nothing back and lost rows")
				}
				if now > max(held, p.lim.Terminal) {
					t.Errorf("the cut left the terminal holding %d bytes", now)
				}
				if snap := s.Snapshot(); !bytes.Contains(snap, []byte(fmt.Sprintf("visible-%03d", s.rows-1))) {
					t.Errorf("the screen was lost in the cut: %v %q", s.Fault(), tail(snap))
				}
			})
		}
	}
}

// copies counts the terminals the pool writes out for a copy.
func copies(p *Pool) *int {
	n := 0
	p.planted = func(at string, _ *term) {
		if at == "copying" {
			n++
		}
	}
	return &n
}

// A full terminal is written out with room past its share, and a cut whose
// copy then fails has grown it. The planted fault: the library fails in the
// new instance, once and then every time. The control: a terminal is back
// under its share when the cut is done, if the move can be made at all;
// when it cannot, it is tried again no more than the backoff allows, and is
// back under once it can be.
func TestFailedCutLeavesNoTerminalOverItsShare(t *testing.T) {
	if testing.Short() || raceBuild {
		t.Skip("writes hundreds of megabytes")
	}
	p := livePool(t, Limits{})
	clock := time.Now()
	p.now = func() time.Time { return clock }
	for _, k := range fullKinds {
		t.Run(k.name, func(t *testing.T) {
			s, err := p.New(80, 24)
			if err != nil {
				t.Fatal(err)
			}
			defer s.Close()
			fill(t, s, k.pattern(), s.rows)
			own := p.own()

			plantAt(p, "rebuild", 1)
			s.mu.Lock()
			s.shrink()
			once := s.m.memBytes()
			s.mu.Unlock()
			if once > own {
				t.Errorf("after a cut whose copy failed once the instance holds %d bytes, over its share of %d", once, own)
			}

			// Every move fails: the terminal may stay over, and is not
			// copied again and again for it.
			s.Write([]byte("more\r\n"))
			plantAt(p, "rebuild", 1000)
			s.mu.Lock()
			start := time.Now()
			s.shrink()
			took := time.Since(start)
			over := s.m.memBytes()
			s.mu.Unlock()
			n := new(int)
			hits := plantAt(p, "rebuild", 1000)
			p.planted = func(at string, c *term) {
				if at == "copying" {
					*n++
				}
				if at == "rebuild" && *hits < 1000 {
					*hits++
					trapIn(c)
				}
			}
			for range 5 {
				s.Snapshot()
				s.Resize(80, 25)
				s.Resize(80, 24)
				s.mu.Lock()
				s.shrink()
				s.mu.Unlock()
			}
			t.Logf("a cut with every move failing: %v, %d bytes held after it; then %d copies in 5 rounds of a snapshot, two resizes and a cut", took, over, *n)
			if over > own && *n > 5*2*(resizeTries+1) {
				t.Errorf("a terminal that could not be moved was copied %d times", *n)
			}

			// The fault is gone and the backoff over: the next cut moves it.
			p.planted = nil
			clock = clock.Add(2 * time.Minute)
			s.mu.Lock()
			start = time.Now()
			s.shrink()
			took = time.Since(start)
			after := s.m.memBytes()
			s.mu.Unlock()
			t.Logf("then the cut that moved it: %v, %d bytes held", took, after)
			if after > own {
				t.Errorf("with the fault gone the instance holds %d bytes, over its share of %d", after, own)
			}
			if m := s.Memory(); m > p.lim.Terminal {
				t.Errorf("the terminal holds %d bytes, over its limit", m)
			}
		})
	}
}

// The planted case: the pool is full when a full terminal is cut, and the
// move that should follow fails. The control: the cut has not grown the
// terminal past its share.
func TestCutInAFullPoolDoesNotGrowTheTerminal(t *testing.T) {
	if testing.Short() || raceBuild {
		t.Skip("writes hundreds of megabytes")
	}
	lim := Limits{Terminal: 16 << 20, Machine: 64 << 20}
	p := livePool(t, lim)
	for _, k := range fullKinds {
		t.Run(k.name, func(t *testing.T) {
			s, err := p.New(80, 24)
			if err != nil {
				t.Fatal(err)
			}
			defer s.Close()
			fill(t, s, k.pattern(), s.rows)
			// All but room for a small copy is taken.
			held := lim.Machine - p.Memory() - lim.Terminal/4
			if !p.take(held) {
				t.Fatal("the pool could not be taken")
			}
			// And every move fails, so that what the cut grew stays.
			plantAt(p, "rebuild", 1000)
			s.mu.Lock()
			before := s.m.memBytes()
			s.shrink()
			after := s.m.memBytes()
			s.mu.Unlock()
			p.planted = nil
			p.give(held)
			t.Logf("%d bytes held before the cut, %d after", before, after)
			if after > max(before, p.own()) {
				t.Errorf("a cut in a full pool grew the terminal from %d to %d bytes", before, after)
			}
		})
	}
}

// A copy that holds more than the terminal's share is made again with less
// of the scrollback. The planted case: a terminal that keeps three times its
// share of scrollback, its limit then lowered. The control: it is moved
// under its share with the newest of its scrollback, its screen cell for
// cell as it was.
func TestMoveRetriesWithLessScrollback(t *testing.T) {
	if testing.Short() || raceBuild {
		t.Skip("writes hundreds of megabytes")
	}
	p := livePool(t, Limits{Terminal: 64 << 20, Machine: 1 << 30})
	s, err := p.New(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.mu.Lock()
	s.t.setScrollback(40 << 20)
	s.mu.Unlock()
	flood(t, s, floods[0].pattern(), 64<<20, p.lim.Terminal, nil)
	s.mu.Lock()
	defer s.mu.Unlock()
	screen, text := format(s.t, true), format(s.t, false)
	// From here the terminal's share is 15 MiB.
	p.lim.Terminal = 16 << 20
	p.eng.share = p.own()
	was := s.m.memBytes()
	n := copies(p)
	s.guard(s.rebuild)
	t.Logf("%d bytes held, then %d, in %d copies", was, s.m.memBytes(), *n)
	if *n != 2 || s.m.memBytes() > p.own() {
		t.Fatalf("%d copies, %d bytes held after the move, the share %d", *n, s.m.memBytes(), p.own())
	}
	if got := format(s.t, true); !bytes.Equal(got, screen) {
		t.Error("the screen changed in the move")
	}
	if got := format(s.t, false); !newest(got, text) || len(got) >= len(text) {
		t.Errorf("the text kept, %d bytes, is not the newest part of the %d there were", len(got), len(text))
	}
}

// Terminals copied at once, as when a window with many of them is resized
// while viewers attach and the pool cuts for room. The control: every one
// ends under its limit and the pool under its own, with no instance left
// over and no copy waiting for ever.
func TestFullTerminalsCopiedAtOnce(t *testing.T) {
	if testing.Short() || raceBuild {
		t.Skip("writes hundreds of megabytes")
	}
	lim := Limits{Terminal: 16 << 20, Machine: 160 << 20}
	p := livePool(t, lim)
	var all []*Screen
	for _, k := range fullKinds {
		s, err := p.New(80, 24)
		if err != nil {
			t.Fatal(err)
		}
		defer s.Close()
		fill(t, s, k.pattern(), s.rows)
		s.Write([]byte("\x1b[?1049hfull screen\r"))
		all = append(all, s)
	}
	done := make(chan struct{})
	var wg sync.WaitGroup
	for i, s := range all {
		wg.Add(3)
		go func() {
			defer wg.Done()
			for range 3 {
				s.Snapshot()
			}
		}()
		go func() {
			defer wg.Done()
			for r := range 3 {
				s.Resize(uint16(80+10*r), uint16(24+i))
			}
		}()
		go func() {
			defer wg.Done()
			for range 3 {
				p.fit(nil, lim.Machine)
			}
		}()
	}
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Minute):
		t.Fatal("the copies did not end")
	}
	for i, s := range all {
		// A terminal of links may have begun again (linked); none ends.
		if m := s.Memory(); m > lim.Terminal || s.Fault() != nil && (fullKinds[i].name != floods[3].name || !errors.Is(s.Fault(), ErrRestarted)) {
			t.Errorf("terminal %d holds %d bytes, fault %v", i, m, s.Fault())
		}
	}
	if m := p.Memory(); m > lim.Machine {
		t.Errorf("the pool holds %d bytes, over its limit of %d", m, lim.Machine)
	}
	if n := instances(p); n != int64(len(all)) {
		t.Errorf("%d instances are open for %d terminals", n, len(all))
	}
}

// A cut drops the oldest rows of a full terminal. The control: the cursor
// the program saved on the primary screen and its scroll region are where
// they were on the screen, to the library and in the snapshot.
func TestSavedCursorAndRegionAfterACut(t *testing.T) {
	if testing.Short() || raceBuild {
		t.Skip("writes hundreds of megabytes")
	}
	p := livePool(t, Limits{})
	for _, k := range fullKinds {
		t.Run(k.name, func(t *testing.T) {
			s, err := p.New(80, 24)
			if err != nil {
				t.Fatal(err)
			}
			defer s.Close()
			fill(t, s, k.pattern(), s.rows)
			s.Write([]byte("\x1b[7;5H\x1b7\x1b[5;20r\x1b[24;1H"))
			s.Effects()
			s.mu.Lock()
			rows := s.t.scrollbackRows()
			cut := s.shrink()
			after := s.t.scrollbackRows()
			s.mu.Unlock()
			if !cut || after >= rows {
				t.Skipf("no rows were dropped: %d then %d", rows, after)
			}
			if snap := s.Snapshot(); !bytes.Contains(snap, []byte("\x1b[7;5H"+plainPen)) {
				t.Errorf("the snapshot does not save the cursor at row 7, column 5")
			}
			s.Write([]byte("\x1bP$qr\x1b\\\x1b8\x1b[6n"))
			if got := string(s.Effects().Reply); got != "\x1bP1$r5;20r\x1b\\\x1b[7;5R" {
				t.Errorf("after the cut the region and the restored cursor are %q", got)
			}
		})
	}
}

// A small terminal that output has filled, copied, cut and resized from
// several goroutines at once: what the race detector can watch, where the
// larger cases are too slow under it.
func TestASmallFullTerminalAtOnce(t *testing.T) {
	lim := Limits{Terminal: leastTerminal, Machine: 64 << 20}
	p := livePool(t, lim)
	var all []*Screen
	for _, f := range []int{2, 5} {
		s, err := p.New(80, 24)
		if err != nil {
			t.Fatal(err)
		}
		defer s.Close()
		flood(t, s, floods[f].pattern(), 6<<20, lim.Terminal, nil)
		s.Write([]byte("\x1b[?1049hfull screen\r"))
		all = append(all, s)
	}
	var wg sync.WaitGroup
	for i, s := range all {
		wg.Add(4)
		go func() {
			defer wg.Done()
			for range 2 {
				s.Snapshot()
			}
		}()
		go func() {
			defer wg.Done()
			for r := range 2 {
				s.Resize(uint16(70+10*r), uint16(20+i))
			}
		}()
		go func() {
			defer wg.Done()
			flood(t, s, floods[5].pattern(), 1<<20, lim.Terminal, nil)
		}()
		go func() {
			defer wg.Done()
			p.fit(nil, lim.Machine)
		}()
	}
	wg.Wait()
	for i, s := range all {
		if m := s.Memory(); m > lim.Terminal {
			t.Errorf("terminal %d holds %d bytes, over its limit", i, m)
		}
	}
	if n := instances(p); n != int64(len(all)) {
		t.Errorf("%d instances are open for %d terminals", n, len(all))
	}
}

// neverWrong compares s with r, written the same with memory to spare:
// unless s says it was begun again, its screen is r's, cell by cell.
func neverWrong(t *testing.T, s, r *Screen, when string) {
	t.Helper()
	s.Write([]byte{can})
	r.Write([]byte{can})
	if errors.Is(s.Fault(), ErrRestarted) {
		return
	}
	s.mu.Lock()
	sv := format(s.t, true)
	s.mu.Unlock()
	r.mu.Lock()
	rv := format(r.t, true)
	r.mu.Unlock()
	if !bytes.Equal(sv, rv) {
		t.Fatalf("%s: the library was refused memory, and the screen kept is not the one drawn, with no word of it:\n%q\n%q", when, tail(sv), tail(rv))
	}
}

// The planted fault: the system opens no more of a terminal's instance in
// the middle of its output. The control: the screen kept is never one the
// program did not draw; the terminal begins again and says so.
func TestARefusalIsNeverAWrongScreen(t *testing.T) {
	if !mapped {
		t.Skip("instances' memory is the collector's on this system")
	}
	p, big := livePool(t, Limits{}), ample(t)
	s, err := p.New(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	r, err := big.New(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	r.mu.Lock()
	r.t.setScrollback(s.budget)
	r.mu.Unlock()
	text := logLines(200)
	s.Write(text)
	r.Write(text)
	s.mu.Lock()
	s.m.mem.dry = s.m.memBytes() + 64<<10
	s.mu.Unlock()
	for i := range 60 {
		s.Write(text)
		r.Write(text)
		neverWrong(t, s, r, fmt.Sprintf("after %d writes", i))
	}
	if !errors.Is(s.Fault(), ErrRestarted) {
		t.Fatal("the instance was never refused: the test shows nothing")
	}
}

// The runtime refuses growth past its own page limit without asking the
// instance's memory. The planted case: the library asks for more than an
// instance may ever hold, at once. The control: the refusal is seen.
func TestGrowthPastTheRuntimesLimitIsSeen(t *testing.T) {
	p := livePool(t, Limits{Terminal: leastTerminal})
	s, err := p.New(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.mu.Lock()
	defer s.mu.Unlock()
	mem := s.m.mem
	mem.open, mem.denied = true, false
	for _, n := range []uint64{mem.max, mem.max - mem.held.Load() + pageSize, 64 << 20} {
		mem.denied = false
		if ptr := s.m.call("ghostty_wasm_alloc", uint32(n)); ptr != 0 {
			t.Fatalf("%d bytes were given an instance that may hold %d", n, mem.max)
		}
		if !mem.denied {
			t.Errorf("an allocation of %d bytes was refused and the instance's memory was not told", n)
		}
	}
}

// A rest is a second, then twice as long each time in a row, up to restMax;
// it ends when somebody writes, attaches or resizes after its time is up.
func TestARestsLengthAndEnd(t *testing.T) {
	p := livePool(t, Limits{})
	now := time.Unix(1000, 0)
	p.now = func() time.Time { return now }
	s, err := p.New(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	fail := func() {
		s.mu.Lock()
		s.guard(func() { trapIn(s.t) })
		s.mu.Unlock()
	}
	ends := []func(){
		func() { s.Write([]byte("x")) },
		func() { s.Snapshot() },
		func() { s.Resize(81, 24) },
		func() { s.Resize(80, 24) },
	}
	for round := range 12 {
		for range restartsMax + 1 {
			fail()
		}
		if !s.resting {
			t.Fatalf("round %d: not resting after %d failures: %v", round, restartsMax+1, s.Fault())
		}
		want := min(time.Second<<round, restMax)
		if got := s.restUntil.Sub(now); got != want {
			t.Fatalf("round %d: a rest of %v, want %v", round, got, want)
		}
		end := ends[round%len(ends)]
		now = s.restUntil.Add(-time.Millisecond)
		end()
		if !s.resting {
			t.Fatalf("round %d: the rest ended before its time", round)
		}
		now = s.restUntil
		end()
		if s.resting || s.t == nil {
			t.Fatalf("round %d: the rest did not end at its time", round)
		}
	}
	if restMax > 10*time.Minute {
		t.Errorf("a rest may last %v", restMax)
	}
}

// Resting with no instance to be had: a snapshot is an empty screen at the
// size asked for, made at once each time and never left out; and once there
// is one, the screen is kept again at that size.
func TestARestWithNoInstance(t *testing.T) {
	p := livePool(t, Limits{})
	now := time.Unix(1000, 0)
	p.now = func() time.Time { return now }
	s, err := p.New(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.Write([]byte("before\r\n"))
	plantAt(p, "start", 1000)
	s.mu.Lock()
	s.guard(func() { trapIn(s.t) })
	s.mu.Unlock()
	if !s.resting || s.t != nil {
		t.Fatalf("resting %v with an instance %v", s.resting, s.t != nil)
	}
	for range 3 {
		snap := s.Snapshot()
		if snap == nil || bytes.Contains(snap, []byte("before")) || !bytes.Contains(snap, []byte("\x1b[2J")) {
			t.Fatalf("a resting terminal's snapshot is %q", snap)
		}
	}
	if err := s.Resize(100, 30); err != nil {
		t.Fatalf("a resting terminal's resize: %v", err)
	}
	p.planted = nil
	now = now.Add(restMax)
	s.Snapshot()
	if s.resting || s.t == nil {
		t.Fatalf("once an instance could be had: %v", s.Fault())
	}
	if got := sizeOf(s); got != "\x1b[30;100R" {
		t.Errorf("the screen kept again is %q", got)
	}
}

// linksFull finds a page whose links take all the room a page has for them,
// and only such a page; a terminal with one is not moved for output.
func TestAPageFullOfLinks(t *testing.T) {
	p := livePool(t, Limits{Terminal: 64 << 20, Machine: 1 << 30})
	for _, c := range []struct {
		name    string
		pattern []byte
		full    bool
	}{
		{"lines of a log", logLines(2000), false},
		{"a link a line", func() []byte {
			var b bytes.Buffer
			for i := range 2000 {
				fmt.Fprintf(&b, "\x1b]8;;https://x.test/%d\x1b\\file-%d\x1b]8;;\x1b\\\r\n", i, i)
			}
			return b.Bytes()
		}(), false},
		{"a link of its own for every cell", floods[3].pattern(), true},
	} {
		t.Run(c.name, func(t *testing.T) {
			s, err := p.New(80, 24)
			if err != nil {
				t.Fatal(err)
			}
			defer s.Close()
			s.Write(c.pattern)
			s.Write([]byte{can})
			s.mu.Lock()
			defer s.mu.Unlock()
			m, err := s.m.e.machine()
			if err != nil {
				t.Fatal(err)
			}
			defer m.close()
			_, ok := s.t.copyInTurn(m, nil, true, true)
			if s.t.fullLinks != c.full || ok == c.full {
				t.Errorf("a page full of links: %v, copied %v; want %v", s.t.fullLinks, ok, c.full)
			}
		})
	}
	if linksFull(nil) || linksFull(make([]byte, 9)) || linksFull(append(make([]byte, 10), 3, 0, 0xff, 0xff, 0xff, 0xff)) {
		t.Error("linksFull read past what it was given")
	}
}
