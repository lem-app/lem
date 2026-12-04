// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

package osc52

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"math/rand"
	"strings"
	"testing"
)

func b64(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }

// scan feeds in to a fresh Scanner in the given chunk sizes (cycled) and
// returns what it emitted.
func scan(in string, chunks ...int) []string {
	var s Scanner
	var got []string
	emit := func(b []byte) { got = append(got, string(b)) }
	p := []byte(in)
	if len(chunks) == 0 {
		chunks = []int{len(p) + 1}
	}
	for i, k := 0, 0; i < len(p); k++ {
		n := min(chunks[k%len(chunks)], len(p)-i)
		s.Feed(p[i:i+n], emit)
		i += n
	}
	return got
}

var big = strings.Repeat("A", MaxPayload)

var cases = []struct {
	name string
	in   string
	want []string
}{
	{"BEL", "\x1b]52;c;" + b64("hello") + "\x07", []string{b64("hello")}},
	{"ST", "\x1b]52;c;" + b64("hello") + "\x1b\\", []string{b64("hello")}},
	{"text around", "abc\x1b[31mred\x1b[0m\x1b]52;c;" + b64("x") + "\x07tail\r\n", []string{b64("x")}},
	{"two", "\x1b]52;c;" + b64("one") + "\x07\x1b]52;c;" + b64("two") + "\x1b\\", []string{b64("one"), b64("two")}},
	{"empty targets", "\x1b]52;;" + b64("e") + "\x07", []string{b64("e")}},
	{"selection", "\x1b]52;s;" + b64("s") + "\x07", []string{b64("s")}},
	{"cut buffer 0", "\x1b]52;0;" + b64("z") + "\x07", []string{b64("z")}},
	{"several targets incl. c", "\x1b]52;pc;" + b64("pc") + "\x07", []string{b64("pc")}},
	{"primary only: not taken", "\x1b]52;p;" + b64("p") + "\x07", nil},
	{"cut buffer 1 only: not taken", "\x1b]52;1;" + b64("p") + "\x07", nil},
	{"bad target", "\x1b]52;x;" + b64("p") + "\x07", nil},
	{"too many targets", "\x1b]52;" + strings.Repeat("c", MaxTargets+1) + ";" + b64("p") + "\x07", nil},
	{"max targets", "\x1b]52;" + strings.Repeat("c", MaxTargets) + ";" + b64("p") + "\x07", []string{b64("p")}},
	{"query BEL", "\x1b]52;c;?\x07", nil},
	{"query ST", "\x1b]52;c;?\x1b\\", nil},
	{"query then set", "\x1b]52;c;?\x07\x1b]52;c;" + b64("after") + "\x07", []string{b64("after")}},
	{"base64 then ?", "\x1b]52;c;QUFB?\x07", nil},
	{"empty payload (clear)", "\x1b]52;c;\x07", nil},
	{"not a multiple of 4", "\x1b]52;c;QUF\x07", nil},
	{"padding inside", "\x1b]52;c;QQ==QUFB\x07", nil},
	{"three pads", "\x1b]52;c;Q===\x07", nil},
	{"control inside payload", "\x1b]52;c;QU\x01FB\x07", nil},
	{"newline inside payload", "\x1b]52;c;QU\nFB\x07", nil},
	{"space inside payload", "\x1b]52;c;QU FB\x07", nil},
	{"no second ;", "\x1b]52;c\x07", nil},
	{"052", "\x1b]052;c;" + b64("x") + "\x07", nil},
	{"OSC 5", "\x1b]5;c;" + b64("x") + "\x07", nil},
	{"OSC 520", "\x1b]520;c;" + b64("x") + "\x07", nil},
	{"OSC 0 title with 52 inside", "\x1b]0;52;c;" + b64("x") + "\x07", nil},
	{"OSC 0 then set", "\x1b]0;title\x07\x1b]52;c;" + b64("y") + "\x07", []string{b64("y")}},
	{"ESC ESC ]", "\x1b\x1b]52;c;" + b64("y") + "\x07", []string{b64("y")}},
	{"nested: second wins", "\x1b]52;c;" + b64("first") + "\x1b]52;c;" + b64("second") + "\x07", []string{b64("second")}},
	{"ESC other ends it, dropped", "\x1b]52;c;" + b64("first") + "\x1bx", nil},
	{"ESC [ inside", "\x1b]52;c;QUFB\x1b[31mQUFB\x07", nil},
	{"CAN aborts", "\x1b]52;c;QUFB\x18QUFB\x07", nil},
	{"SUB aborts", "\x1b]52;c;QUFB\x1aQUFB\x07", nil},
	{"CAN in targets", "\x1b]52;\x18c;QUFB\x07", nil},
	{"unterminated", "\x1b]52;c;" + b64("never"), nil},
	{"8-bit OSC and ST (C1)", "\x9d52;c;" + b64("c1") + "\x9c", nil},
	{"UTF-8 of U+009D and U+009C", "\xc2\x9d52;c;" + b64("c1") + "\xc2\x9c", nil},
	{"7-bit OSC, 8-bit ST", "\x1b]52;c;" + b64("c1") + "\x9c", nil},
	{"DCS passthrough", "\x1bPtmux;\x1b\x1b]52;c;" + b64("wrapped") + "\x07\x1b\\", nil},
	{"DCS passthrough then set", "\x1bPtmux;\x1b\x1b]52;c;" + b64("w") + "\x07\x1b\\\x1b]52;c;" + b64("plain") + "\x07", []string{b64("plain")}},
	{"DCS with CAN inside stays DCS", "\x1bPq\x18\x1b]52;c;" + b64("w") + "\x07\x1b\\", nil},
	{"APC", "\x1b_\x1b]52;c;" + b64("apc") + "\x07", []string{b64("apc")}}, // ESC leaves an APC in tmux too
	{"SOS then set", "\x1bXfoo\x1b\\\x1b]52;c;" + b64("s") + "\x07", []string{b64("s")}},
	{"largest", "\x1b]52;c;" + big + "\x07", []string{big}},
	{"oversize", "\x1b]52;c;" + big + "AAAA\x07", nil},
	{"oversize then set", "\x1b]52;c;" + big + "AAAA\x07\x1b]52;c;" + b64("ok") + "\x07", []string{b64("ok")}},
	{"ST alone", "\x1b\\\x1b]52;c;" + b64("ok") + "\x07", []string{b64("ok")}},
	{"garbage", "\x00\xff\xfe\x1b\x1b\x1b]5\x1b]52\x1b]52;\x1b]52;c\x07\x1b]52;c;\x1b\\", nil},
}

