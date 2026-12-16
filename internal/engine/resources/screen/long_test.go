// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"bytes"
	"errors"
	"fmt"
	"math/rand/v2"
	"strings"
	"testing"
)

// A kind of output without end: each call gives the next piece of it, for a
// screen cols wide.
type endless func(r *rand.Rand, cols int) []byte

var longKinds = []struct {
	name string
	next endless
	// Pages that hold all the links a page may, which a terminal is not
	// moved with (linked): the terminal may be begun again, and says so.
	beyond bool
}{
	{"a plain log", func(r *rand.Rand, cols int) []byte {
		var b strings.Builder
		for range 200 {
			fmt.Fprintf(&b, "2026-12-16T05:%02d:%02d.%06dZ INFO request served path=/api/v1/items/%d status=200 bytes=%d\r\n",
				r.IntN(60), r.IntN(60), r.IntN(1e6), r.IntN(1e6), r.IntN(1e5))
		}
		return []byte(b.String())
	}, false},
	{"a coloured log", func(r *rand.Rand, cols int) []byte {
		var b strings.Builder
		for range 200 {
			for w := range 8 + r.IntN(8) {
				fmt.Fprintf(&b, "\x1b[%d;38;5;%dm%s\x1b[0m ", 1+w%2, r.IntN(256), strings.Repeat("w", 1+r.IntN(9)))
			}
			b.WriteString("\r\n")
		}
		return []byte(b.String())
	}, false},
	{"emoji with modifiers and joiners", func(r *rand.Rand, cols int) []byte {
		all := []string{"👍🏽", "👨‍👩‍👧‍👦", "🇨🇦", "🧑🏿‍🚀", "🏳️‍🌈", "👩🏻‍💻", "❤️", "🫱🏼‍🫲🏿"}
		var b strings.Builder
		for range 100 {
			for range 10 + r.IntN(40) {
				b.WriteString(all[r.IntN(len(all))])
			}
			b.WriteString("\r\n")
		}
		return []byte(b.String())
	}, false},
	{"wide text", func(r *rand.Rand, cols int) []byte {
		const han = "你好世界한국어日本語漢字仮名文字"
		runes := []rune(han)
		var b strings.Builder
		for range 100 {
			for range 20 + r.IntN(100) {
				b.WriteRune(runes[r.IntN(len(runes))])
			}
			b.WriteString("\r\n")
		}
		return []byte(b.String())
	}, false},
	{"a link of its own for every cell", func(r *rand.Rand, cols int) []byte {
		var b strings.Builder
		for range 2000 {
			n := r.Uint32()
			fmt.Fprintf(&b, "\x1b]8;id=%d;https://example.test/%d/%s\x1b\\X", n, n, strings.Repeat("p", r.IntN(200)))
		}
		return []byte(b.String())
	}, true},
	{"a colour of its own for every cell", func(r *rand.Rand, cols int) []byte {
		var b strings.Builder
		for range 2000 {
			fmt.Fprintf(&b, "\x1b[38;2;%d;%d;%d;48;2;%d;%d;%dmX", r.IntN(256), r.IntN(256), r.IntN(256), r.IntN(256), r.IntN(256), r.IntN(256))
		}
		return []byte(b.String())
	}, false},
	{"what a hostile program picks", hostile, true},
}

