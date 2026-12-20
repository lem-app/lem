// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
	return sealReply(DiscoverInfo, replyKey, opKey, plaintext)
}

func sealReply(info string, replyKey []byte, opKey string, plaintext []byte) ([]byte, error) {
	e, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	return sealReplyWith(info, e, replyKey, opKey, plaintext)
}

func CheckReplyKey(replyKey []byte) error {
	_, err := replyPublicKey(replyKey)
	return err
}

func replyPublicKey(replyKey []byte) (*ecdh.PublicKey, error) {
	if len(replyKey) != P256PublicKeyLen || replyKey[0] != 4 {
		return nil, errors.New("sealed reply: reply_key is not an uncompressed P-256 key")
	}
	r, err := ecdh.P256().NewPublicKey(replyKey)
	if err != nil {
		return nil, fmt.Errorf("sealed reply: reply_key: %w", err)
	}
	return r, nil
}

// For the vectors only. Never reuse e.
func SealDiscoveryWith(e *ecdh.PrivateKey, replyKey []byte, opKey string, plaintext []byte) ([]byte, error) {
	return sealReplyWith(DiscoverInfo, e, replyKey, opKey, plaintext)
}

func sealReplyWith(info string, e *ecdh.PrivateKey, replyKey []byte, opKey string, plaintext []byte) ([]byte, error) {
	r, err := replyPublicKey(replyKey)
	if err != nil {
		return nil, err
	}
	z, err := e.ECDH(r)
	if err != nil {
		return nil, fmt.Errorf("sealed reply: %w", err)
	}
	ep := e.PublicKey().Bytes()
	aead, nonce, err := replyAEAD(info, z, ep, replyKey, opKey)
	if err != nil {
		return nil, err
	}
	out := make([]byte, 0, len(ep)+len(plaintext)+aead.Overhead())
	out = append(out, ep...)
	return aead.Seal(out, nonce, plaintext, nil), nil
}

func OpenDiscovery(priv *ecdh.PrivateKey, opKey string, sealed []byte) ([]byte, error) {
	return openReply(DiscoverInfo, priv, opKey, sealed)
}

func openReply(info string, priv *ecdh.PrivateKey, opKey string, sealed []byte) ([]byte, error) {
	if len(sealed) < SealedOverhead {
		return nil, errors.New("sealed reply: sealed answer too short")
	}
	ep, ct := sealed[:P256PublicKeyLen], sealed[P256PublicKeyLen:]
	e, err := ecdh.P256().NewPublicKey(ep)
	if err != nil {
		return nil, fmt.Errorf("sealed reply: ephemeral key: %w", err)
	}
	z, err := priv.ECDH(e)
	if err != nil {
		return nil, fmt.Errorf("sealed reply: %w", err)
	}
	aead, nonce, err := replyAEAD(info, z, ep, priv.PublicKey().Bytes(), opKey)
	if err != nil {
		return nil, err
	}
	pt, err := aead.Open(nil, nonce, ct, nil)
	if err != nil {
		return nil, errors.New("sealed reply: the sealed answer does not open")
	}
	return pt, nil
}

func replyAEAD(info string, z, ep, rp []byte, opKey string) (cipher.AEAD, []byte, error) {
	salt := make([]byte, 0, len(ep)+len(rp))
	salt = append(append(salt, ep...), rp...)
	okm, err := hkdf.Key(sha256.New, z, salt, info+"\x00"+opKey, 44)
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
