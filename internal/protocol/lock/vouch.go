// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package lock

import (
	"time"

	"github.com/lem-app/lem/internal/protocol"
)

// What a browser with a pass signs so that a tab may open one resource. It stands under the pass and
// ends with it. The signer writes its own dates, so a pass that is over can vouch for nothing: its key
// may since be anybody's.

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

// The longest encoding there can be.
const MaxDelegation = len(DomainDelegated) + 1 + 2 + MaxSigned + 2 + browserKeyLen + 2 + proofLen

func (m MachineIdentity) message(account string, pass [32]byte) (writer, error) {
	w, err := machineMessage(DomainDelegation, m.Machine, account)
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
	d, err := p.Machine.message(pass.AccountID, Challenge(signed.Statement))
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
