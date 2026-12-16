// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package vtparse

import (
	"bytes"
	"testing"
)

// quietSlow is quiet a byte at a time.
func quietSlow(p []byte) int {
	i := 0
	for i < len(p) && p[i] < 0x80 && p[i] != 0x1b {
		i++
	}
	return i
}

// sameTracking feeds in to two trackers in the pieces the cuts make, one
// passing over quiet bytes and one reading every byte, and fails where they
// differ after any piece.
func sameTracking(t *testing.T, in []byte, cuts []int) {
	t.Helper()
	var fast, slow Tracker
	from := 0
	for _, to := range append(cuts, len(in)) {
		fast.Feed(in[from:to])
		slow.feedSlow(in[from:to])
		if fast != slow {
			t.Fatalf("%q cut at %v: after %q passing over quiet bytes leaves %+v, reading each %+v", in, cuts, in[:to], fast, slow)
		}
		from = to
	}
}

func cutsOf(n int, where []byte) []int {
	var cuts []int
	at := 0
	for _, w := range where {
		if at += int(w); at >= n {
			break
		}
		cuts = append(cuts, at)
	}
	return cuts
}

var trackerSeeds = []string{
	"y\r\ny\r\n", "plain text\r\n", "\x1b[31mred\x1b[0m\r\n", "é\r\nx́\r\n\xe2\x80\r\n\xff",
	"0123456\x1b[m", "01234567\x1b[m", "012345678\x1b[m", "0123456\x80", "01234567\xc2\x9b31m",
	"\x1b]52;c;QUJD\x07after", "\x1bPq#0;1\x1b\\", "\x1b_apc\x07more\x1b\\", "\x7f\x18\x1a\x00\x1b",
	"\u009b31m text \u009d0;t\u009c", "abcdefgh\x1bijklmnop", "abcdefghijklmno\x1b", "\x1b\x1b\x1b\x1b\x1b\x1b\x1b\x1b\x1b",
}

// Passing over quiet bytes leaves a tracker where reading every byte does,
// however the output is cut.
func TestQuietIsWhatReadingEachByteDoes(t *testing.T) {
	for _, s := range trackerSeeds {
		in := []byte(s)
		sameTracking(t, in, nil)
		for step := 1; step <= 9; step++ {
			var cuts []int
			for at := step; at < len(in); at += step {
				cuts = append(cuts, at)
			}
			sameTracking(t, in, cuts)
		}
	}
	// Every byte at every place of an eight-byte word and around it.
	for b := range 256 {
		for at := range 17 {
			in := bytes.Repeat([]byte("a"), 17)
			in[at] = byte(b)
			if got, want := quiet(in), quietSlow(in); got != want {
				t.Fatalf("quiet(%q) = %d, want %d", in, got, want)
			}
			sameTracking(t, append(in, "\x1b[m"...), nil)
		}
	}
}

func FuzzQuiet(f *testing.F) {
	for i, s := range trackerSeeds {
		f.Add([]byte(s), []byte{byte(i), 3, 1})
	}
	f.Fuzz(func(t *testing.T, in, where []byte) {
		if got, want := quiet(in), quietSlow(in); got != want {
			t.Fatalf("quiet(%q) = %d, want %d", in, got, want)
		}
		sameTracking(t, in, cutsOf(len(in), where))
	})
}