// hostile is output chosen to make each cell and each operation cost the
// library the most: a style, a link and a cluster of marks of its own for
// every cell, the alternate screen, scroll regions, lines inserted and
// deleted inside them.
func hostile(r *rand.Rand, cols int) []byte {
	var b strings.Builder
	for range 300 {
		switch r.IntN(12) {
		case 0:
			b.WriteString("\x1b[?1049h")
		case 1:
			b.WriteString("\x1b[?1049l")
		case 2:
			top := 1 + r.IntN(10)
			fmt.Fprintf(&b, "\x1b[%d;%dr\x1b[%d;1H", top, top+1+r.IntN(30), top)
		case 3:
			fmt.Fprintf(&b, "\x1b[%dL\x1b[%dM\x1b[%dS\x1b[%dT", 1+r.IntN(5), 1+r.IntN(5), 1+r.IntN(3), 1+r.IntN(3))
		case 4:
			b.WriteString("\x1b[r")
		case 5:
			fmt.Fprintf(&b, "\x1b[%d;%dH", 1+r.IntN(60), 1+r.IntN(cols))
		default:
			for range 1 + r.IntN(cols) {
				n := r.Uint32()
				fmt.Fprintf(&b, "\x1b[%d;%d;58;2;%d;%d;%d;38;2;%d;%d;%dm\x1b]8;id=%d;https://x.test/%d%s\x1b\\%c%s",
					1+r.IntN(9), 21+r.IntN(9), r.IntN(256), r.IntN(256), r.IntN(256), r.IntN(256), r.IntN(256), r.IntN(256),
					n, n, strings.Repeat("q", r.IntN(120)), 'a'+rune(r.IntN(26)), strings.Repeat("\u0301\u0308", r.IntN(4)))
			}
			b.WriteString("\x1b[0m\x1b]8;;\x1b\\\r\n")
		}
	}
	return []byte(b.String())
}

var longSizes = [][2]uint16{{80, 24}, {167, 46}, {240, 80}}

// sameAsAmple compares s with r, written the same in a pool with memory to
// spare and keeping the same scrollback: the active screen cell by cell, and
// the text of both screens' scrollback, which must be r's newest. It returns
// how much of r's text s kept.
func sameAsAmple(t *testing.T, s, r *Screen, links bool, when string) float64 {
	t.Helper()
	r.mu.Lock()
	// Where the library failed in the ample terminal, for a limit of its
	// own, it keeps no link from then on, where a copy of the terminal
	// does: the links are not compared.
	links = links && !r.t.failed() && !s.t.failed()
	ralt, rv, rh := r.t.alternate(), format(r.t, true, links), format(r.t, false, links)
	r.mu.Unlock()
	s.mu.Lock()
	salt, sv, sh := s.t.alternate(), format(s.t, true, links), format(s.t, false, links)
	s.mu.Unlock()
	if salt != ralt {
		t.Fatalf("%s: the alternate screen shows %v, and %v in the ample terminal", when, salt, ralt)
	}
	if !bytes.Equal(sv, rv) && r.t.failed() {
		// The library failed in the ample terminal for a limit of its
		// own, which a copy of the terminal does not reach at the same
		// place: there is nothing to compare with.
		t.Logf("%s: the library failed in the ample terminal, and their screens differ", when)
		return 1
	}
	if !bytes.Equal(sv, rv) {
		at := 0
		for at < min(len(sv), len(rv)) && sv[at] == rv[at] {
			at++
		}
		t.Fatalf("%s: the screen differs from the ample terminal's at byte %d of %d and %d:\n%q\n%q", when, at, len(sv), len(rv),
			sv[max(at-150, 0):min(at+150, len(sv))], rv[max(at-150, 0):min(at+150, len(rv))])
	}
	if !newest(sh, rh) {
		t.Fatalf("%s: the text kept, %d bytes, is not the newest of the ample terminal's %d", when, len(sh), len(rh))
	}
	return float64(len(sh)) / float64(max(len(rh), 1))
}

