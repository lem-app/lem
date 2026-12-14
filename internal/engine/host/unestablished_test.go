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

package host

import (
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

var anIPv4 = regexp.MustCompile(`\b\d{1,3}(\.\d{1,3}){3}\b`)

// A deployment whose STUN does not answer: the engine logged nothing for
// its failed connections. Now each one that never establishes leaves one
// line: why it ended, ICE's state, the servers it was given and the
// candidates of each type on each side, counts only, never an address.
// The "no path" hint only when both sides ended their candidates: a
// connection closed while the browser was still gathering (the tab
// closed, Try again) says nothing of a path.
func TestUnestablishedConnectionIsLogged(t *testing.T) {
	parallel(t)
	const hint = "no STUN or relay candidate on either side, so no path unless both ends share a network"
	for _, c := range []struct {
		name        string
		browserEnds bool
	}{{"both sides ended", true}, {"the browser still gathering", false}} {
		t.Run(c.name, func(t *testing.T) {
			var logs syncBuffer
			h := newHarness(t, harnessOpts{fakeClock: true, logTo: &logs})
			b := h.newBrowser(browserOpts{res: trmA, noAnswer: true})
			h.expect(func(v any) bool { m, ok := v.(*wire.ConnectionOffer); return ok && m.CID == b.cid }, "offer")
			// The engine's gathering complete: its end of candidates.
			h.expect(func(v any) bool {
				m, ok := v.(*wire.ConnectionICE)
				return ok && m.CID == b.cid && m.Candidate == ""
			}, "the engine's end of candidates")
			// The browser's one candidate: a host one, at an address that must
			// not reach the log.
			h.session().send(&wire.ConnectionICE{Envelope: env(), CID: b.cid, Candidate: "candidate:1 1 udp 2130706431 192.0.2.77 50000 typ host"})
			if c.browserEnds {
				h.session().send(&wire.ConnectionICE{Envelope: env(), CID: b.cid, Candidate: ""})
			}
			h.barrier()
			h.clock.Advance(protocol.HandshakeDeadline + time.Second)
			if e := h.expectConnError(b.cid); e.Reason != "lease" {
				t.Fatalf("%+v", e)
			}
			var line string
			waitUntil(t, "the failed attempt logged", func() bool {
				for _, l := range strings.Split(logs.String(), "\n") {
					if strings.Contains(l, "connection "+b.cid+": not established") {
						line = l
						return true
					}
				}
				return false
			})
			for _, want := range []string{
				"not established (the handshake deadline or the lease): ice ",
				"servers stun=0 turn=0",
				"received host=1 srflx=0 prflx=0 relay=0",
			} {
				if !strings.Contains(line, want) {
					t.Errorf("the line lacks %q: %s", want, line)
				}
			}
			if strings.Contains(line, hint) != c.browserEnds {
				t.Errorf("the hint present %v, want %v: %s", !c.browserEnds, c.browserEnds, line)
			}
			if !regexp.MustCompile(`gathered host=\d+ srflx=0 prflx=0 relay=0`).MatchString(line) {
				t.Errorf("gathered: %s", line)
			}
			if anIPv4.MatchString(line) || strings.Contains(logs.String(), "192.0.2.77") || strings.Contains(line, ".local") {
				t.Fatalf("an address in the log: %s", logs.String())
			}
		})
	}
}
