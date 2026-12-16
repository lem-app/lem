// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"fmt"
	"hash"
	"strings"
	"testing"
	"time"
)

// The size a terminal's output is read in.
const readSize = 32 << 10

// flood writes total bytes of a repeating pattern, a read at a time, and
// after each write holds the screen to limit. What was handed on has to be
// what went in, to the byte.
func flood(t *testing.T, s *Screen, pattern []byte, total int, limit uint64, also func()) (peak uint64) {
	t.Helper()
	in, out := sha256.New(), sha256.New()
	n := 0
	buf := make([]byte, 0, readSize)
	for at := 0; n < total; {
		buf = buf[:0]
		for len(buf) < readSize {
			k := copy(buf[len(buf):readSize], pattern[at:])
			buf = buf[:len(buf)+k]
			at = (at + k) % len(pattern)
		}
		n += len(buf)
		in.Write(buf)
		handed, _ := s.Write(buf)
		out.Write(handed)
		m := s.Memory()
		peak = max(peak, m)
		if m > limit {
			t.Fatalf("after %d bytes the screen holds %d bytes, over its limit of %d", n, m, limit)
		}
		if also != nil {
			also()
		}
	}
	// A character or a string's first bytes may be held; this ends them.
	end := []byte("\x18\r\n")
	in.Write(end)
	handed, _ := s.Write(end)
	out.Write(handed)
	same(t, in, out)
	return peak
}

func same(t *testing.T, in, out hash.Hash) {
	t.Helper()
	if !bytes.Equal(in.Sum(nil), out.Sum(nil)) {
		t.Fatal("what was handed on is not what was written: bytes were dropped or changed")
	}
}

var floods = []struct {
	name    string
	pattern func() []byte
	total   int
}{
	{"lines", func() []byte {
		var b strings.Builder
		for i := 0; i < 5000; i++ {
			fmt.Fprintf(&b, "\x1b[3%dmline %06d\x1b[0m of a build log that runs on and on, past any window\r\n", i%8, i)
		}
		return []byte(b.String())
	}, 40 << 20},
	{"one line without an end", func() []byte { return []byte("0123456789abcdef") }, 24 << 20},
	{"a colour of its own for every cell", func() []byte {
		var b strings.Builder
		for i := 0; i < 40000; i++ {
			fmt.Fprintf(&b, "\x1b[38;2;%d;%d;%d;48;2;%d;%d;%dmX", i%256, i/256%256, i%7, i%5, i%251, i%241)
		}
		return []byte(b.String())
	}, 32 << 20},
	{"a link of its own for every cell", func() []byte {
		var b strings.Builder
		for i := 0; i < 40000; i++ {
			fmt.Fprintf(&b, "\x1b]8;id=%d;http://example.test/%d/%s\x1b\\X", i, i, strings.Repeat("p", i%200))
		}
		return []byte(b.String())
	}, 32 << 20},
	{"marks piled on one character", func() []byte {
		return []byte("e" + strings.Repeat("́", 4000) + "\r\n")
	}, 8 << 20},
	{"wide characters and emoji", func() []byte {
		return []byte(strings.Repeat("你好🎉👨‍👩‍👧‍👦🇨🇦", 200) + "\r\n")
	}, 24 << 20},
	{"a title that never ends", func() []byte { return []byte("\x1b]0;" + strings.Repeat("t", 1<<20)) }, 24 << 20},
	{"a device control string that never ends", func() []byte { return []byte("\x1bP" + strings.Repeat("d", 1<<20)) }, 24 << 20},
	{"an image sent in pieces", func() []byte {
		return []byte("\x1b_Ga=T,f=32,s=4096,v=4096,m=1;" + strings.Repeat("A", 4096) + "\x1b\\")
	}, 24 << 20},
	{"the alternate screen, scrolled", func() []byte {
		return []byte("\x1b[?1049h" + strings.Repeat("a full-screen program scrolls its own screen\r\n", 2000))
	}, 24 << 20},
	{"saved and restored again and again", func() []byte {
		return []byte(strings.Repeat("\x1b7\x1b[5;5H\x1b[31mx\x1b8\x1b[s\x1b[u\x1b[?1049h\x1b[?1049l\x1b]0;t\x07\x1b]7501;state=working\x07y\r\n", 500))
	}, 8 << 20},
}