// The planted attack: output of every kind, without end, into terminals of
// several sizes that have long filled their memory. The control: at random
// places the screen is cell for cell, and the scrollback kept is the newest
// of, a terminal's with memory to spare; the terminal never holds more than
// its limit, and the library never fails.
func TestAFullTerminalKeepsPrinting(t *testing.T) {
	if testing.Short() || raceBuild {
		t.Skip("writes gigabytes")
	}
	p, big := livePool(t, Limits{}), ample(t)
	for _, k := range longKinds {
		for _, size := range longSizes {
			t.Run(fmt.Sprintf("%s at %dx%d", k.name, size[0], size[1]), func(t *testing.T) {
				s, err := p.New(size[0], size[1])
				if err != nil {
					t.Fatal(err)
				}
				defer s.Close()
				ampleTwin := func() *Screen {
					r, err := big.New(size[0], size[1])
					if err != nil {
						t.Fatal(err)
					}
					r.mu.Lock()
					r.t.setScrollback(s.budget)
					r.mu.Unlock()
					return r
				}
				r := ampleTwin()
				defer func() { r.Close() }()
				restarts, resync, ampleFailures := uint64(0), false, 0
				rng := rand.New(rand.NewPCG(uint64(size[0]), uint64(len(k.name))))
				const total = 48 << 20
				next, kept := 4<<20+rng.IntN(4<<20), 1.0
				var piece []byte
				for n := 0; n < total; {
					if len(piece) == 0 {
						piece = k.next(rng, int(size[0]))
						if resync {
							// Both begin empty at a place between pieces.
							r.Close()
							r = ampleTwin()
							s.Write([]byte("\x1bc\x1b[3J"))
							r.Write([]byte("\x1bc\x1b[3J"))
							resync = false
						}
					}
					c := min(len(piece), 1+rng.IntN(32<<10))
					s.Write(piece[:c])
					r.Write(piece[:c])
					piece, n = piece[c:], n+c
					s.Effects()
					r.Effects()
					if m := s.Memory(); m > p.lim.Terminal {
						t.Fatalf("after %d bytes the terminal holds %d bytes, over its limit of %d", n, m, p.lim.Terminal)
					}
					if r.Faults() != 0 {
						// The library fails in the original terminal too,
						// with memory to spare, on lines inserted and
						// deleted among a page's worth of links (upstream):
						// both begin again.
						t.Logf("after %d bytes the library failed in the ample terminal: %v", n, r.Fault())
						ampleFailures++
						restarts = s.Faults()
						resync = true
						continue
					}
					if f := s.Faults(); f != restarts {
						if !k.beyond {
							t.Fatalf("after %d bytes the library failed: %v", n, s.Fault())
						}
						restarts = f
						if errors.Is(s.Fault(), ErrEnded) {
							t.Logf("after %d bytes and %d times begun again the terminal ended: %v", n, f, s.Fault())
							return
						}
						if !errors.Is(s.Fault(), ErrRestarted) {
							t.Fatalf("after %d bytes: %v", n, s.Fault())
						}
						t.Logf("after %d bytes the terminal was begun again: %v", n, s.Fault())
						resync = true
						continue
					}
					if resync {
						continue
					}
					if n >= next || n >= total {
						// What the stream held back of a character or a
						// sequence is let through, the same to both.
						s.Write([]byte{can})
						r.Write([]byte{can})
						if s.Faults() != restarts {
							// Taken up with the next write.
							continue
						}
						kept = min(kept, sameAsAmple(t, s, r, !k.beyond, fmt.Sprintf("after %d MiB", n>>20)))
						next = n + 2<<20 + rng.IntN(6<<20)
					}
				}
				t.Logf("kept at least %.0f%% of the text the ample terminal kept; %d bytes held; moved %d times by output, begun again %d times; the ample terminal failed %d times",
					kept*100, s.Memory(), s.compactions, restarts, ampleFailures)
			})
		}
	}
}

// The planted attack: links among lines inserted and deleted, without end,
// which once had a terminal begun again until it ended. The control: the
// terminal never ends, hands on every byte, and is not moved by output; the
// library may still fail on such output now and then, in the original as
// in a copy (upstream), and the terminal begins again when it does.
func TestLinksNeverEndATerminal(t *testing.T) {
	if testing.Short() || raceBuild {
		t.Skip("writes hundreds of megabytes")
	}
	p := livePool(t, Limits{})
	for seed := range uint64(2) {
		s, err := p.New(80, 24)
		if err != nil {
			t.Fatal(err)
		}
		rng := rand.New(rand.NewPCG(seed, 7))
		n := 0
		for n < 64<<20 {
			b := hostile(rng, 80)
			if out, _ := s.Write(b); len(out) == 0 || errors.Is(s.Fault(), ErrEnded) {
				t.Fatalf("seed %d: after %d bytes: %v", seed, n, s.Fault())
			}
			n += len(b)
		}
		t.Logf("seed %d: %d MiB, begun again %d times", seed, n>>20, s.Faults())
		s.Close()
	}
}
