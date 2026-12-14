// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"bytes"
	"crypto/ed25519"
	"errors"

	// Needed only because crypto/ed25519 exposes no point decoding.
	"filippo.io/edwards25519"
)

var ErrPublicKey = errors.New("protocol: Ed25519 public key rejected")

// Small-order keys must be refused: with one, a fixed (R, S) verifies for every message. Prime order
// also refuses mixed-order keys, on which cofactored and cofactorless verifiers (WebCrypto, Go)
// could disagree.
func ValidatePublicKey(pub []byte) error {
	if len(pub) != ed25519.PublicKeySize || !strictPoint(pub) {
		return ErrPublicKey
	}
	p, _ := new(edwards25519.Point).SetBytes(pub)
	q := new(edwards25519.Point).ScalarMult(scalarMinusOne, p)
	if q.Add(q, p).Equal(edwards25519.NewIdentityPoint()) != 1 {
		return ErrPublicKey
	}
	return nil
}

// ScalarMult multiplies by the canonical integer value, so [L-1]P + P is the identity exactly
// when P has order L.
var scalarMinusOne = func() *edwards25519.Scalar {
	one := make([]byte, 32)
	one[0] = 1
	s, err := edwards25519.NewScalar().SetCanonicalBytes(one)
	if err != nil {
		panic(err)
	}
	return edwards25519.NewScalar().Subtract(edwards25519.NewScalar(), s)
}()

// lem-protocol.js applies the same pre-checks before WebCrypto, so the two agree whatever the engine's policy.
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
