// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package qr

import (
	"bytes"
	"strings"
	"testing"
)

// ISO/IEC 18004 Table 1 and Table 9: codewords per version.
func TestCapacity(t *testing.T) {
	for v, want := range map[int]int{1: 26, 2: 44, 5: 134, 7: 196, 10: 346, 14: 581, 21: 1156, 28: 1921, 40: 3706} {
		if got := totalCodewords(v); got != want {
			t.Errorf("version %d: %d codewords, want %d", v, got, want)
		}
	}
	// Byte mode at level M holds 14, 26, 42, 62, 84 bytes in versions 1 to 5.
	for v, n := range map[int]int{1: 14, 2: 26, 3: 42, 4: 62, 5: 84, 10: 213} {
		c, err := Encode(strings.Repeat("a", n))
		if err != nil || c.Version != v {
			t.Errorf("%d bytes: version %d (%v), want %d", n, c.Version, err, v)
		}
		if c, _ := Encode(strings.Repeat("a", n+1)); c.Version != v+1 && v != 10 {
			t.Errorf("%d bytes fit version %d", n+1, c.Version)
		}
	}
	if _, err := Encode(strings.Repeat("a", 2332)); err != ErrTooLong {
		t.Fatal("over version 40's capacity")
	}
}

// The worked example "HELLO WORLD" at 1-M: its 16 data codewords give these 10.
func TestReedSolomon(t *testing.T) {
	data := []byte{32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17}
	want := []byte{196, 35, 39, 119, 235, 215, 231, 226, 93, 23}
	if got := remainder(data, generator(10)); !bytes.Equal(got, want) {
		t.Fatalf("%v, want %v", got, want)
	}
}

// Annex C's table for level M, and the version information of version 7.
func TestFormatAndVersionBits(t *testing.T) {
	want := []uint{0b101010000010010, 0b101000100100101, 0b101111001111100, 0b101101101001011,
		0b100010111111001, 0b100000011001110, 0b100111110010111, 0b100101010100000}
	for m, w := range want {
		if got := formatBits(m); got != w {
			t.Errorf("mask %d: %015b, want %015b", m, got, w)
		}
	}
	c := newCode(7)
	c.drawFunction()
	var got uint
	for i := 17; i >= 0; i-- {
		got <<= 1
		if c.Dark(c.Size-11+i%3, i/3) {
			got |= 1
		}
	}
	if got != 0b000111110010010100 {
		t.Fatalf("version 7: %018b", got)
	}
}

// Patterns a reader looks for first: the three finders, the timing lines, the dark module.
func TestStructure(t *testing.T) {
	c, err := Encode("https://app.lem.gg/add#k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
	if err != nil {
		t.Fatal(err)
	}
	n := c.Size
	if c.Version != 5 || n != 37 {
		t.Fatalf("version %d", c.Version)
	}
	for _, o := range [][2]int{{0, 0}, {n - 7, 0}, {0, n - 7}} {
		for y := 0; y < 7; y++ {
			for x := 0; x < 7; x++ {
				ring := max(abs(x-3), abs(y-3))
				if c.Dark(o[0]+x, o[1]+y) != (ring != 2) {
					t.Fatalf("finder at %v: module %d,%d", o, x, y)
				}
			}
		}
	}
	for i := 8; i < n-8; i++ {
		if c.Dark(6, i) != (i%2 == 0) || c.Dark(i, 6) != (i%2 == 0) {
			t.Fatalf("timing at %d", i)
		}
	}
	if !c.Dark(8, n-8) {
		t.Fatal("the dark module")
	}
	// The alignment pattern of version 5 is centred on 30,30.
	if !c.Dark(30, 30) || c.Dark(29, 30) || !c.Dark(28, 30) {
		t.Fatal("alignment pattern")
	}
}

func TestTerminal(t *testing.T) {
	c, err := Encode("https://app.lem.gg/add#k=x")
	if err != nil {
		t.Fatal(err)
	}
	out := c.Terminal()
	lines := strings.Split(strings.TrimSuffix(out, "\n"), "\n")
	if len(lines) != (c.Size+8+1)/2 {
		t.Fatalf("%d lines", len(lines))
	}
	for _, l := range lines {
		if !strings.HasPrefix(l, "\x1b[30;107m") || !strings.HasSuffix(l, "\x1b[0m") {
			t.Fatalf("a line without its colours: %q", l)
		}
		if w := len([]rune(strings.TrimSuffix(strings.TrimPrefix(l, "\x1b[30;107m"), "\x1b[0m"))); w != c.Size+8 {
			t.Fatalf("width %d", w)
		}
	}
	// The quiet zone: the first two lines are blank.
	if strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(lines[0], "\x1b[30;107m"), "\x1b[0m")) != "" {
		t.Fatal("no quiet zone")
	}
}
