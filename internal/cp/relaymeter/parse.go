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

package relaymeter

import (
	"regexp"
	"strconv"
)

// The grammar of coturn's log lines that count (ADR-0006 Appendix C.3),
// pinned to coturn 4.19.2 by golden lines (testdata/golden-4.19.2.log,
// re-captured at every coturn bump). A line counts only if it starts with
// coturn's own prefix, an ISO timestamp and the level INFO, and then is
// exactly one of four messages, each but the banner ending in coturn's
// "(session <18 digits>)". Usernames hold no space (coturn refuses one,
// ns_turn_utils.c is_secure_string), so a client-chosen username can fill
// no field after it; a line coturn may have truncated is refused whole.

// Kind is what a counted line says.
type Kind int

const (
	// Banner: "Coturn Version …", a new coturn process; its session IDs
	// start again.
	Banner Kind = iota + 1
	// Alloc: "allocation new", plain or TLS: the session's username
	// passed coturn's HMAC check, so its handle is one the CP minted.
	Alloc
	// Usage: "usage" or "peer usage", a delta of rb + sb. Peer tells them
	// apart: coturn counts peer bytes only on a relay endpoint, which exists
	// only after an authenticated Allocate (ns_turn_server.c:2268, 2325,
	// 3375, 4660); client bytes it counts for every message a TCP or TLS
	// client sends, before any authentication (:5149-5153).
	Usage
	// Closed: "closed (2nd stage)", after the session's final usage.
	Closed
	// Perm: "peer <address> lifetime updated", logged at every permission
	// a session installs or refreshes, by CreatePermission or ChannelBind
	// (ns_turn_server.c:1034, from :3409 and :1056), before any data from
	// that peer can reach the client.
	Perm
)

// Line is one counted line.
type Line struct {
	Kind     Kind
	Session  string // 18 digits; "" for a banner
	Username string // Alloc: <expiry>:<handle>; Usage and Closed: as logged
	Handle   string // Alloc only
	Bytes    int64  // Usage only: rb + sb
	RB, SB   int64  // Usage only: received and sent bytes
	Peer     bool   // Usage only: a "peer usage" line
	Addr     string // Perm only: the permitted peer address, as coturn prints it
}

// maxLine: coturn renders a record into 1,024 bytes, newline included
// (ns_turn_utils.c turn_log_func_default), so a line of 1,023 bytes or
// more may have been cut short, and its end may be a client's text.
const maxLine = 1023

const prefix = `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{4} INFO `

// Parser parses lines for one realm.
type Parser struct {
	banner, alloc, usage, closed, perm *regexp.Regexp
}

// NewParser returns a parser for coturn's configured realm.
func NewParser(realm string) *Parser {
	r := regexp.QuoteMeta(realm)
	return &Parser{
		banner: regexp.MustCompile(prefix + `Coturn Version Coturn-[0-9][0-9.]* '[^']*'$`),
		alloc: regexp.MustCompile(prefix + `allocation new, realm=<` + r + `>, username=<(\d{1,20}:([a-z2-7]{16}))>, ` +
			`lifetime=\d+(?:, cipher=\S+, method=\S+)? \(session (\d{18})\)$`),
		usage: regexp.MustCompile(prefix + `(peer )?usage: realm=<` + r + `>, username=<([^ ]*)>, ` +
			`rp=\d+, rb=(\d{1,15}), sp=\d+, sb=(\d{1,15}) \(session (\d{18})\)$`),
		closed: regexp.MustCompile(prefix + `closed \(2nd stage\), user <([^ ]*)> realm <` + r + `> .* \(session (\d{18})\)$`),
		perm:   regexp.MustCompile(prefix + `peer ([0-9a-fA-F.:\[\]]{2,64}) lifetime updated: \d+ \(session (\d{18})\)$`),
	}
}

// Parse returns the line's meaning, or false for a line that does not
// count.
func (p *Parser) Parse(s string) (Line, bool) {
	if len(s) >= maxLine {
		return Line{}, false
	}
	if g := p.alloc.FindStringSubmatch(s); g != nil {
		return Line{Kind: Alloc, Username: g[1], Handle: g[2], Session: g[3]}, true
	}
	if g := p.usage.FindStringSubmatch(s); g != nil {
		rb, _ := strconv.ParseInt(g[3], 10, 64)
		sb, _ := strconv.ParseInt(g[4], 10, 64)
		return Line{Kind: Usage, Peer: g[1] != "", Username: g[2], Bytes: rb + sb, RB: rb, SB: sb, Session: g[5]}, true
	}
	if g := p.closed.FindStringSubmatch(s); g != nil {
		return Line{Kind: Closed, Username: g[1], Session: g[2]}, true
	}
	if g := p.perm.FindStringSubmatch(s); g != nil {
		return Line{Kind: Perm, Addr: g[1], Session: g[2]}, true
	}
	if p.banner.MatchString(s) {
		return Line{Kind: Banner}, true
	}
	return Line{}, false
}
