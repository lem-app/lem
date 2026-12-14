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

// Credit is kept as the engine keeps it (internal/engine/session/flow.go): keep the two in step.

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
	wmu    sync.Mutex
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

func (s *session) creditSent(id uint32, flags uint16, n int) {
	if id == 0 || flags&flagSYN != 0 {
		return
	}
	s.cred.mu.Lock()
	s.cred.get(id).sent += n
	s.cred.mu.Unlock()
}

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

func glyphLine() string {
	var b strings.Builder
	for i := 0; i < 39; i++ {
		fmt.Fprintf(&b, "\x1b[38;2;%d;%d;%dm\x1b[48;2;%d;%d;%dm%c", rand.IntN(256), rand.IntN(256), rand.IntN(256),
			rand.IntN(256), rand.IntN(256), rand.IntN(256), rune(0x4e00+rand.IntN(0x9fff-0x4e00)))
	}
	b.WriteString("\x1b[0m\r\n")
	return b.String()
}

// Under term.js's SLOW_GPU.backlog (64 KiB) in all, so the output waiting for xterm never reaches it.
const glyphBurstLines = 30

// One write arrives within one or two SLOW_GPU windows however slow the GL, so bursts a quiet window apart
// never trip the slow-WebGL net.
func glyphBurst(tag string) string {
	var b strings.Builder
	for i := 0; i < glyphBurstLines; i++ {
		b.WriteString(glyphLine())
	}
	fmt.Fprintf(&b, "burst %s done\r\n$ ", tag)
	return b.String()
}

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
