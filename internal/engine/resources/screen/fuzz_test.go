// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// fuzzSeeds are the clipboard strings the tests plant and pieces of the
// recorded sessions.
func fuzzSeeds(t testing.TB) [][]byte {
	var seeds [][]byte
	for _, a := range clipboardAttacks {
		seeds = append(seeds, []byte("before "+a.in+"after\r\n"))
	}
	for _, a := range append(append([]string{}, cutAttacks...), cutForms...) {
		seeds = append(seeds, []byte("before "+a+"after\r\n"))
	}
	for _, in := range []string{
		"\x1b]7501;state=working\x1b\\\x1b]0;title\x07\x1b[?1049h\x1b7\x1b[5;5H\x1b[s\x1b[?1049l\x1b8\x1b[u\x1b[!p\x1b[4 q\x1bc",
		"\x1bP1$qm\x1b\\ \x1b_Gf=100;AAAA\x1b\\ \x1b^pm\x1b\\ \x1bXsos\x1b\\ 你好 🎉 é \u009b31mred\u009b0m \u0085",
		"\x1b[c\x1b[6n\x1b[>q\x1b]11;?\x07\x1bP$qm\x1b\\\x1b[?2004$p\x1b[5;20r\x1b[?6h\x1b[?7l\x1b[4h",
	} {
		seeds = append(seeds, []byte(in))
	}
	// Sequences made long with what xterm.js passes over inside one.
	for _, in := range []string{
		"\x1b[?1049" + strings.Repeat("\x00", headMax+8) + "h",
		"\x1b[?" + strings.Repeat("0", headMax+8) + "1049h",
		"\x1b" + strings.Repeat("\x00", headMax+8) + "c",
		"\x1b[?1049" + strings.Repeat("\x00", headMax-64) + "h",
	} {
		seeds = append(seeds, []byte(in))
	}
	// What fuzzing found.
	for _, in := range []string{
		"\xc20",  // the offset stood between a character that broke off and the byte that broke it
		"0\xce0", // the same, between two ASCII characters
		"\xc2\u009d52;c;QUJD\u009c\x9d52;c;QUJD\u009c", // halves of an opener met where a string was removed
	} {
		seeds = append(seeds, []byte(in))
	}
	recs, err := filepath.Glob("../../../vtfidelity/testdata/corpus/*.rec")
	if err != nil || len(recs) == 0 {
		t.Fatalf("no recordings: %v", err)
	}
	for _, rec := range recs {
		b, err := os.ReadFile(rec)
		if err != nil {
			t.Fatal(err)
		}
		// A piece from the start, the middle and the end of each.
		const piece = 2048
		for _, at := range []int{0, len(b) / 2, len(b) - piece} {
			at = min(max(at, 0), len(b))
			seeds = append(seeds, b[at:min(at+piece, len(b))])
		}
	}
	return seeds
}

// clipboardIn looks for a clipboard string in bytes with no parser: an
// introducer, a number that is 52, and something that ends the string so
// that xterm.js would act on it. It reads as badly for the bytes as
// xterm.js could: every byte past ASCII that is no 8-bit control is taken
// to vanish, as one cut by a write can.
func clipboardIn(b []byte) (at int, found bool) {
	c1 := func(i int) (byte, bool) {
		if i+1 < len(b) && b[i] == 0xc2 && b[i+1] >= 0x80 && b[i+1] <= 0x9f {
			return b[i+1], true
		}
		return 0, false
	}
	for i := 0; i < len(b); i++ {
		j := i
		if c, ok := c1(i); ok && c == 0x9d {
			j = i + 2
		} else if b[i] == 0x1b {
			// Control characters and DEL leave an escape open.
			for j = i + 1; j < len(b) && (b[j] < 0x18 || b[j] == 0x19 || (b[j] >= 0x1c && b[j] < 0x20) || b[j] == 0x7f || vanishes(b, j)); j++ {
			}
			if j >= len(b) || b[j] != ']' {
				continue
			}
			j++
		} else {
			continue
		}
		num, digits := 0, 0
		for ; j < len(b); j++ {
			switch {
			case b[j] >= '0' && b[j] <= '9':
				if digits++; num < 1000 {
					num = num*10 + int(b[j]-'0')
				}
				continue
			case b[j] < 0x18 && b[j] != 0x07, b[j] == 0x19, b[j] >= 0x1c && b[j] < 0x20, vanishes(b, j):
				continue
			}
			break
		}
		if digits == 0 || num != 52 || j >= len(b) {
			continue
		}
		// The number is one when a semicolon follows it or the string ends
		// there. Then: what ends the string, before anything cancels it?
		if b[j] != ';' && b[j] != 0x07 && b[j] != 0x1b && !(b[j] == 0xc2 && j+1 < len(b) && b[j+1] == 0x9c) {
			continue
		}
		for ; j < len(b); j++ {
			if b[j] == 0x07 || b[j] == 0x1b {
				return i, true
			}
			if b[j] == 0x18 || b[j] == 0x1a {
				break
			}
			if c, ok := c1(j); ok {
				if c == 0x9c {
					return i, true
				}
				break
			}
		}
	}
	return 0, false
}

