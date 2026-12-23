// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package wire

import (
	"net/netip"
	"regexp"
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
// host as a browser would write it itself but for capitals, so that what is read is what is
// opened: no user name or password (https://bank.example@evil.example), no backslash, which a
// browser reads as a slash, no number or escape a browser turns into another host. The page's own
// checks agree on protocol/vectors/wire/open-ask.json.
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
	return openHost.MatchString(rest) && plainHost(strings.ToLower(openPort.ReplaceAllString(rest, "")))
}

var (
	openPort = regexp.MustCompile(`:([0-9]{1,5})$`)
	openHost = regexp.MustCompile(`^([A-Za-z0-9._-]+|\[[0-9A-Fa-f:]+\])(:([0-9]{1,4}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5]))?$`)
	// A browser takes a host whose last part is one of these for an IPv4 address.
	openNumber = regexp.MustCompile(`(^|\.)([0-9]+|0x[0-9a-f]*)$`)
)

// plainHost takes a name, in ASCII and without the dot that may end it, or an address in the one
// way a browser writes it.
func plainHost(host string) bool {
	if v6, ok := strings.CutPrefix(host, "["); ok {
		a, err := netip.ParseAddr(strings.TrimSuffix(v6, "]"))
		return err == nil && a.Is6() && a.String()+"]" == v6
	}
	if openNumber.MatchString(host) {
		a, err := netip.ParseAddr(host)
		return err == nil && a.Is4()
	}
	return !strings.HasSuffix(host, ".")
}
