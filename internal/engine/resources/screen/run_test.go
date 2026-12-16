// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"bytes"
	"reflect"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/engine/resources/internal/vtparse"
)

// taken does to a stream what a screen's flush does with what it read: the
// library is given lib up to the last place to cut at, and a place is made
// when where says so, as one is when lib grows long without one.
func taken(st *stream, force bool) {
	st.out = st.out[:0]
	if force {
		st.force()
	}
	passed := st.gap > 0 && !st.drop
	if passed {
		st.gap = 0
	}
	upto := st.ground
	if upto < 0 || (upto == 0 && !passed) {
		return
	}
	later := st.marks[:0]
	for _, mk := range st.marks {
		if mk.at > upto {
			mk.at -= upto
			later = append(later, mk)
		}
	}
	st.marks = later
	st.lib = st.lib[:copy(st.lib, st.lib[upto:])]
	st.seqAt = max(st.seqAt-upto, 0)
	st.ground = 0
}

// scratchless is st without its scratch, which a run does not go through:
// the decoder's last code point while no character has begun, and the bytes
// kept of characters that ended.
func scratchless(st stream) stream {
	if !st.dec.Pending() {
		st.dec = vtparse.Decoder{}
	}
	clear(st.mb[st.nmb:])
	return st
}

// sameReading feeds in to two streams in the pieces the cuts make, one with
// runs taken whole and one a code point at a time, and fails where they
// differ in anything: what is handed on, what the library is given, the
// places to cut at and the marks, what was asked for, and the state each is
// left in.
func sameReading(t *testing.T, in []byte, cuts []int, forced map[int]bool, quiet bool) {
	t.Helper()
	var fast, slow stream
	fast.init()
	slow.init()
	fast.quiet, slow.quiet = quiet, quiet
	from := 0
	for k, to := range append(cuts, len(in)) {
		fast.feed(in[from:to])
		slow.feedSlow(in[from:to])
		if !reflect.DeepEqual(scratchless(fast), scratchless(slow)) {
			t.Fatalf("%q, quiet %v, cut at %v: after %q the run reads it as\n%+v\nand a code point at a time as\n%+v", in, quiet, cuts, in[:to], fast, slow)
		}
		from = to
		taken(&fast, forced[k])
		taken(&slow, forced[k])
	}
}

// A run between sequences is taken whole only where that does exactly what
// reading it a code point at a time does: the clipboard, status and
// cursor rules see the same stream either way.
func TestRunReadsAsCodePointsDo(t *testing.T) {
	ins := [][]byte{
		[]byte("y\r\ny\r\ny\r\n"),
		[]byte("a"), []byte("ab"), []byte("\r"), []byte("a\rb"), []byte("\ta\bb\x7fc\x18d\x1ae\x00f\x07"),
		[]byte("text\x1b[31mred\x1b[0m\r\nmore\x1b]52;c;QUJD\x07after\r\n"),
		[]byte("é\r\nx́y\r\n\xe2\x80\r\n\xffz\r\n"),
		[]byte("\x1b]0;title\x07line\r\n\x1b7\x1b[5;5Hx\x1b8\r\n\x1b[?1049hscreen\x1b[?1049l\r\n"),
		[]byte("\x9d52;c;QUJD\x9c\r\nok\r\n\x1b]7501;state=working\x1b\\\r\n"),
		[]byte(strings.Repeat("0123456789", 1000) + "\r\n"),
		[]byte("\x1b[" + strings.Repeat("1;", headMax) + "m\r\nafter"),
	}
	ins = append(ins, fuzzSeeds(t)...)
	for _, in := range ins {
		for _, quiet := range []bool{false, true} {
			sameReading(t, in, nil, nil, quiet)
			for step := 1; step <= 7; step++ {
				var cuts []int
				for at := step; at < len(in); at += step {
					cuts = append(cuts, at)
				}
				sameReading(t, in, cuts, nil, quiet)
				forced := map[int]bool{}
				for k := range cuts {
					forced[k] = k%3 == 1
				}
				sameReading(t, in, cuts, forced, quiet)
			}
		}
	}
}

func FuzzRun(f *testing.F) {
	for i, seed := range fuzzSeeds(f) {
		f.Add(seed, []byte{byte(i), 7, 1, 1, 200, 3}, uint8(i))
	}
	f.Add([]byte("y\r\ny\r\n\x1b[1my\r\n"), []byte{1, 2, 3}, uint8(5))
	f.Fuzz(func(t *testing.T, in, where []byte, force uint8) {
		// Each piece compares the whole of both streams.
		if len(in) > 8<<10 {
			return
		}
		cuts := cutsOf(in, where)
		forced := map[int]bool{}
		for k := range cuts {
			forced[k] = force>>(k%8)&1 == 1
		}
		sameReading(t, in, cuts, forced, force&1 == 1)
	})
}

// The run leaves nothing of the stream's to chance: a line of text between
// sequences is handed on whole, to the readers and to the library alike.
func TestRunHandsOnALine(t *testing.T) {
	var st stream
	st.init()
	st.feed([]byte("y\r\n"))
	if !bytes.Equal(st.out, []byte("y\r\n")) || !bytes.Equal(st.lib, []byte("y\r\n")) || st.ground != 3 {
		t.Fatalf("out %q, lib %q, ground %d", st.out, st.lib, st.ground)
	}
}
