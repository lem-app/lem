// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package qr draws a link as a QR code (ISO/IEC 18004) for a terminal: byte mode, error
// correction level M, the smallest version that holds the text, the mask with the lowest
// penalty. Its own code because the installer would otherwise pull a dependency in for one
// picture; the module stays without network fetches, and what it draws is checked against the
// standard's own tables in its tests.
package qr

import (
	"errors"
	"strings"
)

// Code is a square of modules, true for dark, without the quiet zone.
type Code struct {
	Size    int
	Version int
	mods    []bool
	fixed   []bool
}

func (c *Code) Dark(x, y int) bool { return c.mods[y*c.Size+x] }

var ErrTooLong = errors.New("qr: text too long")

// Per version 1..40 at level M: error correction codewords per block, and blocks. Blocks that
// hold one data codeword more come last.
var (
	ecPerBlockM = [41]int{0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28}
	blocksM     = [41]int{0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49}
)

// Every module that is not a function pattern, format or version information, in whole bytes.
func totalCodewords(v int) int {
	n := (16*v+128)*v + 64
	if v >= 2 {
		a := v/7 + 2
		n -= (25*a-10)*a - 55
		if v >= 7 {
			n -= 36
		}
	}
	return n / 8
}

func dataCodewords(v int) int { return totalCodewords(v) - ecPerBlockM[v]*blocksM[v] }

// Encode makes the code for text in byte mode at level M.
func Encode(text string) (*Code, error) {
	data := []byte(text)
	v := 0
	for ver := 1; ver <= 40; ver++ {
		lenBits := 8
		if ver >= 10 {
			lenBits = 16
		}
		if 4+lenBits+8*len(data) <= 8*dataCodewords(ver) {
			v = ver
			break
		}
	}
	if v == 0 {
		return nil, ErrTooLong
	}
	codewords := interleave(v, pad(v, data))
	c := newCode(v)
	c.drawFunction()
	c.drawData(codewords)
	best, bestPenalty := -1, 0
	for m := 0; m < 8; m++ {
		c.applyMask(m)
		c.drawFormat(m)
		if p := c.penalty(); best < 0 || p < bestPenalty {
			best, bestPenalty = m, p
		}
		c.applyMask(m)
	}
	c.applyMask(best)
	c.drawFormat(best)
	return c, nil
}

type bits struct {
	b []byte
	n int
}

func (w *bits) put(v uint, n int) {
	for i := n - 1; i >= 0; i-- {
		if w.n%8 == 0 {
			w.b = append(w.b, 0)
		}
		if v>>uint(i)&1 == 1 {
			w.b[w.n/8] |= 0x80 >> uint(w.n%8)
		}
		w.n++
	}
}

// The data codewords: mode, count, bytes, terminator, then the pad bytes 0xEC 0x11.
func pad(v int, data []byte) []byte {
	var w bits
	w.put(0b0100, 4)
	if v >= 10 {
		w.put(uint(len(data)), 16)
	} else {
		w.put(uint(len(data)), 8)
	}
	for _, b := range data {
		w.put(uint(b), 8)
	}
	capBits := 8 * dataCodewords(v)
	w.put(0, min(4, capBits-w.n))
	if r := w.n % 8; r != 0 {
		w.put(0, 8-r)
	}
	for i := 0; len(w.b) < dataCodewords(v); i++ {
		w.b = append(w.b, [2]byte{0xEC, 0x11}[i%2])
		w.n += 8
	}
	return w.b
}

// Splits the data into blocks, adds each block's error correction, and interleaves them.
func interleave(v int, data []byte) []byte {
	nb, ecLen := blocksM[v], ecPerBlockM[v]
	short := totalCodewords(v)/nb - ecLen
	nLong := totalCodewords(v) % nb
	gen := generator(ecLen)
	var blocks, ecs [][]byte
	k := 0
	for i := 0; i < nb; i++ {
		n := short
		if i >= nb-nLong {
			n++
		}
		blocks = append(blocks, data[k:k+n])
		ecs = append(ecs, remainder(data[k:k+n], gen))
		k += n
	}
	var out []byte
	for i := 0; i <= short; i++ {
		for _, b := range blocks {
			if i < len(b) {
				out = append(out, b[i])
			}
		}
	}
	for i := 0; i < ecLen; i++ {
		for _, e := range ecs {
			out = append(out, e[i])
		}
	}
	return out
}