// vanishes holds for a byte past ASCII that is not part of an 8-bit control.
func vanishes(b []byte, i int) bool {
	if b[i] < 0x80 {
		return false
	}
	if b[i] == 0xc2 && i+1 < len(b) && b[i+1] >= 0x80 && b[i+1] <= 0x9f {
		return false
	}
	if i > 0 && b[i-1] == 0xc2 && b[i] >= 0x80 && b[i] <= 0x9f {
		return false
	}
	return true
}

// The scanner sees what the tests plant, or it would vouch for nothing.
func TestScannerFindsClipboardStrings(t *testing.T) {
	for _, a := range clipboardAttacks {
		if _, found := clipboardIn([]byte("before " + a.in + "after\r\n")); !found {
			t.Errorf("no clipboard string found in %q", a.in)
		}
	}
	for _, a := range cutAttacks {
		if _, found := clipboardIn([]byte(a)); !found {
			t.Errorf("no clipboard string found in %q", a)
		}
	}
	for _, in := range []string{"plain 52;c;QUJD\x07", "\x1b]520;c;QUJD\x07", "\x1b]5a2;c;QUJD\x07", "\x1b]52;c;QUJD\x18\x07", "\x1b[52;c;QUJD\x07", "\x1b\x18]52;c;QUJD\x07", "\x1b]52;c;QUJD"} {
		if at, found := clipboardIn([]byte(in)); found {
			t.Errorf("a clipboard string found at %d in %q", at, in)
		}
	}
}

// cutsOf turns fuzz bytes into places to split in at.
func cutsOf(in, where []byte) []int {
	var cuts []int
	at := 0
	for _, w := range where {
		if at += int(w); at >= len(in) {
			break
		}
		cuts = append(cuts, at)
	}
	return cuts
}

// writeAll writes in to s in the pieces the cuts make, and checks every
// offset on the way.
func writeAll(t *testing.T, s *Screen, in []byte, cuts []int) (handed []byte) {
	t.Helper()
	var last uint64
	from := 0
	for _, to := range append(cuts, len(in)) {
		out, ground := s.Write(in[from:to])
		from = to
		handed = append(handed, out...)
		if ground < last || ground > uint64(len(handed)) {
			t.Fatalf("%q cut at %v: the offset went from %d to %d with %d bytes handed on", in, cuts, last, ground, len(handed))
		}
		if ground != last {
			var r reader
			r.feed(handed[:ground])
			if !r.ground() {
				t.Fatalf("%q cut at %v: the offset %d is inside a sequence or a character of %q", in, cuts, ground, handed)
			}
		}
		last = ground
	}
	return handed
}

