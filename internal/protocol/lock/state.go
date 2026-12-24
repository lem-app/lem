// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package lock

import (
	"bytes"
	"crypto/sha256"
	"slices"
	"time"
)

// State is what a machine holds about Lock, in a file of its own. Its fields are not exported and
// only Start, Apply, ApplyRun and DecodeState make one, so a First cannot be applied over a state:
// no function takes both.
type State struct{ t Trust }

// Trust is a copy: changing it changes no state.
func (s State) Trust() Trust { return cloneTrust(s.t) }

func (s State) Locked() bool { return s.t.Locked }

// Head names this state and, through Prev, every one before it.
func (s State) Head() ([32]byte, error) {
	b, err := s.Encode()
	if err != nil {
		return [32]byte{}, err
	}
	var w writer
	w.tag(DomainHead)
	return sha256.Sum256(append(w.b, b...)), nil
}

func cloneTrust(t Trust) Trust {
	t.Origins = slices.Clone(t.Origins)
	t.Passkeys = slices.Clone(t.Passkeys)
	for i := range t.Passkeys {
		t.Passkeys[i].CredentialID = bytes.Clone(t.Passkeys[i].CredentialID)
		t.Passkeys[i].PublicKey = bytes.Clone(t.Passkeys[i].PublicKey)
		t.Passkeys[i].SealedName = bytes.Clone(t.Passkeys[i].SealedName)
	}
	return t
}

// Start makes the state of a machine that has none: the first state, signed by a passkey in it, and
// every Change since, ending at the head named. It is the same for the machine Lock is turned on at
// and for one added or reset later. The clock has no part in it, for that signature may be old.
//
// The lock ID and the head come from the owner's browser, not from whoever hands over the chain.
// The genesis shows that this is the one first state made for that ID, and the signature that a
// passkey in the set works, not whose it is: which Lock this is stays the one thing trusted
// because it came first.
//
// The chain may end with Lock off, so that a machine can load what it stored: ask Locked.
//
// The caller must know there is no state, or one with Lock off: a file it could not read or decode
// is neither.
func Start(lockID [32]byte, first Signed, genesis []byte, run []Signed, head [32]byte) (State, error) {
	f, err := DecodeFirst(first.Statement)
	if err != nil {
		return State{}, err
	}
	if f.LockID != lockID {
		return State{}, ErrOtherLock
	}
	if err := checkGenesis(lockID, first.Statement, genesis); err != nil {
		return State{}, err
	}
	s := State{f.trust()}
	if _, err := s.passOf(first); err != nil {
		return State{}, err
	}
	return s.ApplyRun(run, head)
}

// Encode is the file's content.
func (s State) Encode() ([]byte, error) {
	if s.t.Seq == 0 {
		return nil, ErrNoState
	}
	return s.t.encode(stateTags)
}

func DecodeState(b []byte) (State, error) {
	t, err := decodeTrust(stateTags, b)
	return State{t}, err
}

// The signature first: nothing is said about the state to someone who signed nothing.
func (s State) signed(signed Signed) error {
	if s.t.Seq == 0 {
		return ErrNoState
	}
	if err := signed.check(); err != nil {
		return err
	}
	return VerifyAssertion(s.t.Passkeys, Expected{
		RPID: s.t.RPID, Origins: s.t.Origins, Challenge: Challenge(signed.Statement),
	}, signed.Assertion)
}

// The account and the Lock a statement is for are this state's.
func (s State) mine(account string, lockID [32]byte) error {
	if account != s.t.AccountID {
		return ErrOtherAccount
	}
	if lockID != s.t.LockID {
		return ErrOtherLock
	}
	return nil
}

// Apply returns the state after a Change that a passkey in this one signed for this very state. A
// ChangeWithPass is taken whole or not at all: its pass must be one of the new state, so the
// passkey a Change removes cannot sign one with it. Its times are left to VerifyPass, for a machine
// that catches up once that pass is over still needs the Change.
func (s State) Apply(signed Signed) (State, error) {
	if err := s.signed(signed); err != nil {
		return State{}, err
	}
	both := hasTag(signed.Statement, DomainChangeWithPass)
	c, err := changeIn(signed.Statement, both)
	if err != nil {
		return State{}, err
	}
	if err := s.mine(c.AccountID, c.LockID); err != nil {
		return State{}, err
	}
	// Whoever signed saw this state and no other: not a branch beside it, and not one the control
	// plane drew with a passkey of its own in the set.
	head, err := s.Head()
	if err != nil {
		return State{}, err
	}
	// Turning Lock off ends the chain; turning it on again makes another Lock.
	if !s.t.Locked {
		return State{}, ErrNotLocked
	}
	if c.Prev != head {
		return State{}, ErrHead
	}
	if c.Seq != s.t.Seq+1 {
		return State{}, ErrSequence
	}
	// What was given out under a passkey must not outlast it, nor come back with it if it is added
	// again: passes, and all else that names the epoch.
	if c.Epoch == s.t.Epoch && !s.t.keepsAll(c.Passkeys) {
		return State{}, ErrEpoch
	}
	// A passkey works for one RP ID alone, so another would leave a set that can sign nothing.
	if c.RPID != s.t.RPID {
		return State{}, ErrRPIDChanged
	}
	if err := s.t.names(c.Trust); err != nil {
		return State{}, err
	}
	if !s.t.roomFor(c.Trust) {
		return State{}, ErrChainFull
	}
	next := State{c.Trust}
	if both {
		if _, err := next.passOf(signed); err != nil {
			return State{}, err
		}
	}
	return next, nil
}

