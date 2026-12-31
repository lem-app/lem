// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"errors"
	"time"
)

const MachineGrantIDPrefix = "mgr_"

func ValidMachineGrantID(id string) bool { return validULID(MachineGrantIDPrefix, id) }

// The owner's word that one machine of theirs may reach one resource of another. The machine is
// pinned by its key, whose label and ID the owner gave.
type MachineGrant struct {
	ID         string
	Machine    string
	KeyVersion uint32
	KeyAlg     string
	KeyID      KeyID
	Resource   Ref
	NotAfter   time.Time // CP time
}

// As with Share, whether the grant exists is the lookup's to decide.
func (g MachineGrant) Admits(machine string, keyVersion uint32, res Ref, act Action, now time.Time) bool {
	return g.Machine == machine && g.KeyVersion == keyVersion && g.Resource == res &&
		res.Kind == KindService && act == ActServiceConnect && now.Before(g.NotAfter)
}

// GrantStore is called with a lease's lock held, so it must not call back into the verifier or wait for anything
// that does. machine is the one that asks: a grant that is not one machine's alone is returned as that machine's, with
// its key, and as nobody's where it is not among those the grant is for.
type GrantStore interface {
	MachineGrant(id, machine string) (MachineGrant, bool)
}

var ErrPeerProof = errors.New("protocol: requesting machine's identity check failed")

// What a machine signs to connect to another. The control plane writes the permit's cnf, so the
// permit alone does not say that the certificate is that machine's. The two certificates make the
// proof worthless to whoever cannot finish this handshake.
type PeerProof struct {
	CPOrigin   string
	CID        string
	MachineID  string
	KeyVersion uint32

	RequesterMachine    string
	RequesterKeyVersion uint32
	RequesterKeyAlg     string
	RequesterKeyID      KeyID

	PermitHash [32]byte
	Grant      string
	Resource   string
	Action     Action

	HostFingerprint      Fingerprint
	RequesterFingerprint Fingerprint
}

func (m PeerProof) Encode() ([]byte, error) {
	if err := ValidateOrigin(m.CPOrigin); err != nil {
		return nil, err
	}
	if m.KeyVersion == 0 || m.RequesterKeyVersion == 0 {
		return nil, fieldErr("key_version", "must be at least 1")
	}
	if err := checkKeyAlg("requester_key_alg", m.RequesterKeyAlg); err != nil {
		return nil, err
	}
	b := appendDomain(make([]byte, 0, 512), DomainConnectPeer)
	var err error
	if b, err = appendStr16(b, "cp_origin", m.CPOrigin); err != nil {
		return nil, err
	}
	if b, err = appendStr16(b, "cid", m.CID); err != nil {
		return nil, err
	}
	if b, err = appendStr16(b, "machine_id", m.MachineID); err != nil {
		return nil, err
	}
	b = appendU32(b, m.KeyVersion)
	if b, err = appendStr16(b, "requester_machine", m.RequesterMachine); err != nil {
		return nil, err
	}
	b = appendU32(b, m.RequesterKeyVersion)
	if b, err = appendStr16(b, "requester_key_alg", m.RequesterKeyAlg); err != nil {
		return nil, err
	}
	b = append(b, m.RequesterKeyID[:]...)
	b = append(b, m.PermitHash[:]...)
	if b, err = appendStr16(b, "grant", m.Grant); err != nil {
		return nil, err
	}
	if b, err = appendStr16(b, "resource", m.Resource); err != nil {
		return nil, err
	}
	if b, err = appendStr16(b, "action", string(m.Action)); err != nil {
		return nil, err
	}
	return appendFP(appendFP(b, m.HostFingerprint), m.RequesterFingerprint), nil
}

// The proof as it is sent: the key and the signature in base64url.
type PeerSignature struct {
	Alg string
	Key string
	Sig string
}

// The caller fills m with its own values, the key's label and ID from the grant it holds and none
// from what it was sent.
func VerifyPeerProof(m PeerProof, s PeerSignature) error {
	pub, err := decodeBase64URLMax(s.Key, maxMachineKey)
	if err != nil {
		return err
	}
	sig, err := decodeBase64URLMax(s.Sig, maxMachineSig)
	if err != nil {
		return err
	}
	key, err := ParseMachineKey(s.Alg, pub)
	if err != nil {
		return err
	}
	if key.ID() != m.RequesterKeyID {
		return ErrPeerProof
	}
	msg, err := m.Encode()
	if err != nil {
		return err
	}
	if !key.Verify(msg, sig) {
		return ErrPeerProof
	}
	return nil
}
