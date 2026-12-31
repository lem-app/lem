// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package lock

// Refusal is why something was refused: one value for each reason, comparable with errors.Is.
type Refusal string

func (r Refusal) Error() string { return "lock: refused: " + string(r) }

const (
	// Reading a statement, a signed statement or a state.
	ErrSize      Refusal = "size"
	ErrEncoding  Refusal = "encoding"
	ErrKind      Refusal = "kind"
	ErrAccountID Refusal = "account-id"
	ErrNumber    Refusal = "number"
	ErrLockID    Refusal = "lock-id"
	ErrPrevious  Refusal = "previous"
	ErrRPID      Refusal = "rp-id"
	ErrOrigins   Refusal = "origins"
	ErrPasskeys  Refusal = "passkeys"
	ErrAlgorithm Refusal = "algorithm"
	ErrPublicKey Refusal = "public-key"
	ErrBrowser   Refusal = "browser-key"
	// No names key where there must be one, or another than the lock has.
	ErrNamesKey Refusal = "names-key"
	// Too many in a roster or none, one twice, or not in their order.
	ErrMachines Refusal = "machines"

	// Verifying a passkey's assertion.
	ErrClientData   Refusal = "client-data"
	ErrType         Refusal = "type"
	ErrChallenge    Refusal = "challenge"
	ErrOrigin       Refusal = "origin"
	ErrCrossOrigin  Refusal = "cross-origin"
	ErrAuthData     Refusal = "authenticator-data"
	ErrRPIDHash     Refusal = "rp-id-hash"
	ErrUserPresent  Refusal = "user-present"
	ErrUserVerified Refusal = "user-verified"
	ErrBackupState  Refusal = "backup-state"
	// Both an unknown credential and a bad signature: telling them apart would tell a stranger
	// which credentials the set holds.
	ErrNotSigned Refusal = "not-signed"

	// Judging a signed statement against the state.
	ErrNoState Refusal = "no-state"
	// Not a success, and not to be read as one: with Lock off no pass decides anything.
	ErrNotLocked    Refusal = "not-locked"
	ErrOtherAccount Refusal = "other-account"
	ErrOtherLock    Refusal = "other-lock"
	// The first state is not the one its lock ID was made for.
	ErrGenesis Refusal = "genesis"
	// Another state than the one named: a Change made for it, a run that ends elsewhere, or a
	// browser that sees a different one.
	ErrHead Refusal = "head"
	// No room for a Change that does more than take away.
	ErrChainFull Refusal = "chain-full"
	// What is written beside a passkey that stays was altered.
	ErrLabels      Refusal = "labels"
	ErrRPIDChanged Refusal = "rp-id-changed"
	ErrEpoch       Refusal = "epoch"
	ErrSequence    Refusal = "sequence"
	ErrLifetime    Refusal = "lifetime"
	ErrIssuedAhead Refusal = "issued-ahead"
	ErrExpired     Refusal = "expired"
	// Another roster has this sequence.
	ErrFork Refusal = "fork"

	// Verifying a browser's proof.
	ErrBinding   Refusal = "binding"
	ErrProofTime Refusal = "proof-time"
	ErrHighS     Refusal = "high-s"
	ErrProof     Refusal = "proof"
	// The pass's browser did not let this tab open this.
	ErrDelegation Refusal = "delegation"
)
