// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package wire

import (
	"strings"
	"time"
)

// The browser's resource frame waits as long (lem-frame.js RELAY_FALLBACK_MS).
const RelayFallbackAfter = 2 * time.Second

// RetireGrace is how long at most a retired PeerConnection waits for its gathering to end. Closed at once, an
// allocation granted late would hold the user's relay quota until coturn's lifetime ends (up to 600 s).
const RetireGrace = 10 * time.Second

// Host candidates come first, one for every address of the machine, which with many container networks
// is more than may be sent. They leave OtherICEPlaces, far more than the servers give, for the reflexive
// and relayed ones, which are what reaches the machine from elsewhere.
const OtherICEPlaces = 20

// coturn's user-quota counts every allocation, and an end allocates once per TURN URL it is given:
// offered at once they cost each end two (Chromium three); in tiers, one.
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
