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
// "bursts" is the plain flood's lines in bursts: 512 KiB as fast as the
// credit allows, then nothing for 2.5 s, again and again. A burst ends
// within a second and a whole second without output follows it, so
// term.js's slow-WebGL net (three slow seconds running) never trips on a
// software GL, whatever its speed, while megabytes go by (the atlas's
// renewal is counted in bytes).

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

// A "bursts" burst, and the quiet after it.
const (
	burstBytes = 512 << 10
	burstGap   = 2500 * time.Millisecond
)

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

// startFlood starts a flood on a terminal stream (once): kind "flood",
// "glyphs" or "bursts".
func (s *session) startFlood(id uint32, kind string) {
	glyphs := kind == "glyphs"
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
		burst := 0
		for {
			var b strings.Builder
			wait := time.Duration(0)
			if glyphs {
				wait = 20 * time.Millisecond
			}
			if kind == "bursts" && burst >= burstBytes {
				wait = burstGap
				burst = 0
			}
			if wait > 0 {
				select {
				case <-stop:
					return
				case <-time.After(wait):
				}
			}
			if glyphs {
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
			burst += len(chunk)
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
