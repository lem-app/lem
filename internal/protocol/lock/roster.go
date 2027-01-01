// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package lock

import (
	"crypto/sha256"
	"slices"

	"github.com/lem-app/lem/internal/protocol"
)

const (
	DomainRoster     = "lem-net-roster-v1"
	DomainRosterHead = "lem-net-roster-head-v1"

	MaxRosterMachines = 128
)

// Roster is the owner's list of the machines in their network. It changes nothing about who may sign,
// so none names the one before: each is whole, and the highest sequence of an epoch counts.
type Roster struct {
	LockID    [32]byte
	AccountID string
	Epoch     [32]byte
	Seq       uint32
	// In ascending order of ID. None is a list like any other: with it the last machine is taken out.
	Machines []RosterMachine
}

// RosterMachine is a machine by its key. The algorithm may be one this release does not implement:
// that machine alone cannot be verified then.
type RosterMachine struct {
	ID         string
	KeyVersion uint32
	KeyAlg     string
	KeyID      protocol.KeyID
}

// MachineIn is the machine of that ID as the list has it.
func MachineIn(list []RosterMachine, id string) (RosterMachine, bool) {
	i := slices.IndexFunc(list, func(m RosterMachine) bool { return m.ID == id })
	if i < 0 {
		return RosterMachine{}, false
	}
	return list[i], true
}

func (r Roster) check() error {
	if r.LockID == [32]byte{} {
		return ErrLockID
	}
	if !isID(r.AccountID) {
		return ErrAccountID
	}
	if r.Epoch == [32]byte{} {
		return ErrEpoch
	}
	if r.Seq == 0 {
		return ErrNumber
	}
	if len(r.Machines) > MaxRosterMachines {
		return ErrMachines
	}
	for i, m := range r.Machines {
		if !isID(m.ID) || i > 0 && m.ID <= r.Machines[i-1].ID {
			return ErrMachines
		}
		if m.KeyVersion == 0 {
			return ErrNumber
		}
		if !protocol.ValidKeyAlg(m.KeyAlg) {
			return ErrAlgorithm
		}
	}
	return nil
}

func (r Roster) Encode() ([]byte, error) {
	if err := r.check(); err != nil {
		return nil, err
	}
	var w writer
	w.tag(DomainRoster)
	w.fixed(r.LockID)
	w.bytes([]byte(r.AccountID))
	w.fixed(r.Epoch)
	w.u32(r.Seq)
	w.u8(len(r.Machines))
	for _, m := range r.Machines {
		w.bytes([]byte(m.ID))
		w.u32(m.KeyVersion)
		w.bytes([]byte(m.KeyAlg))
		w.fixed(m.KeyID)
	}
	if len(w.b) > maxStatement {
		return nil, ErrSize
	}
	return w.b, nil
}

func DecodeRoster(b []byte) (Roster, error) {
	if len(b) > maxStatement {
		return Roster{}, ErrSize
	}
	r := reader{b: b}
	r.tag(DomainRoster)
	out := Roster{LockID: r.fixed(), AccountID: string(r.bytes()), Epoch: r.fixed(), Seq: r.u32()}
	for i, n := 0, r.u8(); i < n && r.err == nil; i++ {
		out.Machines = append(out.Machines, RosterMachine{ID: string(r.bytes()), KeyVersion: r.u32(), KeyAlg: string(r.bytes()), KeyID: r.fixed()})
	}
	if err := r.done(); err != nil {
		return Roster{}, err
	}
	if err := out.check(); err != nil {
		return Roster{}, err
	}
	return out, nil
}

// Head is for comparing two rosters.
func (r Roster) Head() ([32]byte, error) {
	b, err := r.Encode()
	if err != nil {
		return [32]byte{}, err
	}
	var w writer
	w.tag(DomainRosterHead)
	return sha256.Sum256(append(w.b, b...)), nil
}

// Follows is whether r takes the place of the one held in the same epoch. It is false without a refusal
// for the very same statement, whoever signed it.
func (r Roster) Follows(held Roster) (bool, error) {
	if r.Seq != held.Seq {
		if r.Seq < held.Seq {
			return false, ErrSequence
		}
		return true, nil
	}
	mine, err := r.Head()
	if err != nil {
		return false, err
	}
	theirs, err := held.Head()
	if err != nil {
		return false, err
	}
	if mine != theirs {
		return false, ErrFork
	}
	return false, nil
}

// VerifyRoster checks a signed roster against this state alone. When it was signed nobody can tell, so it is
// good while its signer is in the set and the epoch is this one.
func (s State) VerifyRoster(signed Signed) (Roster, error) {
	if err := s.signed(signed); err != nil {
		return Roster{}, err
	}
	r, err := DecodeRoster(signed.Statement)
	if err != nil {
		return Roster{}, err
	}
	if err := s.mine(r.AccountID, r.LockID); err != nil {
		return Roster{}, err
	}
	if !s.t.Locked {
		return Roster{}, ErrNotLocked
	}
	if r.Epoch != s.t.Epoch {
		return Roster{}, ErrEpoch
	}
	return r, nil
}