// The planted attack: output without end, of every kind that makes a
// terminal keep something. The control: the screen never holds more than a
// terminal's limit, and every byte is handed on.
func TestOutputFloodStaysUnderTheLimit(t *testing.T) {
	if testing.Short() || raceBuild {
		t.Skip("writes hundreds of megabytes")
	}
	p := NewPool(Limits{})
	defer p.Close()
	for _, f := range floods {
		t.Run(f.name, func(t *testing.T) {
			s, err := p.New(120, 40)
			if err != nil {
				t.Fatal(err)
			}
			defer s.Close()
			peak := flood(t, s, f.pattern(), f.total, p.lim.Terminal, func() { s.Effects() })
			// Pages that hold all the links a page may are not moved for
			// output (linked): such a terminal begins again, and says so,
			// where its share is full.
			if n := s.Faults(); n != 0 && (f.name != floods[3].name || !errors.Is(s.Fault(), ErrRestarted)) {
				t.Errorf("the library failed %d times: %v", n, s.Fault())
			}
			rows, size := s.t.scrollbackRows(), len(s.Snapshot())
			// The terminal still works.
			s.Write([]byte("\x1bc\x1b[2Jthe end of the flood\r\n"))
			if snap := s.Snapshot(); !bytes.Contains(snap, []byte("the end of the flood")) {
				t.Errorf("the snapshot after the flood lacks what was written last: %d bytes", len(snap))
			}
			t.Logf("%d MiB written, peak %.1f MiB, %d rows of scrollback kept, snapshot %d B", f.total>>20, float64(peak)/(1<<20), rows, size)
		})
	}
}

// The planted attack: more terminals than the machine's limit has room for,
// each with a long scrollback. The control: together they never hold more
// than the limit; the scrollback of those written to longest ago is cut
// first; when cutting gives no more room a new terminal is refused; and no
// terminal drops a byte.
func TestTerminalFloodStaysUnderTheLimit(t *testing.T) {
	if testing.Short() || raceBuild {
		t.Skip("writes hundreds of megabytes")
	}
	lim := Limits{Terminal: 16 << 20, Machine: 64 << 20}
	p := NewPool(lim)
	defer p.Close()
	pattern := floods[0].pattern()
	var all []*Screen
	var refused error
	idleFirst := false
	for len(all) < 400 {
		s, err := p.New(120, 40)
		if err != nil {
			refused = err
			break
		}
		all = append(all, s)
		flood(t, s, pattern, 5<<20, lim.Terminal, func() {
			if m := p.Memory(); m > lim.Machine {
				t.Fatalf("with %d terminals the machine holds %d bytes, over its limit of %d", len(all), m, lim.Machine)
			}
		})
		// Once cutting has begun, it is the idle that have been cut.
		if old, cur := all[0].t.scrollbackRows(), s.t.scrollbackRows(); old > cur {
			t.Fatalf("with %d terminals the one written to longest ago keeps %d rows and the one being written to %d", len(all), old, cur)
		} else if old < cur {
			idleFirst = true
		}
	}
	if !errors.Is(refused, ErrFull) {
		t.Fatalf("%d terminals were made and the next was not refused: %v", len(all), refused)
	}
	first, last := all[0], all[len(all)-1]
	t.Logf("%d terminals in %d MiB; the first keeps %d rows of scrollback, the last %d", len(all), p.Memory()>>20, first.t.scrollbackRows(), last.t.scrollbackRows())
	if len(all) < 8 {
		t.Errorf("only %d terminals fit: idle ones were not cut to make room", len(all))
	}
	if !idleFirst {
		t.Errorf("at no time did the terminal written to longest ago keep fewer rows than the one being written to")
	}
	for i, s := range all {
		s.Write([]byte("\r\nstill here\r\n"))
		if s.Faults() != 0 || !bytes.Contains(s.Snapshot(), []byte("still here")) {
			t.Fatalf("terminal %d did not survive the cuts", i)
		}
	}
	// Room given back is room for a new one.
	for _, s := range all[:len(all)/2] {
		s.Close()
	}
	s, err := p.New(120, 40)
	if err != nil {
		t.Fatalf("after closing half: %v", err)
	}
	s.Close()
}

