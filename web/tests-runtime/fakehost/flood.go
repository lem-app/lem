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

package main

// The browser's SWSP v4 credit, kept as the engine keeps it
// (internal/engine/session/flow.go): every DAT and FIN the fake host sends
// on a stream counts against what the frame has granted (the SYN's 1 MiB,
// then each window_update's max_bytes). Ordinary output only counts; the
// flood waits for credit, as the engine's PTY pump does, so how fast it
// goes is how fast the frame grants credit back.
//
// "flood", typed in a terminal, is `yes` with a counter: 80-column lines as
// fast as the frame's credit allows, until a ^C arrives on stdin, which
// stops it and prints "flood stopped" and a prompt. Logged as "flood":
// {event: start|stop, sent, max} (sent: the stream's bytes sent so far,
// max: what the frame had granted).
//
// "glyphs" is the same, paced (a line every 20 ms) and made to fill the
// WebGL renderer's glyph atlas: every cell a random CJK character in a
// random truecolor foreground and background, so nearly every cell is a
// glyph the atlas has not drawn before (the measurement of its growth).

import (
	"fmt"
	"math/rand/v2"
	"strings"
	"sync"
	"time"
)

type credit struct {
	sent int
	max  int
	wake chan struct{}
}

type credits struct {
	wmu    sync.Mutex // a flood's writes, and the stop message after them
	mu     sync.Mutex
	stream map[uint32]*credit
	flood  map[uint32]chan struct{}
}

func (c *credits) get(id uint32) *credit {
	if c.stream == nil {
		c.stream = map[uint32]*credit{}
	}
	cr := c.stream[id]
	if cr == nil {
		cr = &credit{max: window, wake: make(chan struct{})}
		c.stream[id] = cr
	}
	return cr
}

// sent counts a frame the fake host sent (a SYN costs nothing).
func (s *session) creditSent(id uint32, flags uint16, n int) {
	if id == 0 || flags&flagSYN != 0 {
		return
	}
	s.cred.mu.Lock()
	s.cred.get(id).sent += n
	s.cred.mu.Unlock()
}

// windowUpdate is the frame's window_update: it may be sent up to max.
func (s *session) windowUpdate(id uint32, max int) {
	s.cred.mu.Lock()
	defer s.cred.mu.Unlock()
	cr := s.cred.get(id)
	if max <= cr.max {
		return
	}
	cr.max = max
	close(cr.wake)
	cr.wake = make(chan struct{})
}

// waitCredit waits until n more bytes may be sent on id, or stop closes
// (false).
func (s *session) waitCredit(id uint32, n int, stop <-chan struct{}) bool {
	for {
		s.cred.mu.Lock()
		cr := s.cred.get(id)
		if cr.sent+n <= cr.max {
			s.cred.mu.Unlock()
			return true
		}
		wake := cr.wake
		s.cred.mu.Unlock()
		select {
		case <-wake:
		case <-stop:
			return false
		}
	}
}

func (s *session) creditState(id uint32) (sent, max int) {
	s.cred.mu.Lock()
	defer s.cred.mu.Unlock()
	cr := s.cred.get(id)
	return cr.sent, cr.max
}

// glyphLine is one line of "glyphs": 39 wide cells, each new.
func glyphLine() string {
	var b strings.Builder
	for i := 0; i < 39; i++ {
		fmt.Fprintf(&b, "\x1b[38;2;%d;%d;%dm\x1b[48;2;%d;%d;%dm%c", rand.IntN(256), rand.IntN(256), rand.IntN(256),
			rand.IntN(256), rand.IntN(256), rand.IntN(256), rune(0x4e00+rand.IntN(0x9fff-0x4e00)))
	}
	b.WriteString("\x1b[0m\r\n")
	return b.String()
}

// glyphBurstLines is how many glyph lines "glyphburst" writes, in one write:
// at most 1.6 KB a line, under term.js's SLOW_GPU.backlog (64 KiB) in all,
// so the output waiting for xterm never reaches it.
const glyphBurstLines = 30

// glyphBurst is "glyphburst <tag>": glyphBurstLines lines of new glyphs at
// once, then "burst <tag> done" (the test's mark that this burst is in) and
// a prompt. Its output arrives within one of term.js's SLOW_GPU windows (or
// two, if it straddles their edge), however slow the GL, so bursts a quiet
// window apart never trip the slow-WebGL net (SLOW_GPU.windows slow windows
// running), as a paced flood stopped by the test's ^C did under load: its
// output, the ^C's round trip and the backlog spanned three windows.
func glyphBurst(tag string) string {
	var b strings.Builder
	for i := 0; i < glyphBurstLines; i++ {
		b.WriteString(glyphLine())
	}
	fmt.Fprintf(&b, "burst %s done\r\n$ ", tag)
	return b.String()
}

// startFlood starts the flood on a terminal stream (once); glyphs: the
// paced glyph flood.
func (s *session) startFlood(id uint32, glyphs bool) {
	s.cred.mu.Lock()
	if s.cred.flood == nil {
		s.cred.flood = map[uint32]chan struct{}{}
	}
	if _, on := s.cred.flood[id]; on {
		s.cred.mu.Unlock()
		return
	}
	stop := make(chan struct{})
	s.cred.flood[id] = stop
	s.cred.mu.Unlock()
	sent, max := s.creditState(id)
	logbook.add("flood", map[string]any{"machine": s.c.m.id, "terminal": s.claims.Res, "event": "start", "sent": sent, "max": max})
	go func() {
		n := 0
		for {
			var b strings.Builder
			if glyphs {
				select {
				case <-stop:
					return
				case <-time.After(20 * time.Millisecond):
				}
				b.WriteString(glyphLine())
			}
			for !glyphs && b.Len() < 16000 {
				n++
				fmt.Fprintf(&b, "flood %08d %s\r\n", n, strings.Repeat("y", 64))
			}
			chunk := b.String()
			if !s.waitCredit(id, len(chunk)+1, stop) {
				return
			}
			s.mu.Lock()
			closed := s.closed
			s.mu.Unlock()
			if closed {
				return
			}
			s.cred.wmu.Lock()
			select {
			case <-stop:
				s.cred.wmu.Unlock()
				return
			default:
			}
			s.termWrite(id, chunk)
			s.cred.wmu.Unlock()
		}
	}()
}

// stopFlood ends a flood on id (a ^C): false if none was running.
func (s *session) stopFlood(id uint32) bool {
	s.cred.mu.Lock()
	stop, on := s.cred.flood[id]
	if on {
		delete(s.cred.flood, id)
		close(stop)
	}
	s.cred.mu.Unlock()
	if !on {
		return false
	}
	sent, max := s.creditState(id)
	logbook.add("flood", map[string]any{"machine": s.c.m.id, "terminal": s.claims.Res, "event": "stop", "sent": sent, "max": max})
	s.cred.wmu.Lock()
	s.termWrite(id, "^C\r\nflood stopped\r\n$ ")
	s.cred.wmu.Unlock()
	return true
}