func TestScannerTable(t *testing.T) {
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := scan(c.in); !equal(got, c.want) {
				t.Fatalf("SECURE: whole: got %q, want %q", short(got), short(c.want))
			}
			// Every chunking: byte by byte, and every two-way split.
			if got := scan(c.in, 1); !equal(got, c.want) {
				t.Fatalf("SECURE: byte by byte: got %q, want %q", short(got), short(c.want))
			}
			if len(c.in) < 2000 {
				for k := 1; k < len(c.in); k++ {
					if got := scan(c.in, k, len(c.in)); !equal(got, c.want) {
						t.Fatalf("SECURE: split at %d: got %q, want %q", k, short(got), short(c.want))
					}
				}
			} else {
				for _, k := range []int{3, 7, 4096, 65536} {
					if got := scan(c.in, k); !equal(got, c.want) {
						t.Fatalf("chunks of %d: got %q, want %q", k, short(got), short(c.want))
					}
				}
			}
		})
	}
}

func equal(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func short(s []string) []string {
	out := make([]string, len(s))
	for i, v := range s {
		if len(v) > 40 {
			v = fmt.Sprintf("%s...(%d)", v[:20], len(v))
		}
		out[i] = v
	}
	return out
}

// A sequence is recognised after any amount of other output, and the
// state carries no memory of it: the scanner holds nothing outside a set.
func TestScannerHoldsNothingOutsideASet(t *testing.T) {
	var s Scanner
	rng := rand.New(rand.NewSource(1))
	junk := make([]byte, 1<<20)
	rng.Read(junk)
	junk = bytes.ReplaceAll(junk, []byte{0x1b, ']'}, []byte{0x1b, 'x'})
	for i := 0; i < 8; i++ {
		s.Feed(junk, func([]byte) { t.Fatal("emitted from noise") })
	}
	s.Reset()
	if s.Buffered() != 0 {
		t.Fatalf("buffered %d after reset", s.Buffered())
	}
	var got []string
	s.Feed([]byte("\x1b]52;c;"+b64("after noise")+"\x07"), func(b []byte) { got = append(got, string(b)) })
	if !equal(got, []string{b64("after noise")}) {
		t.Fatalf("got %q", got)
	}
}

// SECURE: random input never grows the scanner past MaxPayload, and never
// emits anything that is not strict base64 of at most MaxPayload.
func TestScannerRandomBounded(t *testing.T) {
	rng := rand.New(rand.NewSource(52))
	alphabet := []byte("\x1b\x07\x18\x1a\\]P_X^;?=cps017AQUFBzz+/ \x9c\x9d\xc2\n")
	for round := 0; round < 2000; round++ {
		var s Scanner
		p := make([]byte, rng.Intn(4096))
		for i := range p {
			if rng.Intn(4) == 0 {
				p[i] = byte(rng.Intn(256))
			} else {
				p[i] = alphabet[rng.Intn(len(alphabet))]
			}
		}
		for i := 0; i < len(p); {
			n := min(1+rng.Intn(64), len(p)-i)
			s.Feed(p[i:i+n], func(b []byte) {
				if !Strict(b) {
					t.Fatalf("SECURE: emitted %q, not strict base64", b)
				}
			})
			i += n
			if s.Buffered() > MaxPayload {
				t.Fatalf("SECURE: buffered %d > %d", s.Buffered(), MaxPayload)
			}
		}
	}
}

// SECURE: an oversize set is dropped without being held: the buffer stops
// at MaxPayload however long the pane goes on.
func TestScannerOversizeNotBuffered(t *testing.T) {
	var s Scanner
	s.Feed([]byte("\x1b]52;c;"), nil)
	chunk := bytes.Repeat([]byte("QUFB"), 16<<10)
	for i := 0; i < 64; i++ { // 4 MiB of base64
		s.Feed(chunk, func([]byte) { t.Fatal("emitted an oversize set") })
		if s.Buffered() > MaxPayload {
			t.Fatalf("SECURE: buffered %d", s.Buffered())
		}
	}
	s.Feed([]byte("\x07"), func([]byte) { t.Fatal("emitted an oversize set") })
}

func TestTextAndSet(t *testing.T) {
	for _, c := range []struct {
		in string
		ok bool
	}{
		{b64("hello"), true},
		{b64("héllo ✓"), true},
		{base64.StdEncoding.EncodeToString([]byte{0xff, 0xfe}), false}, // not UTF-8
		{"QQ==", true},
		{"QR==", false}, // non-canonical: stray bits
		{"", false},
		{base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("a"), MaxText)), true},
		{base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("a"), MaxText+1)), false},
	} {
		if _, ok := Text([]byte(c.in)); ok != c.ok {
			t.Errorf("Text(%.20q) ok=%v, want %v", c.in, ok, c.ok)
		}
	}
	if got := string(Set([]byte("QUFB"))); got != "\x1b]52;c;QUFB\x07" {
		t.Fatalf("Set: %q", got)
	}
}

