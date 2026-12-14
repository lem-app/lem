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

package token

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"time"

	"github.com/lem-app/lem/internal/protocol"
)

// crypto/rand.Read never fails on supported platforms (Go 1.24+ crashes instead), so there is
// no error to handle.
func Random(n int) []byte {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return b
}

func Random32() [32]byte {
	var b [32]byte
	_, _ = rand.Read(b[:])
	return b
}

func Secret() string { return protocol.EncodeBase64URL(Random(32)) }

func RandomID16() string { return protocol.EncodeBase64URL(Random(16)) }

func Hash(s []byte) []byte {
	h := sha256.Sum256(s)
	return h[:]
}

func HashString(s string) []byte { return Hash([]byte(s)) }

const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

func ULID(now time.Time) string { return NewID("x", now)[2:] }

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
