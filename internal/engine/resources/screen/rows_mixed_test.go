// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"flag"
	"fmt"
	"math/rand/v2"
	"strings"
	"testing"
)

var mixedSeed = flag.Uint64("rows.mixed", 0, "the seed of TestReadersHoldTheScreenWhateverIsMixed")

// mixedOutput is a random piece of what programs write: lines, text put anywhere, styles,
// wide and joined characters, clears, scrolls, and the alternate screen.
func mixedOutput(rng *rand.Rand, cols, rows int) string {
	var b strings.Builder
	words := []string{"alpha", "beta", "gamma", "漢字", "é", "👍🏽", "needle", "x"}
	for range 1 + rng.IntN(6) {
		switch rng.IntN(12) {
		case 0, 1, 2:
			fmt.Fprintf(&b, "%s %d\r\n", words[rng.IntN(len(words))], rng.IntN(1000))
		case 3, 4:
			fmt.Fprintf(&b, "\x1b[%d;%dH%s", 1+rng.IntN(rows), 1+rng.IntN(cols), words[rng.IntN(len(words))])
		case 5:
			fmt.Fprintf(&b, "\x1b[%d;38;5;%dm%s\x1b[m", 1+rng.IntN(7), rng.IntN(256), words[rng.IntN(len(words))])
		case 6:
			b.WriteString(strings.Repeat(words[rng.IntN(len(words))]+" ", 1+rng.IntN(3*cols/4)))
		case 7:
			b.WriteString("\x1b[2J\x1b[H")
		case 8:
			fmt.Fprintf(&b, "\x1b[%dS", 1+rng.IntN(3))
		case 9:
			if rng.IntN(2) == 0 {
				b.WriteString("\x1b[?1049h")
			} else {
				b.WriteString("\x1b[?1049l")
			}
		case 10:
			fmt.Fprintf(&b, "\x1b[%d;1H\x1b[K", 1+rng.IntN(rows))
		case 11:
			fmt.Fprintf(&b, "\x1b]8;;https://example.com/%d\x1b\\link\x1b]8;;\x1b\\", rng.IntN(50))
		}
	}
	return b.String() + "\x1b[m"
}

// Output, resizes, the alternate screen, pages, finds, and three readers of frames (two of
// the owner's and a guest's) that take frames at their own times, lose some, and ask for
// whole ones: after every frame, each reader holds the screen the library has, cell by cell.
func TestReadersHoldTheScreenWhateverIsMixed(t *testing.T) {
	seed := rand.Uint64()
	if *mixedSeed != 0 {
		seed = *mixedSeed
	}
	t.Logf("seed %d (-args -rows.mixed)", seed)
	rng := rand.New(rand.NewPCG(seed, seed^0x5eed))
	p := NewPool(Limits{})
	defer p.Close()
	cols, rows := 60, 16
	s, _ := p.New(uint16(cols), uint16(rows))
	readers := []*View{{}, {}, {}}
	names := []string{"an owner's tab", "another tab of the owner's", "a guest's view"}
	var trace []string
	for step := range 3000 {
		k := rng.IntN(20)
		trace = append(trace, fmt.Sprintf("%d:k%d", step, k))
		if len(trace) > 30 {
			trace = trace[1:]
		}
		switch {
		case k < 8:
			o := mixedOutput(rng, cols, rows)
			trace[len(trace)-1] += fmt.Sprintf(" %q", o)
			s.Write([]byte(o))
		case k == 8:
			cols, rows = 20+rng.IntN(70), 5+rng.IntN(25)
			if err := s.Resize(uint16(cols), uint16(rows)); err != nil {
				t.Fatal(err)
			}
		case k < 12:
			a := page(t, s, Ask{Kind: AskPage, From: 0, Count: 1})
			from := a.Oldest + uint64(rng.IntN(int(a.Newest-a.Oldest+1)))
			if rng.IntN(2) == 0 {
				// The rows on the screen and just above it.
				from = max(a.Newest, uint64(rows)) - uint64(rows) - uint64(rng.IntN(3))
			}
			page(t, s, Ask{Kind: AskPage, Layout: a.Layout, From: from, Count: 1 + rng.IntN(historyPageMax)})
		case k == 12:
			f := s.NewFind([]string{"needle", "alpha", "zzz"}[rng.IntN(3)])
			for n := rng.IntN(40); n > 0; n-- {
				if done, err := f.Step(); err != nil || done {
					break
				}
				f.Take()
			}
			f.Close()
		default:
			i := rng.IntN(len(readers))
			v := readers[i]
			var f []byte
			var err error
			r := rng.IntN(10)
			trace[len(trace)-1] += fmt.Sprintf(" reader %d r%d", i, r)
			switch {
			case r == 0:
				f, _, err = s.FrameWhole(v.Epoch, v.Seq, false)
			case r == 1:
				// A frame lost on its way: the reader asks for a whole one next.
				if _, _, err = s.FrameWith(v.Epoch, v.Seq, false, false); err == nil {
					f, _, err = s.FrameWhole(v.Epoch, v.Seq, false)
				}
			default:
				f, _, err = s.FrameWith(v.Epoch, v.Seq, false, false)
			}
			if err != nil {
				t.Fatal(err)
			}
			if f != nil {
				if err := v.Apply(f); err != nil {
					t.Fatalf("step %d: %s refused a frame: %v", step, names[i], err)
				}
			}
			if v.Seq == 0 {
				continue
			}
			if d := differs(t, s, v); d != "" {
				var w View
				wf, _, _ := s.FrameWith(0, 0, false, false)
				_ = w.Apply(wf)
				t.Fatalf("step %d: %s: %s\na whole frame now: %q\n%s", step, names[i], d, differs(t, s, &w), strings.Join(trace, "\n"))
			}
		}
	}
}
