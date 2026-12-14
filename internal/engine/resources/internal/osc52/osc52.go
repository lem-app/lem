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

// 8-bit C1 controls are not taken: tmux reads the pane as UTF-8 and does not treat 0x9d or 0x9c as controls.
// Follows tmux's input.c on what is an OSC (ESC starts a new escape except inside a DCS; CAN and SUB abort),
// and is stricter where it differs. A query ('?') is never taken: nothing here can answer it.
package osc52

import (
	"bytes"
	"encoding/base64"
	"unicode/utf8"
)

const (
	// Must stay in step with the frame's cap, term.js PROGRAM_COPY.maxBytes.
	MaxText    = 100 * 1024
	MaxPayload = (MaxText + 2) / 3 * 4
	MaxTargets = 16

	esc = 0x1b
	bel = 0x07
	can = 0x18
	sub = 0x1a
)

type state uint8

const (
	ground state = iota
	escape
	oscNum
	targets
	payload
	payEsc
	str // an OSC not taken, SOS, PM or APC: until BEL, ESC, CAN or SUB
	dcs // a DCS: only ESC \ ends it
	dcsEsc
)

type Scanner struct {
	st      state
	n       int  // oscNum: bytes of "52;" matched; targets: targets seen
	taken   bool // targets: empty so far, or one the frame takes
	buf     []byte
	grow    func(n int) bool
	release func(n int)
}

func (s *Scanner) Pending() bool { return s.st == targets || s.st == payload || s.st == payEsc }

func (s *Scanner) Reset() {
	s.drop()
	s.st = ground
}

func (s *Scanner) Buffered() int { return cap(s.buf) }

func (s *Scanner) drop() {
	if s.release != nil && cap(s.buf) > 0 {
		s.release(cap(s.buf))
	}
	s.buf = nil
}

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

func b64Run(p []byte) int {
	for i, c := range p {
		if !isB64(c) {
			return i
		}
	}
	return len(p)
}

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
			default:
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
			} else {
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
			// CAN and SUB abort any sequence but a DCS's data, as in tmux.
			s.drop()
			s.st = ground
		}
		i++
	}
}

func indexAny4(p []byte) int {
	for i, c := range p {
		if c == bel || c == esc || c == can || c == sub {
			return i
		}
	}
	return -1
}

func (s *Scanner) complete(emit func([]byte)) {
	if Strict(s.buf) {
		emit(s.buf)
	}
	s.drop()
}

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

func Set(b64 []byte) []byte {
	out := make([]byte, 0, len(b64)+8)
	out = append(out, "\x1b]52;c;"...)
	out = append(out, b64...)
	return append(out, bel)
}

// One Scanner per pane, so one pane's bytes never complete another's sequence.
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
	MaxPanes    = 64
	MaxBuffered = 1 << 20
)

func NewExtractor() *Extractor { return &Extractor{panes: map[string]*paneScanner{}} }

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

func (x *Extractor) Reset(pane string) {
	if ps := x.panes[pane]; ps != nil {
		x.forget(pane, ps)
	}
}

func (x *Extractor) forget(pane string, ps *paneScanner) {
	ps.Reset()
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

func (x *Extractor) Buffered() int { return x.buffered }

func (x *Extractor) Panes() int { return len(x.panes) }
