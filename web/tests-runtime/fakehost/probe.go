// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

// For the echo-delivery measurement (tests/specs/echo-delivery.spec.ts) only:
// a steady stream of plain lines, and a second data channel that sends back
// what it is sent, so a spec can hand that channel to other code than the
// frame's and time it against the frame's own path over the same transport.

import (
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/pion/webrtc/v4"
)

// "stream <lines> <ms>" writes that many lines every that many milliseconds
// until ^C; "echoprobe" opens the channel. True when cmd was one of them.
func (s *session) probeCommand(id uint32, cmd, echo string) bool {
	if cmd == "echoprobe" {
		dc, err := s.pc.CreateDataChannel("lemprobe", nil)
		if err != nil {
			s.termWrite(id, echo+"probe failed\r\n$ ")
			return true
		}
		dc.OnMessage(func(msg webrtc.DataChannelMessage) { _ = dc.Send(msg.Data) })
		s.termWrite(id, echo+"probe on\r\n$ ")
		return true
	}
	f := strings.Fields(cmd)
	if len(f) != 3 || f[0] != "stream" {
		return false
	}
	lines, err1 := strconv.Atoi(f[1])
	ms, err2 := strconv.Atoi(f[2])
	if err1 != nil || err2 != nil || lines < 1 || lines > 1000 || ms < 1 || ms > 1000 {
		return false
	}
	s.termWrite(id, echo)
	s.cred.mu.Lock()
	if s.cred.flood == nil {
		s.cred.flood = map[uint32]chan struct{}{}
	}
	if _, on := s.cred.flood[id]; on {
		s.cred.mu.Unlock()
		return true
	}
	stop := make(chan struct{})
	s.cred.flood[id] = stop
	s.cred.mu.Unlock()
	go func() {
		tick := time.NewTicker(time.Duration(ms) * time.Millisecond)
		defer tick.Stop()
		n := 0
		for {
			select {
			case <-stop:
				return
			case <-tick.C:
			}
			var b strings.Builder
			for i := 0; i < lines; i++ {
				n++
				fmt.Fprintf(&b, "out %08d the quick brown fox jumps over the lazy dog 0123456789\r\n", n)
			}
			chunk := b.String()
			if !s.waitCredit(id, len(chunk)+1, stop) {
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
	return true
}
