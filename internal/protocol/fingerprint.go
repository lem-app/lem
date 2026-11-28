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

package protocol

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base32"
	"errors"
	"strings"
)

// Fingerprint is the SHA-256 of a DTLS certificate's DER encoding: the
// value of an SDP a=fingerprint:sha-256 line and of a permit's
// cnf.x5t#S256.
type Fingerprint [32]byte

// CertificateFingerprint hashes a certificate's DER bytes.
func CertificateFingerprint(der []byte) Fingerprint { return sha256.Sum256(der) }

// X5tS256 is the permit's cnf encoding of f: base64url without padding.
func (f Fingerprint) X5tS256() string { return EncodeBase64URL(f[:]) }

// Equal compares in constant time.
func (f Fingerprint) Equal(g Fingerprint) bool { return subtle.ConstantTimeCompare(f[:], g[:]) == 1 }

// ErrSDPFingerprint is returned for every SDP the §5 grammar rejects.
var ErrSDPFingerprint = errors.New("protocol: SDP fingerprint rejected")

const (
	sdpFPPrefix = "a=fingerprint:"
	sdpFPHash   = "sha-256"
	sdpFPHexLen = 32*3 - 1 // HH(:HH){31}
)

// ParseSDPFingerprint applies the ADR-0002 §5 grammar to a whole SDP:
//
//  1. split on LF and strip one trailing CR from each line; any other CR
//     rejects the SDP;
//  2. a line is a fingerprint line if, with every byte outside 0x21-0x7e
//     removed and A-Z folded to a-z, it starts with "a=fingerprint", at
//     session or media level alike. This catches the lookalikes some SDP
//     parsers honour (" a=fingerprint:", "a =...", "a=fingerprint :", a
//     no-break space in front), so they reject instead of being ignored;
//  3. every fingerprint line must be exactly "a=fingerprint:sha-256 <hex>",
//     with the prefix and "sha-256" in any case, <hex> HH(:HH){31}, and no
//     other whitespace;
//  4. there must be at least one, and all must carry the same value.
//
// Case folding is ASCII-only on purpose: Unicode folding (strings.EqualFold)
// would accept "\u017fha-256" (U+017F LATIN SMALL LETTER LONG S folds to
// s), which the browser's parser does not, and the two sides must agree
// byte for byte.
func ParseSDPFingerprint(sdp string) (Fingerprint, error) {
	var fp Fingerprint
	found := false
	for _, line := range strings.Split(sdp, "\n") {
		line = strings.TrimSuffix(line, "\r")
		if strings.IndexByte(line, '\r') >= 0 {
			return Fingerprint{}, ErrSDPFingerprint
		}
		if !fingerprintLike(line) {
			continue
		}
		if len(line) < len(sdpFPPrefix) || !asciiEqualFold(line[:len(sdpFPPrefix)], sdpFPPrefix) {
			return Fingerprint{}, ErrSDPFingerprint
		}
		v, ok := parseFingerprintValue(line[len(sdpFPPrefix):])
		if !ok {
			return Fingerprint{}, ErrSDPFingerprint
		}
		if found && v != fp {
			return Fingerprint{}, ErrSDPFingerprint
		}
		fp, found = v, true
	}
	if !found {
		return Fingerprint{}, ErrSDPFingerprint
	}
	return fp, nil
}

// sdpFPLike is what rule 2 looks for after normalisation.
const sdpFPLike = "a=fingerprint"

// fingerprintLike reports whether line, with every byte outside 0x21-0x7e
// dropped and A-Z folded, starts with "a=fingerprint". Dropping bytes (not
// characters) is what the browser module does with UTF-16 code units: in
// both, only ASCII survives, so the two agree.
func fingerprintLike(line string) bool {
	n := 0
	for i := 0; i < len(line) && n < len(sdpFPLike); i++ {
		c := line[i]
		if c < 0x21 || c > 0x7e {
			continue
		}
		if asciiLower(c) != sdpFPLike[n] {
			return false
		}
		n++
	}
	return n == len(sdpFPLike)
}

// parseFingerprintValue parses "<hash> <hex>". The hex digits must be all
// upper case or all lower case: ADR-0002 §5 says "in either case", and a
// mixed-case value is in neither (see the implementation notes).
func parseFingerprintValue(s string) (Fingerprint, bool) {
	var fp Fingerprint
	if len(s) != len(sdpFPHash)+1+sdpFPHexLen {
		return fp, false
	}
	if !asciiEqualFold(s[:len(sdpFPHash)], sdpFPHash) || s[len(sdpFPHash)] != ' ' {
		return fp, false
	}
	hex := s[len(sdpFPHash)+1:]
	sawUpper, sawLower := false, false
	for i := 0; i < 32; i++ {
		if i > 0 && hex[3*i-1] != ':' {
			return fp, false
		}
		hi, u1, l1, ok1 := hexNibble(hex[3*i])
		lo, u2, l2, ok2 := hexNibble(hex[3*i+1])
		if !ok1 || !ok2 {
			return fp, false
		}
		sawUpper = sawUpper || u1 || u2
		sawLower = sawLower || l1 || l2
		fp[i] = hi<<4 | lo
	}
	if sawUpper && sawLower {
		return fp, false
	}
	return fp, true
}

func hexNibble(c byte) (v byte, upper, lower, ok bool) {
	switch {
	case c >= '0' && c <= '9':
		return c - '0', false, false, true
	case c >= 'A' && c <= 'F':
		return c - 'A' + 10, true, false, true
	case c >= 'a' && c <= 'f':
		return c - 'a' + 10, false, true, true
	}
	return 0, false, false, false
}

// asciiEqualFold compares a and b, folding only A-Z to a-z.
func asciiEqualFold(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := 0; i < len(a); i++ {
		if asciiLower(a[i]) != asciiLower(b[i]) {
			return false
		}
	}
	return true
}

func asciiLower(c byte) byte {
	if c >= 'A' && c <= 'Z' {
		return c + ('a' - 'A')
	}
	return c
}

var humanB32 = base32.StdEncoding.WithPadding(base32.NoPadding)

// HumanFingerprint is the key fingerprint shown to people (§5): the first
// 20 characters of the unpadded upper-case RFC 4648 base32 of
// SHA-256(raw public key), as XXXX-XXXX-XXXX-XXXX-XXXX.
func HumanFingerprint(pub []byte) (string, error) {
	if len(pub) != 32 {
		return "", fieldErr("public_key", "must be 32 bytes")
	}
	h := sha256.Sum256(pub)
	s := humanB32.EncodeToString(h[:])[:20]
	return s[0:4] + "-" + s[4:8] + "-" + s[8:12] + "-" + s[12:16] + "-" + s[16:20], nil
}
