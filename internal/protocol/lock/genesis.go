// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package lock

import "crypto/sha256"

// GenesisLen is the one-time public key and its signature.
const GenesisLen = browserKeyLen + proofLen

// The lock ID is the hash of a P-256 key that signs one first state and is then forgotten. The ID is
// no secret, so without this anybody who saw it could write another first state for it, with a
// passkey of their own in the set, and a browser that knows the ID alone would believe it.
func checkGenesis(lockID [32]byte, first, genesis []byte) error {
	// A signature of any other length is refused as one.
	if len(genesis) < browserKeyLen {
		return ErrGenesis
	}
	key, sig := genesis[:browserKeyLen], genesis[browserKeyLen:]
	var id, msg writer
	id.tag(DomainLockID)
	id.b = append(id.b, key...)
	if sha256.Sum256(id.b) != lockID {
		return ErrGenesis
	}
	msg.tag(DomainGenesis)
	msg.fixed(Challenge(first))
	if verifyBrowser(key, msg.b, sig) != nil {
		return ErrGenesis
	}
	return nil
}
