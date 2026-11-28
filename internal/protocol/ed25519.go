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

// ValidatePublicKey is the check for admitting a key: a device key at
// enrollment, a permit anchor in NewAnchorSet. It accepts a 32-byte Ed25519
// public key only if it canonically encodes a curve point of prime order L.
// ADR-0002 §5 requires small-order keys to be refused: with one, a fixed
// (R, S) verifies for every message under crypto/ed25519. Requiring prime
// order also refuses mixed-order keys (a prime-order point plus a torsion
// component), on which cofactored and cofactorless verifiers, such as a
// WebCrypto engine and Go, could disagree.
func ValidatePublicKey(pub []byte) error {
	if len(pub) != ed25519.PublicKeySize || !strictPoint(pub) {
		return ErrPublicKey
	}
	p, _ := new(edwards25519.Point).SetBytes(pub) // strictPoint decoded it
	q := new(edwards25519.Point).ScalarMult(scalarMinusOne, p)
	if q.Add(q, p).Equal(edwards25519.NewIdentityPoint()) != 1 {
		return ErrPublicKey
	}
	return nil
}

// scalarMinusOne is L - 1. ScalarMult multiplies by the canonical integer
// value, so [L-1]P + P = [L]P, the identity exactly when P has order L
// (for a point that is not of small order).
var scalarMinusOne = func() *edwards25519.Scalar {
	one := make([]byte, 32)
	one[0] = 1
	s, err := edwards25519.NewScalar().SetCanonicalBytes(one)
	if err != nil {
		panic(err)
	}
	return edwards25519.NewScalar().Subtract(edwards25519.NewScalar(), s)
}()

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