// Moving a terminal to a new instance, as a cut does, changes nothing a
// reader or the program can see.
func TestRebuildKeepsTheTerminal(t *testing.T) {
	const state = "\x1b]0;a title\x07\x1b[?1h\x1b=\x1b[?2004h\x1b[?1002h\x1b[?1006h" +
		"\x1b[3g\x1b[1;9H\x1bH\x1b[5;20r\x1b[?6h\x1b[3;10H\x1b[4h\x1b(0lqk\x1b)0\x1b[4 q" +
		"\x1b[7;40H\x1b[35m\x1b7\x1b[39m\x1b[?25l\x1b[9;30H"
	for _, alt := range []string{"", "\x1b[?1049h\x1b[2;2Hon the alternate screen\x1b[3;3H\x1b[32m\x1b7"} {
		a, b := newScreen(t, 80, 24), newScreen(t, 80, 24)
		for _, s := range []*Screen{a, b} {
			for i := 0; i < 300; i++ {
				fmt.Fprintf(writer{s}, "\x1b[3%dmrow %d\x1b[0m\r\n", i%8, i)
			}
			s.Write([]byte(state + alt + "\x1b[c"))
		}
		a.mu.Lock()
		was := a.m
		a.guard(a.rebuild)
		moved := a.m != was
		a.mu.Unlock()
		if !moved {
			t.Fatal("the terminal was not moved")
		}
		if x, y := a.Snapshot(), b.Snapshot(); !bytes.Equal(x, y) {
			t.Fatalf("the snapshot changed with the move:\n%q\n%q", x, y)
		}
		if x, y := a.Effects().Reply, b.Effects().Reply; len(x) == 0 || !bytes.Equal(x, y) {
			t.Fatalf("answers not yet taken: %q after the move, %q without", x, y)
		}
		// What the library alone knows: the cursor it saved, on each screen.
		const after = "\x1b8restored\x1b[6n\x1b[?1049l\x1b8restored again\x1b[6n"
		a.Write([]byte(after))
		b.Write([]byte(after))
		if x, y := a.Effects().Reply, b.Effects().Reply; len(x) == 0 || !bytes.Equal(x, y) {
			t.Fatalf("the cursor after a restore: %q after the move, %q without", x, y)
		}
		if x, y := a.Snapshot(), b.Snapshot(); !bytes.Equal(x, y) {
			t.Fatalf("the snapshot after more output differs with the move:\n%q\n%q", x, y)
		}
		if a.Faults() != 0 || a.t.scrollbackBytes() == 0 {
			t.Fatalf("faults %d, %d bytes of scrollback", a.Faults(), a.t.scrollbackBytes())
		}
	}
}

type writer struct{ s *Screen }

func (w writer) Write(p []byte) (int, error) { w.s.Write(p); return len(p), nil }

