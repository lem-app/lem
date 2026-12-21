// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package lock

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"math/big"
)

// A browser proves with the key its pass names, over the pass as well as what it proves for: a
// proof made under one pass is none under another for the same key.

func proofMessage(domain string, pass, what [32]byte) []byte {
	var w writer
	w.tag(domain)
	return append(append(w.b, pass[:]...), what[:]...)
}

// VerifyConnectionProof checks the browser's signature over a connection's transcript.
func VerifyConnectionProof(pass VerifiedPass, transcript, sig []byte) error {
	if len(transcript) == 0 || len(transcript) > maxTranscript {
		return ErrSize
	}
	return pass.verify(proofMessage(DomainConnection, pass.hash, sha256.Sum256(transcript)), sig)
}

// VerifyOperationProof checks the browser's signature over an operation request's hash.
func VerifyOperationProof(pass VerifiedPass, requestHash [32]byte, sig []byte) error {
	return pass.verify(proofMessage(DomainOperation, pass.hash, requestHash), sig)
}

// VerifySecretProof checks the browser's signature over the hash of a request for the machine's
// operation secret. It is not an operation's proof: whoever holds the secret can seal operations,
// so having asked for one must never pass for having asked for the other.
func VerifySecretProof(pass VerifiedPass, requestHash [32]byte, sig []byte) error {
	return pass.verify(proofMessage(DomainSecret, pass.hash, requestHash), sig)
}

const proofLen = 64

var halfOrder = new(big.Int).Rsh(elliptic.P256().Params().N, 1)

// The signature is r ‖ s, as WebCrypto makes it, with s in the lower half: the browser normalizes
// it, so one message under one signing has one signature.
func (v VerifiedPass) verify(msg, sig []byte) error {
	k, err := parseBrowserKey(v.pass.BrowserKey)
	if err != nil {
		return err
	}
	if len(sig) != proofLen {
		return ErrProof
	}
	r, s := new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])
	if s.Cmp(halfOrder) > 0 {
		return ErrHighS
	}
	sum := sha256.Sum256(msg)
	if !ecdsa.Verify(k, sum[:], r, s) {
		return ErrProof
	}
	return nil
}
