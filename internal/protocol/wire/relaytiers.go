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

package wire

import (
	"strings"
	"time"
)

// RelayFallbackAfter is how long an end of a relay-only connection waits
// for a relay candidate over UDP before it gathers over TCP and TLS
// instead (ADR-0015 §7.7). A UDP allocation takes two round trips to the
// relay; this leaves room for a few retransmissions. The browser's
// resource frame waits as long (lem-frame.js RELAY_FALLBACK_MS).
const RelayFallbackAfter = 2 * time.Second

// RelayTiers splits a relay-only connection's ICE servers in the order an
// end gathers on them (ADR-0015 §7.7): first the turn: URLs over UDP, then,
// only if they gave no relay candidate within RelayFallbackAfter, the
// turn:?transport=tcp and turns: ones. coturn's user-quota counts every
// allocation, and an end allocates once per TURN URL it is given, so
// offering both at once cost each end two (Chromium three); in tiers it
// costs one, and a network that blocks UDP still reaches the relay over
// TLS. STUN entries go into both tiers (a relay-only end gathers no
// server-reflexive candidate anyway). ok is false when either tier has no
// TURN URL: then the servers are used as they are, all at once.
func RelayTiers(servers []ICEServer) (first, fallback []ICEServer, ok bool) {
	var udpN, otherN int
	for _, s := range servers {
		var stun, udp, other []string
		for _, u := range s.URLs {
			switch RelayURLTier(u) {
			case 0:
				stun = append(stun, u)
			case 1:
				udp = append(udp, u)
			default:
				other = append(other, u)
			}
		}
		if len(stun) > 0 {
			first = append(first, ICEServer{URLs: stun, Username: s.Username, Credential: s.Credential})
			fallback = append(fallback, ICEServer{URLs: stun, Username: s.Username, Credential: s.Credential})
		}
		if len(udp) > 0 {
			first = append(first, ICEServer{URLs: udp, Username: s.Username, Credential: s.Credential})
		}
		if len(other) > 0 {
			fallback = append(fallback, ICEServer{URLs: other, Username: s.Username, Credential: s.Credential})
		}
		udpN += len(udp)
		otherN += len(other)
	}
	if udpN == 0 || otherN == 0 {
		return nil, nil, false
	}
	return first, fallback, true
}

// RelayURLTier is an ICE server URL's tier: 0 for stun: and stuns:, 1 for
// turn: over UDP (transport=udp, or no transport, which is UDP), 2 for
// turn: over TCP and for turns:.
func RelayURLTier(u string) int {
	scheme, rest, _ := strings.Cut(strings.ToLower(u), ":")
	switch scheme {
	case "stun", "stuns":
		return 0
	case "turn":
		_, query, _ := strings.Cut(rest, "?")
		for _, kv := range strings.Split(query, "&") {
			if k, v, _ := strings.Cut(kv, "="); k == "transport" && v != "udp" {
				return 2
			}
		}
		return 1
	}
	return 2
}
