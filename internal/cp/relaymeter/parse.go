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

// Pinned to coturn 4.19.2 by golden lines. Usernames hold no space (coturn refuses
// one), so a client-chosen username can fill no field after it; a possibly
// truncated line is refused whole.

type Kind int

const (
	Banner Kind = iota + 1
	// The username passed coturn's HMAC check, so its handle is one the CP minted.
	Alloc
	// coturn counts peer bytes only after an authenticated Allocate, but client
	// bytes for every TCP/TLS message, before any authentication.
	Usage
	Closed
	// Logged at every permission a session installs, before any data from that peer
	// can reach the client.
	Perm
)

type Line struct {
	Kind     Kind
	Session  string
	Username string
	Handle   string
	Bytes    int64
	RB, SB   int64
	Peer     bool
	Addr     string
}

// coturn renders a record into 1,024 bytes, newline included, so a longer line
// may have been cut short and its end may be a client's text.
const maxLine = 1023

const prefix = `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{4} INFO `

type Parser struct {
	banner, alloc, usage, closed, perm *regexp.Regexp
}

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
