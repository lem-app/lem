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

package devstate

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/lem-app/lem/internal/protocol"
)

// EnrollmentFile is the enrollment record (ADR-0002 §3): machine_id,
// cp_origin, the owner principal, key_version, the permit anchors last
// received and the continuity token.
const EnrollmentFile = "enrollment.json"

const enrollmentSchema = 1

// EnrollmentSchema is the enrollment.json schema this engine reads and
// writes (ADR-0005 §8.3: the release manifest's `format enrollment N`).
const EnrollmentSchema = enrollmentSchema

// ErrNewerSchema is returned for a persisted file a newer engine wrote:
// this binary does not read it and never rewrites it (ADR-0005 §8.3).
// `lem engine run` exits with status 4 on it, which the unit does not
// restart.
var ErrNewerSchema = errors.New("devstate: written by a newer engine: run lem update")

// Anchor is one permit-signing key: kid and base64url public key.
type Anchor struct {
	Kid string `json:"kid"`
	Pub string `json:"pub"`
}

// Owner is the principal pinned at enrollment, {cp_origin, user_id,
// tenant_id} (ADR-0002 §6, ADR-0004 Verifier.Owner).
type Owner struct {
	Iss string `json:"iss"`
	Sub string `json:"sub"`
	Ten string `json:"ten"`
}

// Enrollment is enrollment.json.
type Enrollment struct {
	Schema          int      `json:"schema"`
	CPOrigin        string   `json:"cp_origin"`
	MachineID       string   `json:"machine_id"`
	KeyVersion      uint32   `json:"key_version"`
	Owner           Owner    `json:"owner"`
	PermitAnchors   []Anchor `json:"permit_anchors"`
	ContinuityToken string   `json:"continuity_token"`
}

// Principal is the owner as the verifier pins it.
func (e *Enrollment) Principal() protocol.Principal {
	return protocol.Principal{Issuer: e.Owner.Iss, Subject: e.Owner.Sub, Tenant: e.Owner.Ten}
}

// ContinuityTokenBytes is the raw continuity token, as M_auth hashes it.
func (e *Enrollment) ContinuityTokenBytes() []byte {
	b, _ := protocol.DecodeBase64URL(e.ContinuityToken) // checked by Validate
	return b
}

// Validate checks every member as the CP would have produced it.
func (e *Enrollment) Validate() error {
	switch {
	case e.Schema != enrollmentSchema:
		return fmt.Errorf("devstate: %s: schema %d, want %d", EnrollmentFile, e.Schema, enrollmentSchema)
	case protocol.ValidateOrigin(e.CPOrigin) != nil:
		return fmt.Errorf("devstate: %s: cp_origin is not an https origin", EnrollmentFile)
	case !str16(e.MachineID):
		return fmt.Errorf("devstate: %s: bad machine_id", EnrollmentFile)
	case e.KeyVersion == 0:
		return fmt.Errorf("devstate: %s: key_version must be at least 1", EnrollmentFile)
	case e.Owner.Iss != e.CPOrigin || !str16(e.Owner.Sub) || !str16(e.Owner.Ten):
		return fmt.Errorf("devstate: %s: owner must be {cp_origin, user_id, tenant_id}", EnrollmentFile)
	}
	if b, err := protocol.DecodeBase64URL(e.ContinuityToken); err != nil || len(b) != 32 {
		return fmt.Errorf("devstate: %s: continuity_token is not 32 bytes of base64url", EnrollmentFile)
	}
	if _, err := AnchorSet(e.PermitAnchors); err != nil {
		return fmt.Errorf("devstate: %s: %w", EnrollmentFile, err)
	}
	return nil
}

// AnchorSet validates anchors as auth.ok and the confirm response carry
// them: 1 to 8, distinct kids, each key canonical and of prime order.
func AnchorSet(anchors []Anchor) (*protocol.AnchorSet, error) {
	if len(anchors) == 0 || len(anchors) > 8 {
		return nil, errors.New("permit_anchors: want 1 to 8")
	}
	m := make(map[string][]byte, len(anchors))
	for _, a := range anchors {
		if _, dup := m[a.Kid]; dup {
			return nil, fmt.Errorf("permit_anchors: kid %q twice", a.Kid)
		}
		pub, err := protocol.DecodeBase64URL(a.Pub)
		if err != nil || len(pub) != 32 {
			return nil, fmt.Errorf("permit_anchors: kid %q: not a 32-byte key", a.Kid)
		}
		m[a.Kid] = pub
	}
	return protocol.NewAnchorSet(m)
}

// LoadEnrollment reads and validates enrollment.json. A missing file is
// ErrNotExist (the machine is not enrolled).
func (d *Dir) LoadEnrollment() (*Enrollment, error) {
	b, err := d.ReadFile(EnrollmentFile, 64<<10)
	if err != nil {
		return nil, err
	}
	// The schema first, leniently: a newer file has members this binary
	// does not know, and must be told apart from a corrupt one.
	var peek struct {
		Schema int `json:"schema"`
	}
	if json.Unmarshal(b, &peek) == nil && peek.Schema > enrollmentSchema {
		return nil, fmt.Errorf("%w (%s has schema %d; this engine reads %d)", ErrNewerSchema, EnrollmentFile, peek.Schema, enrollmentSchema)
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	var e Enrollment
	if err := dec.Decode(&e); err != nil {
		return nil, fmt.Errorf("devstate: %s: %w", EnrollmentFile, err)
	}
	if dec.More() {
		return nil, fmt.Errorf("devstate: %s: trailing data", EnrollmentFile)
	}
	if err := e.Validate(); err != nil {
		return nil, err
	}
	return &e, nil
}

// SaveEnrollment writes enrollment.json durably (directory fsync
// included). The continuity rule depends on it: the engine acknowledges a
// new continuity token only after this returns nil (ADR-0002 §7.1 step 6).
func (d *Dir) SaveEnrollment(e *Enrollment) error {
	e.Schema = enrollmentSchema
	if err := e.Validate(); err != nil {
		return err
	}
	b, err := json.MarshalIndent(e, "", "  ")
	if err != nil {
		return fmt.Errorf("devstate: %w", err)
	}
	return d.WriteFile(EnrollmentFile, append(b, '\n'))
}

// RevokedFile records that the control plane closed a session with 4010:
// the owner removed the machine. Its presence alone is the record; the
// engine refuses to start, and the machine must be enrolled again with a
// fresh state directory.
const RevokedFile = "revoked"

// MarkRevoked writes RevokedFile durably.
func (d *Dir) MarkRevoked() error {
	return d.WriteFile(RevokedFile, []byte("revoked by the control plane (4010)\n"))
}

// Revoked reports whether RevokedFile exists. A file that is there but
// cannot be read safely is an error, not "not revoked".
func (d *Dir) Revoked() (bool, error) {
	_, err := d.ReadFile(RevokedFile, 4<<10)
	switch {
	case errors.Is(err, ErrNotExist):
		return false, nil
	case err != nil:
		return false, err
	}
	return true, nil
}

// str16 is the ADR-0002 §5 ID alphabet: 1-255 printable ASCII.
func str16(s string) bool {
	if len(s) < 1 || len(s) > 255 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < 0x21 || s[i] > 0x7e {
			return false
		}
	}
	return true
}
