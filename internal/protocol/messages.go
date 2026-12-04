// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

package protocol

import "crypto/sha256"

// The three signed layouts of ADR-0002 §5. Each has exactly one encoder.
// There are no decoders: every verifier rebuilds the message from values it
// already holds (the CP from its rows, the browser from its own request)
// and checks the signature over that, so no party ever parses one.

// Domain tags, fed to D().
const (
	DomainEnrollConfirm = "lem-enroll-confirm-v1"
	DomainEngineAuth    = "lem-engine-auth-v1"
	DomainConnectHost   = "lem-connect-host-v1"
)

// Enrollment decisions carried by M_confirm.
const (
	DecisionAccept = "accept"
	DecisionReject = "reject"
)

// EnrollConfirm holds the fields of M_confirm (§6, step "confirm").
type EnrollConfirm struct {
	CPOrigin        string
	EnrollmentID    string
	DevicePub       [32]byte
	EnrollChallenge [32]byte
	Decision        string // DecisionAccept or DecisionReject
	TenantID        string
	OwnerUserID     string
}

// Encode returns
//
//	D("lem-enroll-confirm-v1") ‖ str16(cp_origin) ‖ str16(enrollment_id) ‖
//	F32(device_pub) ‖ F32(enroll_challenge) ‖ str16(decision) ‖
//	str16(tenant_id) ‖ str16(owner_user_id)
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

// EngineAuth holds the fields of M_auth (§7.1). ContinuityToken is the raw
// token bytes (after base64url decoding); an engine without one passes nil,
// and the layout then carries SHA-256 of the empty string.
type EngineAuth struct {
	CPOrigin        string
	MachineID       string
	KeyVersion      uint32
	Challenge       [32]byte
	ContinuityToken []byte
}

// Encode returns
//
//	D("lem-engine-auth-v1") ‖ str16(cp_origin) ‖ str16(machine_id) ‖
//	u32be(key_version) ‖ F32(challenge) ‖ F32(SHA-256(continuity_token))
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

// HostProof holds the fields of M_host (§5, §9): what the host signs with
// its device key, and what the browser rebuilds from its own values.
type HostProof struct {
	CPOrigin        string
	CID             string
	MachineID       string
	KeyVersion      uint32
	PermitHash      [32]byte
	HostFingerprint Fingerprint // fp_H, the host's DTLS certificate
}

// Encode returns
//
//	D("lem-connect-host-v1") ‖ str16(cp_origin) ‖ str16(cid) ‖
//	str16(machine_id) ‖ u32be(key_version) ‖ F32(permit_hash) ‖ fp(fp_H)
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

// PermitHash is SHA-256 over the compact JWS exactly as received (§5).
func PermitHash(compact []byte) [32]byte { return sha256.Sum256(compact) }

// DomainOpRequest tags the operation request hash.
const DomainOpRequest = "lem-op-request-v1"

// MaxOperationRequestBytes caps the operation request document. Its
// members are a key, a kind, a target and small args (a label of at most
// 64 bytes, a path), so 16 KiB is generous.
const MaxOperationRequestBytes = 16 << 10

// RequestHash is rqh (ADR-0002 §8.2, ADR-0004 §9): the operation request is
// one JSON document, treated as opaque bytes by the CP, and
//
//	rqh = SHA-256(D("lem-op-request-v1") ‖ raw request bytes)
//
// There is no canonical form: the CP relays exactly the bytes it hashed,
// and the engine hashes exactly the bytes it received, so two documents that
// differ only in whitespace hash differently, as they must.
func RequestHash(request []byte) [32]byte {
	h := sha256.New()
	h.Write(appendDomain(nil, DomainOpRequest))
	h.Write(request)
	var out [32]byte
	h.Sum(out[:0])
	return out
}
