// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import "crypto/sha256"

// No decoders: every verifier rebuilds the message from values it already holds, so no party ever parses one.

const (
	DomainEnrollConfirm = "lem-enroll-confirm-v1"
	DomainEngineAuth    = "lem-engine-auth-v1"
	DomainConnectHost   = "lem-connect-host-v1"
	DomainMachineLeave  = "lem-machine-leave-v1"
	DomainConnectPeer   = "lem-connect-peer-v1"
)

const (
	DecisionAccept = "accept"
	DecisionReject = "reject"
)

type EnrollConfirm struct {
	CPOrigin        string
	EnrollmentID    string
	DevicePub       [32]byte
	EnrollChallenge [32]byte
	Decision        string
	TenantID        string
	OwnerUserID     string
}

func (m EnrollConfirm) Encode() ([]byte, error) {
	if err := ValidateOrigin(m.CPOrigin); err != nil {
		return nil, err
	}
	if m.Decision != DecisionAccept && m.Decision != DecisionReject {
		return nil, fieldErr("decision", "must be %q or %q", DecisionAccept, DecisionReject)
	}
	b := appendDomain(make([]byte, 0, 256), DomainEnrollConfirm)
	var err error
	if b, err = appendStr16(b, "cp_origin", m.CPOrigin); err != nil {
		return nil, err
	}
	if b, err = appendStr16(b, "enrollment_id", m.EnrollmentID); err != nil {
		return nil, err
	}
	b = append(b, m.DevicePub[:]...)
	b = append(b, m.EnrollChallenge[:]...)
	if b, err = appendStr16(b, "decision", m.Decision); err != nil {
		return nil, err
	}
	if b, err = appendStr16(b, "tenant_id", m.TenantID); err != nil {
		return nil, err
	}
	if b, err = appendStr16(b, "owner_user_id", m.OwnerUserID); err != nil {
		return nil, err
	}
	return b, nil
}

// An engine without a continuity token passes nil; the layout then carries SHA-256 of the empty string.
type EngineAuth struct {
	CPOrigin        string
	MachineID       string
	KeyVersion      uint32
	Challenge       [32]byte
	ContinuityToken []byte
}

func (m EngineAuth) Encode() ([]byte, error) {
	if err := ValidateOrigin(m.CPOrigin); err != nil {
		return nil, err
	}
	if m.KeyVersion == 0 {
		return nil, fieldErr("key_version", "must be at least 1")
	}
	b := appendDomain(make([]byte, 0, 192), DomainEngineAuth)
	var err error
	if b, err = appendStr16(b, "cp_origin", m.CPOrigin); err != nil {
		return nil, err
	}
	if b, err = appendStr16(b, "machine_id", m.MachineID); err != nil {
		return nil, err
	}
	b = appendU32(b, m.KeyVersion)
	b = append(b, m.Challenge[:]...)
	h := sha256.Sum256(m.ContinuityToken)
	return append(b, h[:]...), nil
}

// The machine's word that it leaves its account.
type MachineLeave struct {
	CPOrigin   string
	MachineID  string
	KeyVersion uint32
	Challenge  [32]byte
}

func (m MachineLeave) Encode() ([]byte, error) {
	if err := ValidateOrigin(m.CPOrigin); err != nil {
		return nil, err
	}
	if m.KeyVersion == 0 {
		return nil, fieldErr("key_version", "must be at least 1")
	}
	b := appendDomain(make([]byte, 0, 192), DomainMachineLeave)
	var err error
	if b, err = appendStr16(b, "cp_origin", m.CPOrigin); err != nil {
		return nil, err
	}
	if b, err = appendStr16(b, "machine_id", m.MachineID); err != nil {
		return nil, err
	}
	b = appendU32(b, m.KeyVersion)
	return append(b, m.Challenge[:]...), nil
}

type HostProof struct {
	CPOrigin        string
	CID             string
	MachineID       string
	KeyVersion      uint32
	PermitHash      [32]byte
	HostFingerprint Fingerprint // fp_H, the host's DTLS certificate
}

func (m HostProof) Encode() ([]byte, error) {
	if err := ValidateOrigin(m.CPOrigin); err != nil {
		return nil, err
	}
	if m.KeyVersion == 0 {
		return nil, fieldErr("key_version", "must be at least 1")
	}
	b := appendDomain(make([]byte, 0, 192), DomainConnectHost)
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
	b = append(b, m.PermitHash[:]...)
	return appendFP(b, m.HostFingerprint), nil
}

// Over the compact JWS exactly as received.
func PermitHash(compact []byte) [32]byte { return sha256.Sum256(compact) }

const DomainOpRequest = "lem-op-request-v1"

const MaxOperationRequestBytes = 16 << 10

// No canonical form: the CP relays exactly the bytes it hashed, so two documents that differ
// only in whitespace hash differently, as they must.
func RequestHash(request []byte) [32]byte {
	h := sha256.New()
	h.Write(appendDomain(nil, DomainOpRequest))
	h.Write(request)
	var out [32]byte
	h.Sum(out[:0])
	return out
}
