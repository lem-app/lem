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

// Package osc52 finds a program's copy, an OSC 52 set, in a pane's raw
// output (ADR-0003 §7 "Program copy", the engine's part). It is a bounded
// streaming scanner: it keeps a few bytes of state per pane and, while it
// is inside a set, the set's base64 up to MaxPayload; sequences split
// across reads are joined, and anything else the pane writes passes
// through it untouched and unkept.
//
// What it takes, and nothing else:
//
//	ESC ] 5 2 ; <targets> ; <base64> BEL
//	ESC ] 5 2 ; <targets> ; <base64> ESC \
//
// targets are at most MaxTargets of xterm's [cpqs0-7], empty or naming
// the clipboard ('c'), the selection ('s') or cut buffer 0, as the frame
// takes them (term.js programCopy); base64 is strict (length a multiple
// of 4, padding only at its end) and at most MaxPayload bytes. A query
// ('?' for the base64) is never taken: nothing forwards it and nothing
// here can answer it. 8-bit C1 introducers and terminators are not taken
// (tmux reads the pane as UTF-8, where 0x9d and 0x9c are continuation
// bytes, and does not treat them as controls either).
//
// It follows tmux's own parser of pane output (input.c) where that
// decides what is an OSC: ESC begins a new escape wherever it comes
// except inside a DCS, where only ESC \ ends it (so the inner sequence of
// a DCS passthrough, ESC P tmux; ESC ESC ] 52 ..., is not taken; tmux
// forwards that one itself on 3.2, or drops it); CAN and SUB abort. Where
// it differs it is stricter: an OSC ended by ESC and anything but '\', a
// control byte inside the base64, "052;" or a missing ';' drop the
// sequence.
package osc52

import (
	"bytes"
	"encoding/base64"
	"unicode/utf8"
)

const (
	// MaxText is the most decoded text one copy may carry: the frame's
	// cap (term.js PROGRAM_COPY.maxBytes), which a larger copy would
	// only reach to be refused.
	MaxText = 100 * 1024
	// MaxPayload is MaxText as padded base64.
	MaxPayload = (MaxText + 2) / 3 * 4
	// MaxTargets bounds the targets field.
	MaxTargets = 16

	esc = 0x1b
	bel = 0x07
	can = 0x18
	sub = 0x1a
)

type state uint8

const (
	ground  state = iota
	escape        // after ESC
	oscNum        // after ESC ], matching "52;"
	targets       // after "52;", up to ';'
	payload       // the base64
	payEsc        // ESC inside the base64: ST if '\' follows
	str           // an OSC that is not taken (another number, or a set being dropped), SOS, PM or APC: until BEL, ESC, CAN or SUB
	dcs           // a DCS: until ESC \
	dcsEsc        // ESC inside a DCS
)

// Scanner is one pane's state. Its zero value is ready; it is not safe
// for concurrent use.
type Scanner struct {
	st    state
	n     int  // oscNum: bytes of "52;" matched; targets: targets seen
	taken bool // targets: empty so far, or one the frame takes
	buf   []byte
	// grow, when set, is asked before buf grows by n bytes (Extractor's
	// budget); false drops the set.
	grow func(n int) bool
	// release returns n bytes of budget.
	release func(n int)
}

// Pending reports whether the scanner is inside a set (holding base64).
func (s *Scanner) Pending() bool { return s.st == targets || s.st == payload || s.st == payEsc }

// Reset forgets any sequence in progress (the pane's output had a gap).
func (s *Scanner) Reset() {
	s.drop()
	s.st = ground
}

// Buffered is the capacity held for a set in progress.
func (s *Scanner) Buffered() int { return cap(s.buf) }

// drop forgets the set in progress and gives its buffer back: a scanner
// outside a set holds nothing.
func (s *Scanner) drop() {
	if s.release != nil && cap(s.buf) > 0 {
		s.release(cap(s.buf))
	}
	s.buf = nil
}