// SECURE: each pane has its own state. A set begun in one pane is never
// completed by another pane's bytes (which would put another pane's
// output on the clipboard).
func TestExtractorPanesSeparate(t *testing.T) {
	x := NewExtractor()
	var got []string
	emit := func(b []byte) { got = append(got, string(b)) }
	x.Feed("%1", []byte("\x1b]52;c;"), emit)
	x.Feed("%2", []byte(b64("other pane")+"\x07"), emit)
	if len(got) != 0 {
		t.Fatalf("SECURE: another pane's output completed a set: %q", got)
	}
	x.Feed("%1", []byte(b64("mine")+"\x07"), emit)
	if !equal(got, []string{b64("mine")}) {
		t.Fatalf("got %q", got)
	}
	// Reset (a pause: bytes lost) drops what was in progress.
	x.Feed("%1", []byte("\x1b]52;c;QUFB"), emit)
	x.Reset("%1")
	x.Feed("%1", []byte("QUFB\x07"), emit)
	if len(got) != 1 {
		t.Fatalf("a set spanning a gap was taken: %q", got)
	}
}

// SECURE: an Extractor is bounded in panes and in bytes held, however
// many panes start a set.
func TestExtractorBounded(t *testing.T) {
	x := NewExtractor()
	part := append([]byte("\x1b]52;c;"), bytes.Repeat([]byte("QUFB"), MaxPayload/4-1)...)
	for i := 0; i < 3*MaxPanes; i++ {
		x.Feed(fmt.Sprintf("%%%d", i), part, func([]byte) { t.Fatal("emitted") })
		if x.Panes() > MaxPanes {
			t.Fatalf("SECURE: %d panes followed", x.Panes())
		}
		if x.Buffered() > MaxBuffered {
			t.Fatalf("SECURE: %d bytes held", x.Buffered())
		}
	}
	// Forgetting returns the budget: after every pane is reset, a new set
	// of the largest size is taken.
	for i := 0; i < 3*MaxPanes; i++ {
		x.Reset(fmt.Sprintf("%%%d", i))
	}
	if x.Buffered() != 0 || x.Panes() != 0 {
		t.Fatalf("after resets: %d bytes, %d panes", x.Buffered(), x.Panes())
	}
	var got []string
	x.Feed("%999", []byte("\x1b]52;c;"+big+"\x07"), func(b []byte) { got = append(got, string(b)) })
	if len(got) != 1 {
		t.Fatal("the largest set was not taken after the budget came back")
	}
}

func FuzzScanner(f *testing.F) {
	for _, c := range cases {
		if len(c.in) < 4096 {
			f.Add([]byte(c.in), uint8(3))
		}
	}
	f.Fuzz(func(t *testing.T, p []byte, k uint8) {
		var s Scanner
		n := int(k%32) + 1
		for i := 0; i < len(p); i += n {
			s.Feed(p[i:min(i+n, len(p))], func(b []byte) {
				if !Strict(b) {
					t.Fatalf("SECURE: emitted not strict base64 %q", b)
				}
			})
			if s.Buffered() > MaxPayload {
				t.Fatalf("buffered %d", s.Buffered())
			}
		}
	})
}
