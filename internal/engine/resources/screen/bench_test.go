// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"bytes"
	"fmt"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/engine/resources/internal/vtparse"
)

// What a screen costs for each byte a program writes, a stage at a time: the
// whole of Write, the stream's own pass alone, the library alone, and the
// pass the engine makes over the same bytes. Run with -bench; the figures
// are of the machine they are taken on.
//
//	scripts/go-test.sh -run '^$' -bench 'Screen' ./internal/engine/resources/screen/

var benchWords = strings.Fields("build compile link cache module request response worker queue stream frame " +
	"packet buffer session terminal render parse commit merge branch deploy listen accept connect " +
	"error warning info debug trace ok done skipped passed failed 200 404 500 12ms 3.4s 87% " +
	"src/main.go:42 internal/engine/host.go:318 ./cmd/lem node_modules/.bin/vite /usr/local/bin " +
	"größe naïve café 設定 端末 出力 ├── └── │ → ✓ ✗")

// Numbered lines of words, one in eight coloured, some outside ASCII and
// some two cells wide: the end-to-end measurement's mixed text
// (e2e/termload), as it leaves a PTY, each line ended by CR LF.
func benchText(size int) []byte {
	var b bytes.Buffer
	x := uint32(0x2545f491)
	next := func() uint32 {
		x ^= x << 13
		x ^= x >> 17
		x ^= x << 5
		return x
	}
	for n := 1; b.Len() < size; n++ {
		fmt.Fprintf(&b, "%07d ", n)
		colour := next()%8 == 0
		if colour {
			fmt.Fprintf(&b, "\x1b[%dm", 31+next()%6)
		}
		for i, k := 0, 2+int(next()%12); i < k; i++ {
			if i > 0 {
				b.WriteByte(' ')
			}
			b.WriteString(benchWords[next()%uint32(len(benchWords))])
		}
		if colour {
			b.WriteString("\x1b[0m")
		}
		b.WriteString("\r\n")
	}
	return b.Bytes()
}

func benchLoads() []struct {
	name string
	p    []byte
} {
	return []struct {
		name string
		p    []byte
	}{
		{"text", benchText(4 << 20)},
		{"flood", bytes.Repeat([]byte("y\r\n"), (4<<20)/3)},
	}
}

// The sizes a read of the PTY comes in: the kernel hands over a line
// discipline's buffer at most, and the reader asks for 32 KiB.
var benchReads = []int{1024, 4095, 32 << 10}

func eachRead(p []byte, n int, f func([]byte)) {
	for len(p) > 0 {
		k := min(n, len(p))
		f(p[:k])
		p = p[k:]
	}
}

func BenchmarkScreenWrite(b *testing.B) {
	for _, l := range benchLoads() {
		for _, n := range benchReads {
			b.Run(fmt.Sprintf("%s/read=%d", l.name, n), func(b *testing.B) {
				s := newScreen(b, 167, 46)
				b.SetBytes(int64(len(l.p)))
				b.ReportAllocs()
				for b.Loop() {
					eachRead(l.p, n, func(p []byte) { s.Write(p) })
				}
				if err := s.Fault(); err != nil {
					b.Fatal(err)
				}
			})
		}
	}
}

// The stream's pass alone: what is removed, rewritten and marked, with no
// library behind it.
func BenchmarkScreenFilter(b *testing.B) {
	for _, l := range benchLoads() {
		b.Run(l.name, func(b *testing.B) {
			st := stream{quiet: true}
			st.init()
			b.SetBytes(int64(len(l.p)))
			b.ReportAllocs()
			for b.Loop() {
				eachRead(l.p, 4095, func(p []byte) {
					st.out = st.out[:0]
					st.feed(p)
				})
			}
		})
	}
}

// The library alone, given the same bytes in the same pieces: the copy into
// the module's memory, the call, and the question that follows each Write.
func BenchmarkScreenLibrary(b *testing.B) {
	for _, l := range benchLoads() {
		for _, n := range benchReads {
			b.Run(fmt.Sprintf("%s/read=%d", l.name, n), func(b *testing.B) {
				s := newScreen(b, 167, 46)
				b.SetBytes(int64(len(l.p)))
				for b.Loop() {
					eachRead(l.p, n, func(p []byte) {
						s.t.write(p)
						s.t.ground()
					})
				}
			})
		}
	}
}

// One call into the module that does nothing to speak of: what crossing
// into it costs.
func BenchmarkScreenCall(b *testing.B) {
	s := newScreen(b, 167, 46)
	for b.Loop() {
		s.t.ground()
	}
}

// The engine reads every byte of output once more, to know where a copy may
// be put in.
func BenchmarkScreenTracker(b *testing.B) {
	for _, l := range benchLoads() {
		b.Run(l.name, func(b *testing.B) {
			var v vtparse.Tracker
			b.SetBytes(int64(len(l.p)))
			for b.Loop() {
				eachRead(l.p, 4095, v.Feed)
			}
		})
	}
}

// One attach's snapshot: an ordinary window, and the largest screen the
// engine takes with every cell in a colour of its own, which no style run
// shortens. Each with no scrollback, with a full one, and as the screen
// alone, which a reader that already shows the terminal is sent first.
func BenchmarkScreenSnapshot(b *testing.B) {
	for _, z := range []struct{ cols, rows int }{{167, 46}, {500, 500}} {
		for _, load := range []string{"text", "colour"} {
			for _, back := range []bool{false, true} {
				for _, only := range []bool{false, true} {
					name := fmt.Sprintf("%dx%d/%s/scrollback=%t/only=%t", z.cols, z.rows, load, back, only)
					b.Run(name, func(b *testing.B) {
						s := newScreen(b, uint16(z.cols), uint16(z.rows))
						if back {
							s.Write(benchText(1 << 20))
						}
						if load == "text" {
							s.Write(benchText(z.cols * z.rows))
						} else {
							s.Write(benchColours(z.cols, z.rows))
						}
						var n int
						b.ReportAllocs()
						for b.Loop() {
							if only {
								n = len(s.ComposedScreen())
							} else {
								n = len(s.Snapshot())
							}
						}
						// A colour of its own for every cell of the largest screen is more than a
						// terminal's share of memory holds: begun again empty, it has no snapshot.
						if s.Fault() != nil {
							b.Skip(s.Fault())
						}
						if n == 0 {
							b.Fatal("no snapshot")
						}
						b.ReportMetric(float64(n), "snapshot-bytes")
					})
				}
			}
		}
	}
}

// A full screen in which no two neighbours share a colour.
func benchColours(cols, rows int) []byte {
	var b bytes.Buffer
	b.WriteString("\x1b[H")
	for y := range rows {
		for x := range cols {
			fmt.Fprintf(&b, "\x1b[38;2;%d;%d;%d;48;2;%d;%d;%dm%c", x%256, y%256, (x+y)%256, y%256, (x*3)%256, x%256, 'a'+rune((x+y)%26))
		}
		if y < rows-1 {
			b.WriteString("\r\n")
		}
	}
	return b.Bytes()
}