// append adds b to the set's base64, or reports false (oversize, or the
// budget refused): the set is then dropped.
func (s *Scanner) append(b []byte) bool {
	if len(s.buf)+len(b) > MaxPayload {
		return false
	}
	if len(s.buf)+len(b) > cap(s.buf) {
		nc := min(max(2*cap(s.buf), 1024, len(s.buf)+len(b)), MaxPayload)
		if s.grow != nil && !s.grow(nc-cap(s.buf)) {
			return false
		}
		nb := make([]byte, len(s.buf), nc)
		copy(nb, s.buf)
		s.buf = nb
	}
	s.buf = append(s.buf, b...)
	return true
}

func isB64(c byte) bool {
	return c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '+' || c == '/' || c == '='
}

// b64Run is the length of the run of base64 bytes at the start of p.
func b64Run(p []byte) int {
	for i, c := range p {
		if !isB64(c) {
			return i
		}
	}
	return len(p)
}

// Feed scans p, calling emit with the base64 of each complete set taken
// (strictly formed, at most MaxPayload). The slice is valid only during
// the call.
func (s *Scanner) Feed(p []byte, emit func(b64 []byte)) {
	for i := 0; i < len(p); {
		c := p[i]
		switch s.st {
		case ground:
			j := bytes.IndexByte(p[i:], esc)
			if j < 0 {
				return
			}
			i += j + 1
			s.st = escape
			continue
		case escape:
			switch c {
			case ']':
				s.st, s.n = oscNum, 0
			case 'P':
				s.st = dcs
			case 'X', '^', '_':
				s.st = str
			case esc:
				// stays: a new escape
			default:
				s.st = ground
			}
		case oscNum:
			if c == "52;"[s.n] {
				if s.n++; s.n == 3 {
					s.st, s.n, s.taken = targets, 0, true
				}
			} else {
				s.st = str
				continue // c may end it
			}
		case targets:
			switch {
			case c == ';':
				if !s.taken {
					s.st = str
				} else {
					s.st = payload
					s.buf = s.buf[:0]
				}
			case s.n < MaxTargets && (c == 'c' || c == 'p' || c == 'q' || c == 's' || c >= '0' && c <= '7'):
				if s.n == 0 {
					s.taken = false
				}
				if c == 'c' || c == 's' || c == '0' {
					s.taken = true
				}
				s.n++
			default:
				s.st = str
				continue
			}
		case payload:
			if k := b64Run(p[i:]); k > 0 {
				if !s.append(p[i : i+k]) {
					s.drop()
					s.st = str
				}
				i += k
				continue
			}
			switch c {
			case bel:
				s.complete(emit)
				s.st = ground
			case esc:
				s.st = payEsc
			default: // '?' (a query), a control, anything else
				s.drop()
				s.st = str
				continue
			}
		case payEsc:
			if c == '\\' {
				s.complete(emit)
				s.st = ground
			} else {
				s.drop()
				s.st = escape
				continue
			}
		case str:
			j := indexAny4(p[i:])
			if j < 0 {
				return
			}
			i += j
			c = p[i]
			if c == esc {
				s.st = escape
			} else { // BEL, CAN, SUB
				s.st = ground
			}
		case dcs:
			j := bytes.IndexByte(p[i:], esc)
			if j < 0 {
				return
			}
			i += j
			c = p[i]
			s.st = dcsEsc
		case dcsEsc:
			if c == '\\' {
				s.st = ground
			} else {
				s.st = dcs
			}
		}
		if (c == can || c == sub) && s.st != dcs && s.st != dcsEsc {
			// CAN and SUB abort any sequence but a DCS's data (tmux).
			s.drop()
			s.st = ground
		}
		i++
	}
}

// indexAny4 finds the first BEL, ESC, CAN or SUB.
func indexAny4(p []byte) int {
	for i, c := range p {
		if c == bel || c == esc || c == can || c == sub {
			return i
		}
	}
	return -1
}

