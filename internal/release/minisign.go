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

package release

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"strings"

	"golang.org/x/crypto/blake2b"

	"github.com/lem-app/lem/internal/protocol"
)

// The minisign format (https://jedisct1.github.io/minisign/), parsed by
// Lem's own strict code (ADR-0005 §5.1); the curve arithmetic is
// protocol.VerifyEd25519, the strict verification ADR-0002 §5 asks for.
//
//	public key:  base64("Ed" || key ID (8) || Ed25519 public key (32))
//	signature:   untrusted comment: <text>\n
//	             base64("ED" || key ID (8) || Ed25519(BLAKE2b-512(message)))\n
//	             trusted comment: <text>\n
//	             base64(Ed25519(signature (64) || <trusted comment text>))\n
//
// "ED" is the prehashed algorithm, the only one accepted. The legacy
// "Ed" (Ed25519 over the raw message) is refused (R-02).

// Verification errors. Every refusal wraps one of these.
var (
	// ErrNoKeys: the binary pins no release key (a build of a tree from
	// before the key ceremony, or a fork's); it verifies nothing.
	ErrNoKeys = errors.New("release: this lem pins no release key, so it cannot verify any release (a development build)")
	// ErrSignatureFormat: the .minisig file is not exactly the format above.
	ErrSignatureFormat = errors.New("release: the signature file is not a minisign signature")
	// ErrLegacySignature: an "Ed" (non-prehashed) signature.
	ErrLegacySignature = errors.New("release: legacy minisign signature (algorithm Ed); only prehashed ED signatures are accepted")
	// ErrUnknownKey: the signature names a key ID this binary does not pin.
	ErrUnknownKey = errors.New("release: signed by a key this lem does not trust")
	// ErrBadSignature: the key ID is pinned but a signature does not verify.
	ErrBadSignature = errors.New("release: the signature does not verify: the manifest or its signature was altered")
	// ErrTrustedComment: the trusted comment is not "lem-release v1 <version>".
	ErrTrustedComment = errors.New("release: the signature's trusted comment does not name this release")
)

// PublicKey is a minisign Ed25519 public key.
type PublicKey struct {
	ID  [8]byte
	Key [32]byte
}

// ParsePublicKey parses the base64 line of a minisign public key (the
// string minisign prints after -P). The key must canonically encode a
// point of prime order (protocol.ValidatePublicKey).
func ParsePublicKey(s string) (PublicKey, error) {
	b, err := base64.StdEncoding.Strict().DecodeString(s)
	if err != nil || len(b) != 42 || b[0] != 'E' || b[1] != 'd' {
		return PublicKey{}, fmt.Errorf("release: not a minisign Ed25519 public key")
	}
	var k PublicKey
	copy(k.ID[:], b[2:10])
	copy(k.Key[:], b[10:])
	if err := protocol.ValidatePublicKey(k.Key[:]); err != nil {
		return PublicKey{}, fmt.Errorf("release: minisign public key %s: %w", k.IDString(), err)
	}
	return k, nil
}

// IDString is the key ID as minisign prints it: the 8 bytes read as a
// little-endian integer, in upper-case hex.
func (k PublicKey) IDString() string {
	return fmt.Sprintf("%016X", binary.LittleEndian.Uint64(k.ID[:]))
}

// signature is a parsed .minisig file.
type signature struct {
	alg            [2]byte
	keyID          [8]byte
	sig            [64]byte
	trustedComment string
	global         [64]byte
}

const (
	maxSignatureFile  = 4 << 10
	maxCommentLine    = 1024
	untrustedPrefix   = "untrusted comment: "
	trustedPrefix     = "trusted comment: "
	sigLineLen        = 100 // base64 of 74 bytes
	globalSigLineLen  = 88  // base64 of 64 bytes
	algPrehashed      = "ED"
	algLegacy         = "Ed"
	trustedCommentFmt = "lem-release v1 %s"
)

