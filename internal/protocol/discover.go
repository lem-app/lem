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
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
)

// The sealed answer of app.discover (ADR-0004 §4.4). Operations travel
// through the control plane, which relays operation.result; the list of a
// machine's listening ports, their owners and process names is the
// owner's and must not be readable there. So the dashboard makes a P-256
// key pair for each request and puts the public key in the document
// (reply_key), and the engine seals its answer to it: ECDH with a fresh
// ephemeral key, HKDF-SHA256, AES-256-GCM. The CP relays bytes it cannot
// read; the private key never leaves the page that asked.
//
//	Z      = ECDH(e, R)                       (32 bytes, the shared X)
//	okm    = HKDF-SHA256(Z, salt = E ‖ R, info = DiscoverInfo ‖ 0x00 ‖ key, 44)
//	sealed = E ‖ AES-256-GCM(okm[:32], nonce = okm[32:44], plaintext, aad = "")
//
// R is reply_key and E the ephemeral public key, both uncompressed (65
// bytes); key is the operation's idempotency key, so an answer is bound to
// the request it answers. Each seal uses a fresh e, so a key and nonce are
// never used twice. Vectors: protocol/app-discover-v1-vectors.json.
//
// What it protects against: a passive or honest-but-curious control plane
// (the relay, its logs and database, operators reading traffic), which
// cannot read the list.
//
// What it does not protect against: an active, compromised control plane,
// against which it gives neither confidentiality nor integrity. The CP
// holds the operation-permit signing key, so it can mint its own
// app.discover with its own reply_key and read the answer, with no page
// involved; it serves the dashboard's code, so it could swap the key; and
// the seal authenticates nothing about the sender, so knowing reply_key
// (it is in the clear request) it can seal a forged list to the page.
// That is ADR-0002's "compromised CP: full owner authority" (a CP that
// can mint terminal.create can already run ss -ltnp).
//
// A residual: the answer is not padded, so the CP sees its size (roughly
// the number of entries and the lengths of their names and titles) and its
// timing (how many own listeners answered slowly).

// DiscoverInfo is the HKDF info's prefix.
const DiscoverInfo = "lem-app-discover-v1"

// P256PublicKeyLen is an uncompressed P-256 point's length.
const P256PublicKeyLen = 65

// SealedOverhead is what a seal adds to its plaintext: E and the GCM tag.
const SealedOverhead = P256PublicKeyLen + 16

// SealDiscovery seals plaintext to replyKey (an uncompressed P-256 public
// key) for the operation whose idempotency key is opKey. It refuses a key
// that is not a valid point.
func SealDiscovery(replyKey []byte, opKey string, plaintext []byte) ([]byte, error) {
	e, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	return SealDiscoveryWith(e, replyKey, opKey, plaintext)
}

// CheckReplyKey refuses a reply_key that is not an uncompressed point on
// P-256 (the identity and off-curve points included).
func CheckReplyKey(replyKey []byte) error {
	_, err := replyPublicKey(replyKey)
	return err
}

func replyPublicKey(replyKey []byte) (*ecdh.PublicKey, error) {
	if len(replyKey) != P256PublicKeyLen || replyKey[0] != 4 {
		return nil, errors.New("discover: reply_key is not an uncompressed P-256 key")
	}
	r, err := ecdh.P256().NewPublicKey(replyKey)
	if err != nil {
		return nil, fmt.Errorf("discover: reply_key: %w", err)
	}
	return r, nil
}

// SealDiscoveryWith is SealDiscovery with the ephemeral key given: for the
// vectors only. Never reuse e.
func SealDiscoveryWith(e *ecdh.PrivateKey, replyKey []byte, opKey string, plaintext []byte) ([]byte, error) {
	r, err := replyPublicKey(replyKey)
	if err != nil {
		return nil, err
	}
	z, err := e.ECDH(r)
	if err != nil {
		return nil, fmt.Errorf("discover: %w", err)
	}
	ep := e.PublicKey().Bytes()
	aead, nonce, err := discoverAEAD(z, ep, replyKey, opKey)
	if err != nil {
		return nil, err
	}
	out := make([]byte, 0, len(ep)+len(plaintext)+aead.Overhead())
	out = append(out, ep...)
	return aead.Seal(out, nonce, plaintext, nil), nil
}

// OpenDiscovery opens a sealed answer with the request's private key: the
// dashboard's side, for tests, the vectors and the harness's probe.
func OpenDiscovery(priv *ecdh.PrivateKey, opKey string, sealed []byte) ([]byte, error) {
	if len(sealed) < SealedOverhead {
		return nil, errors.New("discover: sealed answer too short")
	}
	ep, ct := sealed[:P256PublicKeyLen], sealed[P256PublicKeyLen:]
	e, err := ecdh.P256().NewPublicKey(ep)
	if err != nil {
		return nil, fmt.Errorf("discover: ephemeral key: %w", err)
	}
	z, err := priv.ECDH(e)
	if err != nil {
		return nil, fmt.Errorf("discover: %w", err)
	}
	aead, nonce, err := discoverAEAD(z, ep, priv.PublicKey().Bytes(), opKey)
	if err != nil {
		return nil, err
	}
	pt, err := aead.Open(nil, nonce, ct, nil)
	if err != nil {
		return nil, errors.New("discover: the sealed answer does not open")
	}
	return pt, nil
}

func discoverAEAD(z, ep, rp []byte, opKey string) (cipher.AEAD, []byte, error) {
	salt := make([]byte, 0, len(ep)+len(rp))
	salt = append(append(salt, ep...), rp...)
	okm, err := hkdf.Key(sha256.New, z, salt, DiscoverInfo+"\x00"+opKey, 44)
	if err != nil {
		return nil, nil, err
	}
	block, err := aes.NewCipher(okm[:32])
	if err != nil {
		return nil, nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, nil, err
	}
	return aead, okm[32:44], nil
}