// For any output, split any way across writes: what is handed on is the
// same as for one write; the offset never goes back, and is never inside a
// sequence or a character; and nothing handed on holds a clipboard string.
func FuzzStream(f *testing.F) {
	for i, seed := range fuzzSeeds(f) {
		f.Add(seed, []byte{byte(i), 7, 1, 1, 200, 3})
	}
	// Found by this target: the library drew a stray byte or not by where
	// the write was cut.
	f.Add([]byte("\x1b[0=\x9d00000000000000000A000\t\xa6"), []byte{27})
	f.Add([]byte("000\t\xa6"), []byte{4})
	f.Add([]byte("abc\xe2\x80def\xff\r\n"), []byte{4, 1, 3, 1})
	p := NewPool(Limits{})
	f.Cleanup(p.Close)
	f.Fuzz(func(t *testing.T, in, where []byte) {
		if len(in) > 64<<10 {
			return
		}
		one, err := p.New(80, 24)
		if err != nil {
			t.Fatal(err)
		}
		defer one.Close()
		many, err := p.New(80, 24)
		if err != nil {
			t.Fatal(err)
		}
		defer many.Close()
		cuts := cutsOf(in, where)
		whole := writeAll(t, one, in, nil)
		pieces := writeAll(t, many, in, cuts)
		if !bytes.Equal(whole, pieces) {
			t.Fatalf("%q in one write was handed on as %q, and cut at %v as %q", in, whole, cuts, pieces)
		}
		if at, found := clipboardIn(whole); found {
			t.Fatalf("%q was handed on as %q, which holds a clipboard string at %d", in, whole, at)
		}
		if err := one.Fault(); err != nil {
			t.Fatalf("%q: %v", in, err)
		}
		if err := many.Fault(); err != nil {
			t.Fatalf("%q cut at %v: %v", in, cuts, err)
		}
		if a, b := one.Snapshot(), many.Snapshot(); !bytes.Equal(a, b) {
			t.Fatalf("%q: the snapshot after one write is %q, and cut at %v it is %q", in, a, cuts, b)
		}
	})
}

// For any output, at any size: a snapshot after it is taken without a
// failure, ends between sequences, holds no clipboard string, and is what
// its own gate would make of it.
func FuzzSnapshot(f *testing.F) {
	for i, seed := range fuzzSeeds(f) {
		f.Add(seed, []byte{byte(i), 9, 40, 2}, uint8(80), uint8(24))
	}
	p := NewPool(Limits{})
	f.Cleanup(p.Close)
	f.Fuzz(func(t *testing.T, in, where []byte, cols, rows uint8) {
		if len(in) > 64<<10 {
			return
		}
		s, err := p.New(uint16(cols%200)+1, uint16(rows%100)+1)
		if err != nil {
			t.Fatal(err)
		}
		defer s.Close()
		cuts := cutsOf(in, where)
		from := 0
		var handed []byte
		for i, to := range append(cuts, len(in)) {
			out, ground := s.Write(in[from:to])
			from = to
			handed = append(handed, out...)
			if i%3 == 2 {
				_ = s.Resize(uint16(rows%150)+1, uint16(cols%60)+1)
			}
			snap := s.Snapshot()
			if err := s.Fault(); err != nil {
				t.Fatalf("%q cut at %v, %d by %d: %v", in, cuts, cols, rows, err)
			}
			if snap == nil {
				t.Fatalf("%q cut at %v: no snapshot", in, cuts)
			}
			var r reader
			r.feed(snap)
			if !r.ground() {
				t.Fatalf("%q cut at %v: the snapshot ends inside a sequence: %q", in, cuts, snap)
			}
			if at, found := clipboardIn(snap); found {
				t.Fatalf("%q cut at %v: the snapshot %q holds a clipboard string at %d", in, cuts, snap, at)
			}
			if again := sieve(snap); !bytes.Equal(again, snap) {
				t.Fatalf("%q cut at %v: the snapshot %q changes when it passes its gate again: %q", in, cuts, snap, again)
			}
			// The snapshot, then the bytes after its offset, are bytes a
			// browser is sent: no clipboard string is made where they meet.
			if at, found := clipboardIn(append(snap, handed[ground:]...)); found {
				t.Fatalf("%q cut at %v: a clipboard string at %d where the snapshot %q meets %q", in, cuts, at, snap, handed[ground:])
			}
		}
	})
}
