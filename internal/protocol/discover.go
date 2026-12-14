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

// Sealed so a passive control plane cannot read the machine's ports. No defence
// against a compromised CP, which holds the permit key anyway. Not padded: the
// CP sees the answer's size.

const DiscoverInfo = "lem-app-discover-v1"

const P256PublicKeyLen = 65

const SealedOverhead = P256PublicKeyLen + 16

func SealDiscovery(replyKey []byte, opKey string, plaintext []byte) ([]byte, error) {
	e, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	return SealDiscoveryWith(e, replyKey, opKey, plaintext)
}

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

// For the vectors only. Never reuse e.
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
