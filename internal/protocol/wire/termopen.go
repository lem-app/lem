// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package wire

import (
	"cmp"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

// The "open" stream's bounds (catalogue.go): an address, what is around one in the page's line, that
// line, and how long the page has to say that it shows the question.
const (
	MaxOpenAddress = 8 << 10
	MaxOpenAnswer  = 256
	MaxOpenLine    = MaxOpenAddress + MaxOpenAnswer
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

// OpenReturn is where a sign-in sends the browser once it is done: a port of the machine's own that
// the program which asked listens on (RFC 8252, section 7.3).
type OpenReturn struct {
	Host string // localhost, 127.0.0.1 or [::1]
	Port uint16
	Path string
}

var openReturn = regexp.MustCompile(`^http://(localhost|127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})((?:/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*/?)$`)

// OpenReturnOf is where the sign-in at address returns to, by its one redirect_uri; false for one
// that names none of the machine's, or not in this one plain way.
func OpenReturnOf(address string) (r OpenReturn, ok bool) {
	if !OpenAddress(address) || !strings.EqualFold(address[:len("https:")], "https:") {
		return r, false
	}
	address, _, _ = strings.Cut(address, "#")
	_, query, _ := strings.Cut(address, "?")
	var given []string
	for _, p := range strings.Split(query, "&") {
		if v, is := strings.CutPrefix(p, "redirect_uri="); is {
			given = append(given, v)
		}
	}
	if len(given) != 1 {
		return r, false
	}
	to, err := url.PathUnescape(given[0])
	m := openReturn.FindStringSubmatch(to)
	if err != nil || m == nil {
		return r, false
	}
	port, err := strconv.ParseUint(m[2], 10, 16)
	if err != nil {
		return r, false
	}
	return OpenReturn{Host: m[1], Port: uint16(port), Path: cmp.Or(m[3], "/")}, true
}

// String is r as a browser writes it, which names no port 80.
func (r OpenReturn) String() string {
	if r.Port == 80 {
		return "http://" + r.Host + r.Path
	}
	return "http://" + r.Host + ":" + strconv.Itoa(int(r.Port)) + r.Path
}

// Takes says whether address is where the sign-in ended: r itself, with nothing but a query added.
func (r OpenReturn) Takes(address string) bool {
	query, ok := strings.CutPrefix(address, r.String())
	return ok && len(address) <= MaxOpenAddress && openQuery.MatchString(query)
}

var openQuery = regexp.MustCompile(`^(\?[!-"$-~]*)?$`)
