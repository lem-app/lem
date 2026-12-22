// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package lock

import (
	"time"

	"github.com/lem-app/lem/internal/protocol"
)

// What a browser with a pass signs for others: that a machine is the owner's, and that a tab may
// open one resource. Both stand under the pass and end with it. The signer writes its own dates,
// so a pass that is over can vouch for nothing: its key may since be anybody's.

// MachineIdentity is a machine and the key it proves itself with.
type MachineIdentity struct {
	Machine Machine
	// Ed25519.
	Key [32]byte
}

// TabProof is what a tab signs for one connection. It runs on its resource's own origin, where the
// pass cannot be reached, and holds a key of its own that a delegation names.
type TabProof struct {
	Machine            MachineIdentity
	ConnectionID       string
	PermitHash         [32]byte
	Resource           string
	Action             string
	HostFingerprint    [32]byte
	BrowserFingerprint [32]byte
}

const browserKeyLen = 65

// The longest encodings there can be.
const (
	MaxEndorsement = len(DomainEndorsed) + 1 + 2 + MaxSigned + 2 + proofLen
	MaxDelegation  = len(DomainDelegated) + 1 + 2 + MaxSigned + 2 + browserKeyLen + 2 + proofLen
)

func (m MachineIdentity) message(domain, account string, pass [32]byte) (writer, error) {
	w, err := machineMessage(domain, m.Machine, account)
	if err != nil {
		return w, err
	}
	if protocol.ValidatePublicKey(m.Key[:]) != nil {
		return w, ErrBinding
	}
	w.fixed(m.Key)
	w.fixed(pass)
	return w, nil
}

// VerifyEndorsement checks that a browser with a pass good now says this machine has this key. Every
// other outcome is one refusal, for the way out is the same: a browser that knows the machine
// endorses it again. It returns the pass it stands under, signed: the endorsement ends with it.
func VerifyEndorsement(s State, endorsement []byte, m MachineIdentity, now time.Time) (Signed, error) {
	if len(endorsement) > MaxEndorsement {
		return Signed{}, ErrSize
	}
	r := reader{b: endorsement}
	r.tag(DomainEndorsed)
	encoded, sig := r.bytes(), r.bytes()
	if err := r.done(); err != nil {
		return Signed{}, err
	}
	signed, err := DecodeSigned(encoded)
	if err != nil {
		return Signed{}, err
	}
	pass, err := s.VerifyPass(signed, now)
	if err != nil {
		return Signed{}, ErrNotEndorsed
	}
	w, err := m.message(DomainEndorsement, pass.AccountID, Challenge(signed.Statement))
	if err != nil {
		return Signed{}, err
	}
	if verifyBrowser(pass.BrowserKey, w.b, sig) != nil {
		return Signed{}, ErrNotEndorsed
	}
	return signed, nil
}

// VerifyTabProof checks a delegation and the tab's signature over one connection, and the pass above
// both, anew against the state and the time. It returns that pass, signed: the session ends with
// it, as a session the pass's own browser opened does.
//
// The delegation names the resource and the action, and there is no such proof for an operation or
// for the operation secret, so a tab can do nothing else.
func VerifyTabProof(s State, delegation []byte, p TabProof, sig []byte, now time.Time) (Signed, error) {
	if len(delegation) > MaxDelegation {
		return Signed{}, ErrSize
	}
	r := reader{b: delegation}
	r.tag(DomainDelegated)
	encoded, tabKey, delegated := r.bytes(), r.bytes(), r.bytes()
	if err := r.done(); err != nil {
		return Signed{}, err
	}
	signed, err := DecodeSigned(encoded)
	if err != nil {
		return Signed{}, err
	}
	pass, err := s.VerifyPass(signed, now)
	if err != nil {
		return Signed{}, err
	}
	if !isID(p.ConnectionID) || !isID(p.Resource) || !isID(p.Action) {
		return Signed{}, ErrBinding
	}
	d, err := p.Machine.message(DomainDelegation, pass.AccountID, Challenge(signed.Statement))
	if err != nil {
		return Signed{}, err
	}
	d.bytes([]byte(p.Resource))
	d.bytes([]byte(p.Action))
	d.bytes(tabKey)
	if verifyBrowser(pass.BrowserKey, d.b, delegated) != nil {
		return Signed{}, ErrDelegation
	}
	var w writer
	w.tag(DomainTab)
	w.fixed(Challenge(d.b))
	w.bytes([]byte(p.ConnectionID))
	w.fixed(p.PermitHash)
	w.fixed(p.HostFingerprint)
	w.fixed(p.BrowserFingerprint)
	if err := verifyBrowser(tabKey, w.b, sig); err != nil {
		return Signed{}, err
	}
	return signed, nil
}