func changeIn(statement []byte, both bool) (Change, error) {
	if both {
		c, err := DecodeChangeWithPass(statement)
		return c.Change, err
	}
	return DecodeChange(statement)
}

// A lock never goes back to statements without names: a page that knows none would drop them all.
// Under another names key no passkey keeps the sealed name it had, which that key does not open. And
// what a person tells a passkey by besides its name does not change with it.
func (t Trust) names(next Trust) error {
	if !next.named() {
		if t.named() {
			return ErrKind
		}
		return nil
	}
	another := next.NamesKeyID != t.NamesKeyID
	for _, p := range t.Passkeys {
		for _, q := range next.Passkeys {
			if !p.same(q) {
				continue
			}
			if !p.sameFacts(q) {
				return ErrLabels
			}
			if another && len(q.SealedName) > 0 && bytes.Equal(p.SealedName, q.SealedName) {
				return ErrNamesKey
			}
		}
	}
	return nil
}

// Whether the chain has room for this next one.
func (t Trust) roomFor(next Trust) bool {
	switch {
	case next.Seq <= 1+MaxChanges:
		return true
	case next.Seq == 1+MaxChanges+ReservedChanges:
		return !next.Locked
	}
	// It must take something away, and add or alter nothing.
	if next.Locked && next.Epoch == t.Epoch {
		return false
	}
	if next.NamesKeyID != t.NamesKeyID || !slices.Equal(next.Origins, t.Origins) {
		return false
	}
	for _, p := range next.Passkeys {
		if !slices.ContainsFunc(t.Passkeys, p.equal) {
			return false
		}
	}
	return true
}

// Whether each passkey is still in the next set, with the key it had. Labels may differ.
func (t Trust) keepsAll(next []Passkey) bool {
	for _, p := range t.Passkeys {
		if !slices.ContainsFunc(next, p.same) {
			return false
		}
	}
	return true
}

func (p Passkey) same(q Passkey) bool {
	return bytes.Equal(p.CredentialID, q.CredentialID) && p.Algorithm == q.Algorithm && bytes.Equal(p.PublicKey, q.PublicKey)
}

func (p Passkey) sameFacts(q Passkey) bool {
	return p.AddedAt == q.AddedAt && p.AAGUID == q.AAGUID && p.Syncable == q.Syncable
}

func (p Passkey) equal(q Passkey) bool {
	return p.same(q) && p.sameFacts(q) && p.Transports == q.Transports && bytes.Equal(p.SealedName, q.SealedName)
}

// ApplyRun returns the state after every Change in order, for a machine that missed some: all of
// them, ending at the head named, or none. A run longer than a chain can be fails on the way.
func (s State) ApplyRun(run []Signed, head [32]byte) (State, error) {
	for _, c := range run {
		next, err := s.Apply(c)
		if err != nil {
			return State{}, err
		}
		s = next
	}
	got, err := s.Head()
	if err != nil {
		return State{}, err
	}
	if got != head {
		return State{}, ErrHead
	}
	return s, nil
}

// VerifyPass checks a pass, alone or signed together with a state, against this state at the
// machine's own time. What it returns holds for now and this state alone: check the signed pass
// again after a Change and once NotAfter has come. With Lock off it admits nobody, so a caller that
// forgot to ask Locked is refused, not let in.
//
// A pass signed together with a Change is good on any state of its lock and epoch whose set holds its
// passkey, whether that Change was taken there or not. One that was to end the passes before it named
// an epoch of its own, which no state has unless that very Change was taken. The 30 days run from the
// date its signer wrote.
func (s State) VerifyPass(signed Signed, now time.Time) (Pass, error) {
	p, err := s.passOf(signed)
	if err != nil {
		return Pass{}, err
	}
	at := now.Unix()
	if int64(p.IssuedAt) > at+int64(MaxClockAhead/time.Second) {
		return Pass{}, ErrIssuedAhead
	}
	if at >= int64(p.NotAfter) {
		return Pass{}, ErrExpired
	}
	return p, nil
}

// Everything about a pass but the clock.
func (s State) passOf(signed Signed) (Pass, error) {
	if err := s.signed(signed); err != nil {
		return Pass{}, err
	}
	if !s.t.Locked {
		return Pass{}, ErrNotLocked
	}
	p, err := passIn(signed.Statement)
	if err != nil {
		return Pass{}, err
	}
	if err := s.mine(p.AccountID, p.LockID); err != nil {
		return Pass{}, err
	}
	if p.Epoch != s.t.Epoch {
		return Pass{}, ErrEpoch
	}
	// Decoding bounds both far below what a signed number holds.
	life := int64(p.NotAfter) - int64(p.IssuedAt)
	if life <= 0 || life > int64(MaxPassLifetime/time.Second) {
		return Pass{}, ErrLifetime
	}
	return p, nil
}