// parseSignature parses exactly four LF-terminated lines; anything else
// (CR, a fifth line, a missing final LF, non-canonical base64) is refused.
func parseSignature(b []byte) (*signature, error) {
	if len(b) > maxSignatureFile || len(b) == 0 || b[len(b)-1] != '\n' {
		return nil, ErrSignatureFormat
	}
	lines := strings.Split(string(b[:len(b)-1]), "\n")
	if len(lines) != 4 {
		return nil, ErrSignatureFormat
	}
	for _, l := range lines {
		if len(l) > maxCommentLine || strings.ContainsAny(l, "\r\x00") {
			return nil, ErrSignatureFormat
		}
	}
	if !strings.HasPrefix(lines[0], untrustedPrefix) {
		return nil, ErrSignatureFormat
	}
	if len(lines[1]) != sigLineLen || len(lines[3]) != globalSigLineLen {
		return nil, ErrSignatureFormat
	}
	raw, err := base64.StdEncoding.Strict().DecodeString(lines[1])
	if err != nil || len(raw) != 74 {
		return nil, ErrSignatureFormat
	}
	tc, ok := strings.CutPrefix(lines[2], trustedPrefix)
	if !ok {
		return nil, ErrSignatureFormat
	}
	global, err := base64.StdEncoding.Strict().DecodeString(lines[3])
	if err != nil || len(global) != 64 {
		return nil, ErrSignatureFormat
	}
	s := &signature{trustedComment: tc}
	copy(s.alg[:], raw[:2])
	copy(s.keyID[:], raw[2:10])
	copy(s.sig[:], raw[10:])
	copy(s.global[:], global)
	return s, nil
}

// verifySignature checks sigFile over msg against ks and returns the
// trusted comment. Nothing of msg is interpreted.
func (ks KeySet) verifySignature(msg, sigFile []byte) (string, PublicKey, error) {
	if len(ks.keys) == 0 {
		return "", PublicKey{}, ErrNoKeys
	}
	s, err := parseSignature(sigFile)
	if err != nil {
		return "", PublicKey{}, err
	}
	switch string(s.alg[:]) {
	case algPrehashed:
	case algLegacy:
		return "", PublicKey{}, ErrLegacySignature
	default:
		return "", PublicKey{}, ErrSignatureFormat
	}
	k, ok := ks.byID(s.keyID)
	if !ok {
		return "", PublicKey{}, fmt.Errorf("%w (key ID %016X)", ErrUnknownKey, binary.LittleEndian.Uint64(s.keyID[:]))
	}
	h := blake2b.Sum512(msg)
	if !protocol.VerifyEd25519(k.Key[:], h[:], s.sig[:]) {
		return "", PublicKey{}, ErrBadSignature
	}
	global := make([]byte, 0, 64+len(s.trustedComment))
	global = append(append(global, s.sig[:]...), s.trustedComment...)
	if !protocol.VerifyEd25519(k.Key[:], global, s.global[:]) {
		return "", PublicKey{}, ErrBadSignature
	}
	return s.trustedComment, k, nil
}

// KeySet is the set of release keys a binary trusts (ADR-0005 §5.1). It is
// a set so that a rotation release can pin {K'} (§5.5, R-12).
type KeySet struct {
	keys []PublicKey
}

// NewKeySet builds a key set from minisign public-key strings. Key IDs
// must be distinct.
func NewKeySet(keys ...string) (KeySet, error) {
	var ks KeySet
	for _, s := range keys {
		k, err := ParsePublicKey(s)
		if err != nil {
			return KeySet{}, err
		}
		if _, dup := ks.byID(k.ID); dup {
			return KeySet{}, fmt.Errorf("release: key ID %s twice", k.IDString())
		}
		ks.keys = append(ks.keys, k)
	}
	return ks, nil
}

func (ks KeySet) byID(id [8]byte) (PublicKey, bool) {
	for _, k := range ks.keys {
		if k.ID == id {
			return k, true
		}
	}
	return PublicKey{}, false
}

// IDs lists the key IDs, as `lem version --keys` prints them.
func (ks KeySet) IDs() []string {
	out := make([]string, len(ks.keys))
	for i, k := range ks.keys {
		out[i] = k.IDString()
	}
	return out
}

// Equal reports whether two sets hold exactly the same keys.
func (ks KeySet) Equal(o KeySet) bool {
	if len(ks.keys) != len(o.keys) {
		return false
	}
	for _, k := range ks.keys {
		if ok, found := o.byID(k.ID); !found || !bytes.Equal(ok.Key[:], k.Key[:]) {
			return false
		}
	}
	return true
}
