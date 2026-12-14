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

type Fingerprint [32]byte

func CertificateFingerprint(der []byte) Fingerprint { return sha256.Sum256(der) }

func (f Fingerprint) X5tS256() string { return EncodeBase64URL(f[:]) }

func (f Fingerprint) Equal(g Fingerprint) bool { return subtle.ConstantTimeCompare(f[:], g[:]) == 1 }

var ErrSDPFingerprint = errors.New("protocol: SDP fingerprint rejected")

const (
	sdpFPPrefix = "a=fingerprint:"
	sdpFPHash   = "sha-256"
	sdpFPHexLen = 32*3 - 1
)

// Lookalike lines some SDP parsers honour (" a=fingerprint:", "a =...") reject
// instead of being ignored. Folding is ASCII-only: Unicode folding would accept
// "ſha-256", which the browser's parser does not.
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

const sdpFPLike = "a=fingerprint"

// Dropping bytes, not characters, matches what the browser module does with UTF-16
// code units: in both only ASCII survives.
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

// A mixed-case value is in neither case.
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

func HumanFingerprint(pub []byte) (string, error) {
	if len(pub) != 32 {
		return "", fieldErr("public_key", "must be 32 bytes")
	}
	h := sha256.Sum256(pub)
	s := humanB32.EncodeToString(h[:])[:20]
	return s[0:4] + "-" + s[4:8] + "-" + s[8:12] + "-" + s[12:16] + "-" + s[16:20], nil
}
