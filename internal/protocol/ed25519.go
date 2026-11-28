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
	"bytes"
	"crypto/ed25519"
	"errors"

	// filippo.io/edwards25519 is the upstream of the Go standard library's
	// internal edwards25519 (same author, BSD-3-Clause). It is needed only
	// because crypto/ed25519 exposes no point decoding, so the small-order
	// and canonical-encoding checks below cannot be written against it.
	"filippo.io/edwards25519"
)

// ErrPublicKey is returned for a public key that strict verification and
// enrollment refuse.
var ErrPublicKey = errors.New("protocol: Ed25519 public key rejected")

// ValidatePublicKey accepts a 32-byte Ed25519 public key only if it is the
// canonical encoding of a curve point that is not of small order. ADR-0002
// §5 requires small-order keys to be refused at enrollment; with one, a
// fixed (R, S) verifies for every message under crypto/ed25519.
func ValidatePublicKey(pub []byte) error {
	if len(pub) != ed25519.PublicKeySize || !strictPoint(pub) {
		return ErrPublicKey
	}
	return nil
}

// VerifyEd25519 is the strict verification ADR-0002 §5 asks for. Beyond
// RFC 8032 cofactorless verification (crypto/ed25519.Verify) it refuses:
//
//   - a public key A or a signature point R that is not canonically encoded
//     or is of small order;
//   - a scalar S that is not below the group order L (non-canonical S).
//
// The browser module (lem-protocol.js) applies the same pre-checks before
// WebCrypto, so the two agree whatever the engine's own policy is.
func VerifyEd25519(pub, msg, sig []byte) bool {
	if len(pub) != ed25519.PublicKeySize || len(sig) != ed25519.SignatureSize {
		return false
	}
	if !strictPoint(pub) || !strictPoint(sig[:32]) {
		return false
	}
	if _, err := new(edwards25519.Scalar).SetCanonicalBytes(sig[32:]); err != nil {
		return false
	}
	return ed25519.Verify(pub, msg, sig)
}

// strictPoint reports whether b canonically encodes a point of the curve
// that is not of small order (its cofactor multiple is not the identity).
func strictPoint(b []byte) bool {
	p, err := new(edwards25519.Point).SetBytes(b)
	if err != nil {
		return false
	}
	if !bytes.Equal(p.Bytes(), b) {
		return false
	}
	return new(edwards25519.Point).MultByCofactor(p).Equal(edwards25519.NewIdentityPoint()) != 1
}
