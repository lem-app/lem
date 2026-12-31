// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"fmt"
	"regexp"
)

// JOSE's fully-specified name (RFC 9864). A format that names no algorithm means this one.
const KeyAlgEd25519 = "Ed25519"

// ML-DSA-87's 2,592 and 4,627 bytes fit, with a second algorithm's beside them. A hash-based
// signature does not.
const (
	maxKeyAlg     = 32
	maxMachineKey = 4 << 10
	maxMachineSig = 8 << 10
)

var ErrKeyAlg = errors.New("protocol: a machine key's algorithm this release does not implement")

var keyAlgRE = regexp.MustCompile(fmt.Sprintf(`^[A-Za-z0-9-]{1,%d}$`, maxKeyAlg))

// ValidKeyAlg is whether it has the form of a label, of an algorithm implemented here or not.
func ValidKeyAlg(alg string) bool { return keyAlgRE.MatchString(alg) }

func checkKeyAlg(field, alg string) error {
	if !ValidKeyAlg(alg) {
		return fieldErr(field, "must match %s", keyAlgRE)
	}
	return nil
}

// Unexported field: only ParseMachineKey makes one that verifies anything.
type MachineKey struct{ pub []byte }

func ParseMachineKey(alg string, pub []byte) (MachineKey, error) {
	if err := checkKeyAlg("alg", alg); err != nil {
		return MachineKey{}, err
	}
	if len(pub) > maxMachineKey {
		return MachineKey{}, fieldErr("key", "over %d bytes", maxMachineKey)
	}
	if alg != KeyAlgEd25519 {
		return MachineKey{}, ErrKeyAlg
	}
	if err := ValidatePublicKey(pub); err != nil {
		return MachineKey{}, err
	}
	return MachineKey{pub: bytes.Clone(pub)}, nil
}

// What a record pins a machine by: the key's JWK thumbprint (RFC 7638), so the algorithm is
// inside it.
type KeyID [32]byte

// The members RFC 8037 has for the key, in the order RFC 7638 puts them.
func (k MachineKey) ID() KeyID {
	return sha256.Sum256([]byte(`{"crv":"Ed25519","kty":"OKP","x":"` + EncodeBase64URL(k.pub) + `"}`))
}

func (k MachineKey) Verify(msg, sig []byte) bool { return VerifyEd25519(k.pub, msg, sig) }