// GF(256) with the polynomial x^8 + x^4 + x^3 + x^2 + 1.
func gmul(x, y byte) byte {
	var z byte
	for i := 7; i >= 0; i-- {
		z = z<<1 ^ (z>>7)*0x1D
		z ^= (y >> uint(i) & 1) * x
	}
	return z
}

// The generator polynomial of degree n, highest term dropped, coefficients from x^(n-1) down.
func generator(n int) []byte {
	g := make([]byte, n)
	g[n-1] = 1
	root := byte(1)
	for i := 0; i < n; i++ {
		for j := 0; j < n; j++ {
			g[j] = gmul(g[j], root)
			if j+1 < n {
				g[j] ^= g[j+1]
			}
		}
		root = gmul(root, 0x02)
	}
	return g
}

// Error correction codewords: the remainder of data·x^n divided by the generator.
func remainder(data, gen []byte) []byte {
	r := make([]byte, len(gen))
	for _, b := range data {
		f := b ^ r[0]
		copy(r, r[1:])
		r[len(r)-1] = 0
		for i := range r {
			r[i] ^= gmul(gen[i], f)
		}
	}
	return r
}

func newCode(v int) *Code {
	n := 17 + 4*v
	return &Code{Size: n, Version: v, mods: make([]bool, n*n), fixed: make([]bool, n*n)}
}

func (c *Code) set(x, y int, dark bool) {
	c.mods[y*c.Size+x] = dark
	c.fixed[y*c.Size+x] = true
}

func (c *Code) drawFunction() {
	n := c.Size
	for i := 0; i < n; i++ {
		c.set(6, i, i%2 == 0)
		c.set(i, 6, i%2 == 0)
	}
	c.finder(3, 3)
	c.finder(n-4, 3)
	c.finder(3, n-4)
	pos := alignment(c.Version, n)
	for i, x := range pos {
		for j, y := range pos {
			// Not over the three finders.
			if (i == 0 && j == 0) || (i == 0 && j == len(pos)-1) || (i == len(pos)-1 && j == 0) {
				continue
			}
			for dy := -2; dy <= 2; dy++ {
				for dx := -2; dx <= 2; dx++ {
					c.set(x+dx, y+dy, max(abs(dx), abs(dy)) != 1)
				}
			}
		}
	}
	// Reserve the format areas; drawFormat fills them.
	c.drawFormat(0)
	if c.Version >= 7 {
		rem := uint(c.Version)
		for i := 0; i < 12; i++ {
			rem = rem<<1 ^ (rem>>11)*0x1F25
		}
		b := uint(c.Version)<<12 | rem
		for i := 0; i < 18; i++ {
			dark := b>>uint(i)&1 == 1
			a, bb := n-11+i%3, i/3
			c.set(a, bb, dark)
			c.set(bb, a, dark)
		}
	}
}

func abs(x int) int {
	if x < 0 {
		return -x
	}
	return x
}

func (c *Code) finder(cx, cy int) {
	for dy := -4; dy <= 4; dy++ {
		for dx := -4; dx <= 4; dx++ {
			x, y := cx+dx, cy+dy
			if x < 0 || y < 0 || x >= c.Size || y >= c.Size {
				continue
			}
			d := max(abs(dx), abs(dy))
			c.set(x, y, d != 2 && d != 4)
		}
	}
}

// The centres of the alignment patterns along one axis.
func alignment(v, size int) []int {
	if v == 1 {
		return nil
	}
	n := v/7 + 2
	step := 26
	if v != 32 {
		step = (v*4 + n*2 + 1) / (2*n - 2) * 2
	}
	out := []int{6}
	for p := size - 7; len(out) < n; p -= step {
		out = append(out[:1], append([]int{p}, out[1:]...)...)
	}
	return out
}

// Level M is 00; the 5 bits with BCH(15,5) and the fixed mask 0x5412.
func formatBits(mask int) uint {
	d := uint(0b00<<3 | mask)
	rem := d
	for i := 0; i < 10; i++ {
		rem = rem<<1 ^ (rem>>9)*0x537
	}
	return (d<<10 | rem) ^ 0x5412
}

func (c *Code) drawFormat(mask int) {
	b := formatBits(mask)
	bit := func(i int) bool { return b>>uint(i)&1 == 1 }
	n := c.Size
	for i := 0; i <= 5; i++ {
		c.set(8, i, bit(i))
	}
	c.set(8, 7, bit(6))
	c.set(8, 8, bit(7))
	c.set(7, 8, bit(8))
	for i := 9; i < 15; i++ {
		c.set(14-i, 8, bit(i))
	}
	for i := 0; i < 8; i++ {
		c.set(n-1-i, 8, bit(i))
	}
	for i := 8; i < 15; i++ {
		c.set(8, n-15+i, bit(i))
	}
	c.set(8, n-8, true)
}

