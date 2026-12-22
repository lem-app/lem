// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package lock

import (
	"crypto/sha256"
	"encoding/base32"
)

// DomainName is hashed before a passkey for its name.
const DomainName = "lem-lock-passkey-name-v1"

// Name is what a person compares a passkey by, the same at the machine and in the dashboard. Its key
// is in it: a credential ID is whatever the one who writes a statement says it is, so a name of the
// ID alone would let a stranger's key go by the name of the owner's.
func (p Passkey) Name() string {
	var w writer
	w.tag(DomainName)
	w.bytes(p.CredentialID)
	w.u32(uint32(p.Algorithm))
	w.bytes(p.PublicKey)
	return ShortHash(sha256.Sum256(w.b))
}

// ShortHash is a hash, a lock ID or a head, for a person to compare: its first 100 bits, as in the
// fingerprint of a machine's key.
func ShortHash(h [32]byte) string {
	s := base32.StdEncoding.EncodeToString(h[:])
	return s[0:4] + "-" + s[4:8] + "-" + s[8:12] + "-" + s[12:16] + "-" + s[16:20]
}