// complete checks the set's form and emits it; the buffer is then reused
// or released.
func (s *Scanner) complete(emit func([]byte)) {
	if Strict(s.buf) {
		emit(s.buf)
	}
	s.drop()
}

// Strict reports whether b is non-empty strict base64: a multiple of 4,
// '=' only as the last one or two bytes, at most MaxPayload.
func Strict(b []byte) bool {
	n := len(b)
	if n == 0 || n%4 != 0 || n > MaxPayload {
		return false
	}
	pad := 0
	if b[n-1] == '=' {
		pad++
		if b[n-2] == '=' {
			pad++
		}
	}
	return bytes.IndexByte(b[:n-pad], '=') < 0
}

// Text decodes a set's base64 and returns it if it is UTF-8 of at most
// MaxText bytes, not empty, and the base64 is canonical.
func Text(b64 []byte) ([]byte, bool) {
	if !Strict(b64) {
		return nil, false
	}
	out := make([]byte, base64.StdEncoding.DecodedLen(len(b64)))
	n, err := base64.StdEncoding.Strict().Decode(out, b64)
	if err != nil || n == 0 || n > MaxText || !utf8.Valid(out[:n]) {
		return nil, false
	}
	return out[:n], true
}

// Set is the sequence the frame is handed for a copy: the clipboard target
// and the program's base64, BEL-terminated.
func Set(b64 []byte) []byte {
	out := make([]byte, 0, len(b64)+8)
	out = append(out, "\x1b]52;c;"...)
	out = append(out, b64...)
	return append(out, bel)
}

// Extractor scans the output of many panes (one terminal's), each with its
// own Scanner so that one pane's bytes never complete another's sequence.
// It bounds what it holds: at most MaxPanes scanners (the least recently
// fed is forgotten first) and MaxBuffered bytes of base64 in progress
// across them (a set that would pass it is dropped).
type Extractor struct {
	panes    map[string]*paneScanner
	tick     uint64
	buffered int
}

type paneScanner struct {
	Scanner
	last uint64
}

const (
	// MaxPanes bounds the panes followed at once in one terminal.
	MaxPanes = 64
	// MaxBuffered bounds base64 held across one terminal's panes: seven
	// sets of the largest size at once.
	MaxBuffered = 1 << 20
)

// NewExtractor returns an empty Extractor.
func NewExtractor() *Extractor { return &Extractor{panes: map[string]*paneScanner{}} }

// Feed scans pane's next output.
func (x *Extractor) Feed(pane string, p []byte, emit func(b64 []byte)) {
	x.tick++
	ps := x.panes[pane]
	if ps == nil {
		if len(x.panes) >= MaxPanes {
			x.evict()
		}
		ps = &paneScanner{}
		ps.grow = func(n int) bool {
			if x.buffered+n > MaxBuffered {
				return false
			}
			x.buffered += n
			return true
		}
		ps.release = func(n int) { x.buffered -= n }
		x.panes[pane] = ps
	}
	ps.last = x.tick
	ps.Feed(p, emit)
}

// Reset forgets pane's sequence in progress (tmux paused its output).
func (x *Extractor) Reset(pane string) {
	if ps := x.panes[pane]; ps != nil {
		x.forget(pane, ps)
	}
}

func (x *Extractor) forget(pane string, ps *paneScanner) {
	ps.Reset() // gives its buffer back
	delete(x.panes, pane)
}

func (x *Extractor) evict() {
	var oldest string
	var at uint64
	for id, ps := range x.panes {
		if oldest == "" || ps.last < at {
			oldest, at = id, ps.last
		}
	}
	x.forget(oldest, x.panes[oldest])
}

// Buffered is the base64 capacity held across panes.
func (x *Extractor) Buffered() int { return x.buffered }

// Panes is the number of panes followed.
func (x *Extractor) Panes() int { return len(x.panes) }
