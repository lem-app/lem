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

// Package token makes the control plane's random values and identifiers,
// and the hashes it stores in their place.
package token

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"time"

	"github.com/lem-app/lem/internal/protocol"
)

// Random returns n bytes from crypto/rand. crypto/rand.Read never fails on
// supported platforms (Go 1.24+ crashes the program instead), so there is no
// error to handle.
func Random(n int) []byte {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return b
}

// Random32 returns 32 random bytes as an array.
func Random32() [32]byte {
	var b [32]byte
	_, _ = rand.Read(b[:])
	return b
}

// Secret returns base64url (unpadded) of 32 random bytes: the session and
// preauth cookies, device codes, continuity tokens.
func Secret() string { return protocol.EncodeBase64URL(Random(32)) }

// RandomID16 returns base64url of 16 random bytes, the 22-character grammar
// of jti, cid and sid (ADR-0002 §8.1).
func RandomID16() string { return protocol.EncodeBase64URL(Random(16)) }

// Hash is SHA-256 of s: what the store keeps for a secret it only compares.
func Hash(s []byte) []byte {
	h := sha256.Sum256(s)
	return h[:]
}

// HashString is Hash of the string's bytes.
func HashString(s string) []byte { return Hash([]byte(s)) }

const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

// ULID returns a bare 26-character ULID (the wire envelope id).
func ULID(now time.Time) string { return NewID("x", now)[2:] }

// NewID returns prefix_ULID: 48 bits of milliseconds and 80 random bits in
// canonical upper-case Crockford base32, the shape of ADR-0002's examples
// (u_01J…, t_01J…, m_01J…).
func NewID(prefix string, now time.Time) string {
	var b [16]byte
	binary.BigEndian.PutUint64(b[0:8], uint64(now.UnixMilli())<<16)
	_, _ = rand.Read(b[6:])
	// 128 bits → 26 characters, 5 bits each, the first carrying 3.
	out := make([]byte, 26)
	hi := binary.BigEndian.Uint64(b[0:8])
	lo := binary.BigEndian.Uint64(b[8:16])
	for i := 25; i >= 0; i-- {
		out[i] = crockford[lo&31]
		lo = lo>>5 | hi<<59
		hi >>= 5
	}
	return prefix + "_" + string(out)
}
