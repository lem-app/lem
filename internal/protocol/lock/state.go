// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package lock

import (
	"bytes"
	"slices"
	"time"
)

// State is what a machine holds about Lock, in a file of its own. Its fields are not exported and
// only Start, Apply and DecodeState make one, so a First cannot be applied over a state: no
// function takes both.
type State struct {
	// The last change taken, whose fields are the whole state.
	c Change
}

func (s State) AccountID() string { return s.c.AccountID }
func (s State) RPID() string      { return s.c.RPID }
func (s State) Origins() []string { return slices.Clone(s.c.Origins) }
func (s State) Epoch() uint32     { return s.c.Epoch }
func (s State) Seq() uint32       { return s.c.Seq }
func (s State) Locked() bool      { return s.c.Locked }

func (s State) Passkeys() []Passkey { return clonePasskeys(s.c.Passkeys) }

func clonePasskeys(set []Passkey) []Passkey {
	out := slices.Clone(set)
	for i := range out {
		out[i].CredentialID = bytes.Clone(out[i].CredentialID)
		out[i].PublicKey = bytes.Clone(out[i].PublicKey)
	}
	return out
}

func newState(c Change) State {
	c.Origins = slices.Clone(c.Origins)
	c.Passkeys = clonePasskeys(c.Passkeys)
	return State{c: c}
}

// Start makes the state of a machine that has none. The caller must know there is none: a file it
// could not read or decode is not the absence of one.
func Start(f First) (State, error) {
	c := f.change()
	if err := c.check(); err != nil {
		return State{}, err
	}
	return newState(c), nil
}

// Encode is the file's content.
func (s State) Encode() ([]byte, error) { return s.c.encode(DomainState) }

func DecodeState(b []byte) (State, error) {
	c, err := decodeChange(DomainState, b)
	if err != nil {
		return State{}, err
	}
	return State{c: c}, nil
}

// The signature first: nothing is said about the state to someone who signed nothing.
func (s State) signed(signed Signed) error {
	if s.c.Seq == 0 {
		return ErrNoState
	}
	if err := signed.check(); err != nil {
		return err
	}
	return VerifyAssertion(s.c.Passkeys, Expected{
		RPID: s.c.RPID, Origins: s.c.Origins, Challenge: Challenge(signed.Statement),
	}, signed.Assertion)
}

// Apply returns the state after a Change that a passkey in the current set signed.
func (s State) Apply(signed Signed) (State, error) {
	if err := s.signed(signed); err != nil {
		return State{}, err
	}
	c, err := DecodeChange(signed.Statement)
	if err != nil {
		return State{}, err
	}
	if c.AccountID != s.c.AccountID {
		return State{}, ErrOtherAccount
	}
	// Past the last number this wraps to 0, which no change carries.
	if c.Seq != s.c.Seq+1 {
		return State{}, ErrSequence
	}
	if c.Epoch < s.c.Epoch {
		return State{}, ErrEpoch
	}
	return newState(c), nil
}

// VerifiedPass is a pass this machine's state admitted. Only VerifyPass makes one, so no proof is
// ever checked against a pass nobody verified. It says nothing of later: check the pass again
// after a Change, and once NotAfter has come.
type VerifiedPass struct {
	pass Pass
	hash [32]byte
}

func (v VerifiedPass) BrowserKey() []byte { return bytes.Clone(v.pass.BrowserKey) }

func (v VerifiedPass) NotAfter() time.Time { return time.Unix(int64(v.pass.NotAfter), 0) }

// VerifyPass checks a pass against the current set at the machine's own time.
func (s State) VerifyPass(signed Signed, now time.Time) (VerifiedPass, error) {
	if err := s.signed(signed); err != nil {
		return VerifiedPass{}, err
	}
	p, err := DecodePass(signed.Statement)
	if err != nil {
		return VerifiedPass{}, err
	}
	if p.AccountID != s.c.AccountID {
		return VerifiedPass{}, ErrOtherAccount
	}
	if p.Epoch != s.c.Epoch {
		return VerifiedPass{}, ErrEpoch
	}
	// Decoding bounds both far below what a signed number holds.
	issued, notAfter, at := int64(p.IssuedAt), int64(p.NotAfter), now.Unix()
	if life := notAfter - issued; life <= 0 || life > int64(MaxPassLifetime/time.Second) {
		return VerifiedPass{}, ErrLifetime
	}
	if issued > at+int64(MaxClockAhead/time.Second) {
		return VerifiedPass{}, ErrIssuedAhead
	}
	if at >= notAfter {
		return VerifiedPass{}, ErrExpired
	}
	return VerifiedPass{pass: p, hash: Challenge(signed.Statement)}, nil
}
