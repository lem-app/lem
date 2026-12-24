// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package lock

import (
	"bytes"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
)

// Algorithm is a COSE algorithm identifier.
type Algorithm int32

const (
	ES256 Algorithm = -7
	// Windows Hello often offers no other.
	RS256 Algorithm = -257
)

const (
	minRSABits = 2048
	// Bounds what one verification costs.
	maxRSABits = 4096
)

// Passkey is one entry of the owner's set. PublicKey is the DER SubjectPublicKeyInfo a browser's
// getPublicKey() returns.
type Passkey struct {
	CredentialID []byte
	Algorithm    Algorithm
	PublicKey    []byte
	// Unix seconds. For the owner to read; nothing is decided on it.
	AddedAt uint64
	// Which kind of authenticator made it, all zeros when it does not say, and whether it can be
	// synced to other devices: as the browser reported them, for the owner to tell passkeys apart.
	// Labels like AddedAt, and no proof of either.
	AAGUID   [16]byte
	Syncable bool
	// How a browser may reach it, zero when that is not known, and its name as SealName leaves it,
	// empty when it has none. Only a statement with a names key holds either.
	Transports uint8
	SealedName []byte
}

func (p Passkey) check() error {
	if len(p.CredentialID) < minCredentialID || len(p.CredentialID) > maxCredentialID {
		return ErrPasskeys
	}
	if p.AddedAt > maxSafe {
		return ErrNumber
	}
	if p.Transports > maxTransports || len(p.SealedName) != 0 && len(p.SealedName) != SealedNameLen {
		return ErrPasskeys
	}
	_, err := p.key()
	return err
}

func (p Passkey) key() (crypto.PublicKey, error) {
	if p.Algorithm != ES256 && p.Algorithm != RS256 {
		return nil, ErrAlgorithm
	}
	k, err := x509.ParsePKIXPublicKey(p.PublicKey)
	if err != nil {
		return nil, ErrPublicKey
	}
	// One encoding for each key, so one key cannot stand in the set twice.
	if der, err := x509.MarshalPKIXPublicKey(k); err != nil || !bytes.Equal(der, p.PublicKey) {
		return nil, ErrPublicKey
	}
	switch k := k.(type) {
	case *ecdsa.PublicKey:
		if p.Algorithm == ES256 && k.Curve == elliptic.P256() {
			return k, nil
		}
	case *rsa.PublicKey:
		// An even modulus is no product of two large primes, and every authenticator uses this
		// exponent.
		if p.Algorithm == RS256 && k.N.BitLen() >= minRSABits && k.N.BitLen() <= maxRSABits &&
			k.N.Bit(0) == 1 && k.E == 65537 {
			return k, nil
		}
	}
	return nil, ErrPublicKey
}

// An ES256 signature may have either S: authenticators are not required to normalize it. So the
// same assertion can exist under two signatures, and nothing may be keyed by signature bytes.
func (p Passkey) signed(authData, clientData, sig []byte) bool {
	k, err := p.key()
	if err != nil {
		return false
	}
	client := sha256.Sum256(clientData)
	sum := sha256.Sum256(append(bytes.Clone(authData), client[:]...))
	switch k := k.(type) {
	case *ecdsa.PublicKey:
		return ecdsa.VerifyASN1(k, sum[:], sig)
	case *rsa.PublicKey:
		return rsa.VerifyPKCS1v15(k, crypto.SHA256, sum[:], sig) == nil
	}
	return false
}

func checkPasskeys(set []Passkey) error {
	if len(set) < 1 || len(set) > MaxPasskeys {
		return ErrPasskeys
	}
	for i, p := range set {
		if err := p.check(); err != nil {
			return err
		}
		for _, q := range set[:i] {
			if bytes.Equal(p.CredentialID, q.CredentialID) || bytes.Equal(p.PublicKey, q.PublicKey) {
				return ErrPasskeys
			}
		}
	}
	return nil
}
