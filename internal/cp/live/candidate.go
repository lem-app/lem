// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live

import (
	"net/netip"
	"regexp"
	"strconv"
	"strings"
)

// Two IPv6 addresses, the longest foundation and ufrag RFC 8839 allows and the extensions browsers
// add come to under 500.
const MaxCandidateBytes = 512

var (
	iceChars  = regexp.MustCompile(`^[A-Za-z0-9+/]{1,32}$`)
	iceToken  = regexp.MustCompile("^[A-Za-z0-9.!%*_+`'~-]+$")
	hostName  = regexp.MustCompile(`^[A-Za-z0-9.-]{4,}$`)
	numerals  = regexp.MustCompile(`^[0-9]+$`)
	visible   = regexp.MustCompile(`^[!-~]*$`)
	addresses = map[string]func(string) bool{"raddr": isICEAddress, "rport": func(s string) bool { return within(s, 0, 65535) }}
)

// isCandidate is the grammar of RFC 8839, section 5.1, and an empty one, which ends them.
func isCandidate(s string) bool {
	if s == "" {
		return true
	}
	s, ok := strings.CutPrefix(s, "candidate:")
	f := strings.Split(s, " ")
	if !ok || len(s)+len("candidate:") > MaxCandidateBytes || len(f) < 8 || len(f)%2 != 0 {
		return false
	}
	if !iceChars.MatchString(f[0]) || !within(f[1], 1, 256) || !iceToken.MatchString(f[2]) ||
		// Up to 2^31-1 there; the engine's parser takes any 32 bits.
		!within(f[3], 0, 1<<32-1) || !isICEAddress(f[4]) || !within(f[5], 0, 65535) || f[6] != "typ" || !iceToken.MatchString(f[7]) {
		return false
	}
	for ext := f[8:]; len(ext) > 0; ext = ext[2:] {
		if is := addresses[ext[0]]; is != nil && !is(ext[1]) || !iceToken.MatchString(ext[0]) || !visible.MatchString(ext[1]) {
			return false
		}
	}
	return true
}

func within(s string, low, high uint64) bool {
	n, err := strconv.ParseUint(s, 10, 64)
	return err == nil && numerals.MatchString(s) && len(s) <= 10 && low <= n && n <= high
}

func isICEAddress(s string) bool {
	if a, err := netip.ParseAddr(s); err == nil {
		return a.Zone() == ""
	}
	return hostName.MatchString(s) && strings.Trim(s, ".") != ""
}
