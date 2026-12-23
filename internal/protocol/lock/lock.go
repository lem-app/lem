// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package lock verifies what a machine with Lock on admits: a browser holding a pass that one of
// the owner's passkeys signed, checked against passkeys the machine stores itself, whatever the
// control plane says. The passkey is a certificate authority, a pass its certificate for one
// browser's key.
//
// Nothing here opens a socket, reads a file or reads the clock. Every refusal is a Refusal.
package lock

import (
	"crypto/sha256"
	"time"
)

// Version is the newest of the statements this package reads.
const Version = 2

const (
	// A browser asks the owner for a new pass at least this often.
	MaxPassLifetime = 30 * 24 * time.Hour
	// How far ahead of the machine's clock a browser's may be.
	MaxClockAhead = 2 * time.Minute

	MaxPasskeys = 8
	MaxOrigins  = 8

	// How many Changes may follow the first state. A machine keeps them all, for those that were off
	// or join later.
	MaxChanges = 1024
	// And how many more that only take away: a full chain must not keep a stolen passkey in the set.
	// The last of them can only turn Lock off.
	ReservedChanges = 256

	// The longest encoding of a Signed, and so of a whole chain.
	MaxSigned     = maxStatement + maxCredentialID + maxAuthData + maxClientData + maxSignature + 5*2
	MaxChainBytes = (1 + MaxChanges + ReservedChanges) * MaxSigned
)

// Each signed or stored byte string starts with its own tag, so none can be read as another. The
// tag carries the version: a changed encoding is a new tag.
const (
	DomainPass   = "lem-lock-pass-v1"
	DomainChange = "lem-lock-change-v1"
	DomainFirst  = "lem-lock-first-v1"
	DomainState  = "lem-lock-state-v1"
	// With what the passkeys are called and how each is reached.
	DomainChangeV2 = "lem-lock-change-v2"
	DomainFirstV2  = "lem-lock-first-v2"
	DomainStateV2  = "lem-lock-state-v2"
	// One touch for both.
	DomainChangeWithPass = "lem-lock-change-with-pass-v1"
	DomainHead           = "lem-lock-head-v1"
	DomainConnection     = "lem-lock-connection-v1"
	DomainOperation      = "lem-lock-operation-v1"
	DomainSecret         = "lem-lock-secret-v1"

	DomainLockID  = "lem-lock-id-v1"
	DomainGenesis = "lem-lock-genesis-v1"
	// What is signed, and what carries it with the pass it stands under.
	DomainEndorsement = "lem-lock-endorsement-v1"
	DomainEndorsed    = "lem-lock-endorsed-v1"
	DomainDelegation  = "lem-lock-delegation-v1"
	DomainDelegated   = "lem-lock-delegated-v1"
	DomainTab         = "lem-lock-tab-v1"
)

// What the passkey signs for a statement: the hash of its encoding, whose tag separates the kinds.
func Challenge(statement []byte) [32]byte { return sha256.Sum256(statement) }
