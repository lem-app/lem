// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"crypto/rand"
	"time"

	"github.com/lem-app/lem/internal/protocol/wire"
)

const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

// newULID is a 26-character ULID (48-bit Unix ms, 80 random bits) in
// canonical upper-case Crockford base32: the envelope id of every
// control message the engine sends.
func newULID() string {
	var b [16]byte
	ms := uint64(time.Now().UnixMilli())
	for i := 5; i >= 0; i-- {
		b[i] = byte(ms)
		ms >>= 8
	}
	_, _ = rand.Read(b[6:])
	// 128 bits as 26 base32 digits: the first digit carries 3 bits.
	var out [26]byte
	var acc uint64
	bits, j := 0, 25
	for i := 15; i >= 0; i-- {
		acc |= uint64(b[i]) << bits
		bits += 8
		for bits >= 5 {
			out[j] = crockford[acc&31]
			acc >>= 5
			bits -= 5
			j--
		}
	}
	out[0] = crockford[acc&7]
	return string(out[:])
}

func env() wire.Envelope { return wire.Envelope{ID: newULID()} }
