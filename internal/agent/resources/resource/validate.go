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

package resource

import (
	"crypto/rand"
	"encoding/binary"
	"fmt"
	"net/netip"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// ID prefixes (§3.1).
const (
	PrefixTerminal  = "trm"
	PrefixApp       = "app"
	PrefixOperation = "op"
)

// crockford is the ULID alphabet: Crockford base32, canonical upper case.
const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

// NewID returns "<prefix>_<ULID>": 48 bits of Unix milliseconds and 80
// random bits, 26 characters whose first is 0-7.
func NewID(prefix string, now time.Time) string {
	var b [16]byte
	binary.BigEndian.PutUint64(b[:8], uint64(now.UnixMilli())<<16)
	if _, err := rand.Read(b[6:]); err != nil {
		panic(fmt.Sprintf("resource: crypto/rand failed: %v", err))
	}
	// 128 bits as 26 base32 digits: the top digit carries 3 bits.
	hi, lo := binary.BigEndian.Uint64(b[:8]), binary.BigEndian.Uint64(b[8:])
	var out [26]byte
	for i := 25; i >= 0; i-- {
		out[i] = crockford[lo&31]
		lo = lo>>5 | hi<<59
		hi >>= 5
	}
	return prefix + "_" + string(out[:])
}

// ParseID reports whether s is exactly "<prefix>_<ULID>" with a canonical
// upper-case Crockford ULID whose first character is 0-7. Nothing else is
// an ID: adoption after state loss relies on this being strict (T38).
func ParseID(prefix, s string) bool {
	ulid, ok := strings.CutPrefix(s, prefix+"_")
	if !ok || len(ulid) != 26 || ulid[0] < '0' || ulid[0] > '7' {
		return false
	}
	for i := 0; i < len(ulid); i++ {
		if strings.IndexByte(crockford, ulid[i]) < 0 {
			return false
		}
	}
	return true
}

// ValidRef reports whether ref names a terminal or app by a well-formed ID
// of its kind's prefix.
func ValidRef(ref Ref) bool {
	switch ref.Kind {
	case KindTerminal:
		return ParseID(PrefixTerminal, ref.ID)
	case KindApp:
		return ParseID(PrefixApp, ref.ID)
	}
	return false
}

// MaxLabelBytes is the label cap (§3.1).
const MaxLabelBytes = 64

// ValidateLabel enforces §3.1 and the wire label format: 1..64 bytes of
// UTF-8, no control or bidi/invisible characters, no '#'. Labels are
// display-only and never reach tmux or a shell.
func ValidateLabel(s string) error {
	if s == "" || len(s) > MaxLabelBytes {
		return Errorf(ErrInvalidArgument, "label must be 1 to 64 bytes", fmt.Sprintf("%d bytes", len(s)))
	}
	if !utf8.ValidString(s) {
		return Errorf(ErrInvalidArgument, "label is not UTF-8", "")
	}
	for _, r := range s {
		if r == '#' || unicode.IsControl(r) || forbiddenDisplay(r) {
			return Errorf(ErrInvalidArgument, "label contains a character that is not allowed", fmt.Sprintf("%U", r))
		}
	}
	return nil
}

// ValidateNewLabel is ValidateLabel for the label a create gives, which
// must also hold something other than white space: a blank name is not a
// name. Stored rows are checked with ValidateLabel only, so a blank label
// made before this rule still loads.
func ValidateNewLabel(s string) error {
	if err := ValidateLabel(s); err != nil {
		return err
	}
	if strings.TrimSpace(s) == "" {
		return Errorf(ErrInvalidArgument, "label must not be blank", "")
	}
	return nil
}

// forbiddenDisplay mirrors the wire text rule beyond controls: format
// characters (bidi, zero-width, BOM), separators other than space, tags
// and noncharacters.
func forbiddenDisplay(r rune) bool {
	switch {
	case unicode.Is(unicode.Cf, r), unicode.Is(unicode.Zl, r), unicode.Is(unicode.Zp, r):
		return true
	case r >= 0xFDD0 && r <= 0xFDEF, r&0xFFFE == 0xFFFE:
		return true
	case r == 0x180E, r == 0x115F, r == 0x1160, r == 0x3164, r == 0xFFA0:
		return true
	}
	return false
}

var (
	loopback4 = netip.MustParseAddr("127.0.0.1")
	loopback6 = netip.MustParseAddr("::1")
)

// IsLoopbackLiteral reports whether a is exactly 127.0.0.1 or ::1: not
// another 127/8 address, not ::ffff:127.0.0.1, not a zoned ::1.
func IsLoopbackLiteral(a netip.Addr) bool { return a == loopback4 || a == loopback6 }

// ValidateUpstream is the loopback resolver's Validate (§4.2), applied on
// create and on load.
func ValidateUpstream(u Upstream) error {
	if u.Kind != UpstreamLoopback {
		return Errorf(ErrNotResolvable, "upstream kind is not supported", string(u.Kind))
	}
	if !IsLoopbackLiteral(u.Addr.Addr()) {
		return Errorf(ErrInvalidArgument, "upstream address must be 127.0.0.1 or ::1", u.Addr.Addr().String())
	}
	if u.Addr.Port() == 0 {
		return Errorf(ErrInvalidArgument, "upstream port must be 1 to 65535", "")
	}
	return nil
}