// The codewords' bits, two columns at a time from the bottom right, upwards then downwards,
// skipping the timing column and every function module.
func (c *Code) drawData(data []byte) {
	n := c.Size
	i := 0
	for right := n - 1; right >= 1; right -= 2 {
		if right == 6 {
			right = 5
		}
		for vert := 0; vert < n; vert++ {
			for j := 0; j < 2; j++ {
				x := right - j
				upward := (right+1)&2 == 0
				y := vert
				if upward {
					y = n - 1 - vert
				}
				if c.fixed[y*n+x] {
					continue
				}
				if i < len(data)*8 {
					c.mods[y*n+x] = data[i>>3]>>(7-uint(i&7))&1 == 1
					i++
				}
			}
		}
	}
}

func (c *Code) applyMask(m int) {
	n := c.Size
	for y := 0; y < n; y++ {
		for x := 0; x < n; x++ {
			if c.fixed[y*n+x] {
				continue
			}
			var flip bool
			switch m {
			case 0:
				flip = (x+y)%2 == 0
			case 1:
				flip = y%2 == 0
			case 2:
				flip = x%3 == 0
			case 3:
				flip = (x+y)%3 == 0
			case 4:
				flip = (x/3+y/2)%2 == 0
			case 5:
				flip = x*y%2+x*y%3 == 0
			case 6:
				flip = (x*y%2+x*y%3)%2 == 0
			case 7:
				flip = ((x+y)%2+x*y%3)%2 == 0
			}
			if flip {
				c.mods[y*n+x] = !c.mods[y*n+x]
			}
		}
	}
}

// The standard's penalty: runs, 2x2 blocks, finder-like patterns, and the dark proportion.
func (c *Code) penalty() int {
	n := c.Size
	p := 0
	at := func(x, y int, row bool) bool {
		if row {
			return c.Dark(x, y)
		}
		return c.Dark(y, x)
	}
	for _, row := range []bool{true, false} {
		for y := 0; y < n; y++ {
			run := 0
			for x := 0; x < n; x++ {
				if x > 0 && at(x, y, row) == at(x-1, y, row) {
					run++
					if run == 5 {
						p += 3
					} else if run > 5 {
						p++
					}
				} else {
					run = 1
				}
			}
			// 1:1:3:1:1 with four light modules on either side.
			for x := 0; x+10 < n; x++ {
				a := [11]bool{}
				for k := range a {
					a[k] = at(x+k, y, row)
				}
				core := a[4] && !a[5] && a[6] && a[7] && a[8] && !a[9] && a[10]
				core2 := a[0] && !a[1] && a[2] && a[3] && a[4] && !a[5] && a[6]
				if core && !a[0] && !a[1] && !a[2] && !a[3] {
					p += 40
				}
				if core2 && !a[7] && !a[8] && !a[9] && !a[10] {
					p += 40
				}
			}
		}
	}
	dark := 0
	for y := 0; y < n; y++ {
		for x := 0; x < n; x++ {
			if c.Dark(x, y) {
				dark++
			}
			if x+1 < n && y+1 < n {
				d := c.Dark(x, y)
				if c.Dark(x+1, y) == d && c.Dark(x, y+1) == d && c.Dark(x+1, y+1) == d {
					p += 3
				}
			}
		}
	}
	k := abs(dark*20-n*n*10) / (n * n)
	return p + k*10
}

// Terminal draws the code two rows to a line with half blocks, black on white whatever the
// terminal's colours, inside a quiet zone of four modules on every side.
func (c *Code) Terminal() string {
	const quiet = 4
	n := c.Size + 2*quiet
	dark := func(x, y int) bool {
		x, y = x-quiet, y-quiet
		return x >= 0 && y >= 0 && x < c.Size && y < c.Size && c.Dark(x, y)
	}
	var b strings.Builder
	for y := 0; y < n; y += 2 {
		b.WriteString("\x1b[30;107m")
		for x := 0; x < n; x++ {
			top, bottom := dark(x, y), y+1 < n && dark(x, y+1)
			switch {
			case top && bottom:
				b.WriteString("█")
			case top:
				b.WriteString("▀")
			case bottom:
				b.WriteString("▄")
			default:
				b.WriteString(" ")
			}
		}
		b.WriteString("\x1b[0m\n")
	}
	return b.String()
}
