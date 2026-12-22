// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package wire

import (
	"strings"
	"unicode/utf8"
)

// The "open" stream's bounds (catalogue.go): the address, the page's line, and how long the page
// has to say that it shows the question.
const (
	MaxOpenAddress = 8 << 10
	MaxOpenAnswer  = 256
	OpenWaitSecs   = 2
)

// OpenAddress says whether a program may ask for address s to be opened: http or https, with a
// host and no user name or password, so that https://bank.example@evil.example is none. A
// backslash is refused because a browser reads it as a slash. The page's own checks agree on
// protocol/vectors/wire/open-ask.json.
func OpenAddress(s string) bool {
	if len(s) > MaxOpenAddress || !utf8.ValidString(s) {
		return false
	}
	for _, r := range s {
		if r <= ' ' || r == '\\' || r >= 0x7f && r <= 0x9f {
			return false
		}
	}
	scheme, rest, ok := strings.Cut(s, "://")
	if !ok || !strings.EqualFold(scheme, "http") && !strings.EqualFold(scheme, "https") {
		return false
	}
	if i := strings.IndexAny(rest, "/?#"); i >= 0 {
		rest = rest[:i]
	}
	return rest != "" && !strings.Contains(rest, "@")
}