// The planted fault: the module traps, on a read outside its memory, in the
// middle of one terminal's output. That terminal goes on with an empty
// screen and says so; every byte is still handed on, with its clipboard
// strings taken out; no panic leaves the package; and the terminals beside
// it, which share the compiled module and nothing else, are as they were.
func TestLibraryFailureIsOneTerminalsAlone(t *testing.T) {
	p := NewPool(Limits{})
	defer p.Close()
	a, err := p.New(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	b, err := p.New(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	b.Write([]byte("the terminal beside it\r\n"))
	before := b.Snapshot()

	a.Write([]byte("\x1b]2;a title\x07before \x1b[31"))
	a.Effects()
	a.mu.Lock()
	trapped := ""
	a.guard(func() {
		defer func() {
			r := recover()
			trapped = fmt.Sprint(r)
			panic(r)
		}()
		a.m.call("ghostty_terminal_vt_write", a.t.h, 0xfffffff0, 64)
	})
	a.mu.Unlock()
	if !strings.Contains(trapped, "out of bounds") {
		t.Fatalf("the module did not trap: %q", trapped)
	}
	if err := a.Fault(); !errors.Is(err, ErrRestarted) {
		t.Fatalf("after a trap the terminal's fault is %v", err)
	}
	out, ground := a.Write([]byte("mred\x1b[0m \x1b]52;c;QUJD\x07after\r\n"))
	if string(out) != "mred\x1b[0m \x1b\x18after\r\n" || ground != uint64(len("\x1b]2;a title\x07before \x1b[31")+len(out)) {
		t.Fatalf("after the trap %q was handed on, between sequences at %d", out, ground)
	}
	a.Write([]byte("and on\r\n"))
	e := a.Effects()
	if len(e.Clipboard) != 1 || e.Title == nil || *e.Title != "" {
		t.Errorf("effects after the trap: %d clipboard writes, title %v", len(e.Clipboard), e.Title)
	}
	// The sequence the failure fell in the middle of ended after it: the new
	// screen has none of it, not its end as text.
	if snap := a.Snapshot(); a.Faults() != 1 || !bytes.Contains(snap, []byte("and on")) || !bytes.Contains(snap, []byte("red")) ||
		bytes.Contains(snap, []byte("before")) || bytes.Contains(snap, []byte("mred")) {
		t.Fatalf("faults %d, snapshot %q", a.Faults(), snap)
	}
	if after := b.Snapshot(); b.Fault() != nil || !bytes.Equal(before, after) {
		t.Fatalf("the terminal beside it: fault %v, snapshot %q", b.Fault(), after)
	}
	c, err := p.New(80, 24)
	if err != nil {
		t.Fatalf("a new terminal after the trap: %v", err)
	}
	c.Write([]byte("a new one\r\n"))
	if !bytes.Contains(c.Snapshot(), []byte("a new one")) {
		t.Fatal("a new terminal after the trap draws nothing")
	}
}

// A failure of the package's own code ends the terminal it happened in,
// without a panic: it hands on nothing more, since nothing would vouch for
// what it handed on.
func TestOwnFailureEndsTheTerminal(t *testing.T) {
	s := newScreen(t, 80, 24)
	s.Write([]byte("before\r\n"))
	// A stream in a state it cannot be in.
	s.mu.Lock()
	s.st.st = 200
	s.mu.Unlock()
	out, _ := s.Write([]byte("\x1b]52;c;QUJD\x07after"))
	if out != nil || !errors.Is(s.Fault(), ErrEnded) {
		t.Fatalf("handed on %q, fault %v", out, s.Fault())
	}
	if out, _ := s.Write([]byte("more")); out != nil {
		t.Fatalf("an ended terminal handed on %q", out)
	}
	if snap := s.Snapshot(); snap != nil {
		t.Fatalf("an ended terminal gave the snapshot %q", snap)
	}
	if err := s.Resize(90, 30); !errors.Is(err, ErrEnded) {
		t.Fatalf("an ended terminal resized: %v", err)
	}
	s.Effects()
	s.Close()
}

// A terminal too small for what is asked of it runs out of memory inside
// the module. Whatever the library does then, nothing leaves the package but
// the bytes, all of them.
func TestOutOfMemoryInTheModule(t *testing.T) {
	if testing.Short() || raceBuild {
		t.Skip("writes tens of megabytes")
	}
	p := NewPool(Limits{Terminal: leastTerminal})
	defer p.Close()
	for _, f := range floods[:6] {
		// The largest screen the least limit takes.
		s, err := p.New(240, 100)
		if err != nil {
			t.Fatal(err)
		}
		flood(t, s, f.pattern(), 8<<20, p.lim.Terminal, func() { s.Effects() })
		s.Write([]byte("\x1bc\x1b[2Jthe end\r\n"))
		if !bytes.Contains(s.Snapshot(), []byte("the end")) {
			t.Errorf("%s: the terminal does not draw after the flood", f.name)
		}
		t.Logf("%s: %d failures of the library, fault %v", f.name, s.Faults(), s.Fault())
		s.Close()
	}
}

func TestSizes(t *testing.T) {
	p := NewPool(Limits{})
	defer p.Close()
	if _, err := p.New(2000, 2000); !errors.Is(err, ErrSize) {
		t.Errorf("a screen of 2000 by 2000: %v, want %v", err, ErrSize)
	}
	s, err := p.New(500, 200)
	if err != nil {
		t.Fatal(err)
	}
	// What a terminal of its own instance costs, for the record.
	t0 := time.Now()
	x, err := p.New(120, 40)
	if err != nil {
		t.Fatal(err)
	}
	made := time.Since(t0)
	x.Write([]byte("\x1b[?1049hfull screen\r\n"))
	t0 = time.Now()
	x.Snapshot()
	t.Logf("a terminal: made in %v, %d bytes before any output; a snapshot with the alternate screen showing in %v", made, x.Memory(), time.Since(t0))
	x.Close()
	if err := s.Resize(2000, 2000); !errors.Is(err, ErrSize) {
		t.Errorf("a resize to 2000 by 2000: %v, want %v", err, ErrSize)
	}
	if err := s.Resize(40, 10); err != nil {
		t.Fatal(err)
	}
	s.Write([]byte("\x1b[?1049h\x1b[?1049l"))
	if s.Memory() > p.lim.Terminal {
		t.Errorf("%d bytes held", s.Memory())
	}
	s.Close()
	if out, _ := s.Write([]byte("x")); out != nil {
		t.Errorf("a closed screen handed on %q", out)
	}
	if err := s.Resize(80, 24); !errors.Is(err, ErrClosed) {
		t.Errorf("a closed screen resized: %v", err)
	}
	if s.Memory() != 0 || p.Memory() != 0 {
		t.Errorf("a closed screen holds %d bytes, the pool %d", s.Memory(), p.Memory())
	}
}
