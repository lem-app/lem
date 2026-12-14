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

import "errors"

var ErrHostProof = errors.New("protocol: host identity check failed")

// The same check as lem-protocol.js verifyOffer; must stay in step with it.
type OfferCheck struct {
	CPOrigin   string
	CID        string
	MachineID  string
	KeyVersion uint32
	Permit     string
	HostKey    string
	Proof      string
	OfferSDP   string
}

// Only on success may the frame call setRemoteDescription.
func VerifyOffer(c OfferCheck) (Fingerprint, error) {
	if !compactShape(c.Permit) {
		return Fingerprint{}, ErrHostProof
	}
	pub, err := decodeBase64URLN(c.HostKey, 32)
	if err != nil {
		return Fingerprint{}, ErrHostProof
	}
	sig, err := decodeBase64URLN(c.Proof, 64)
	if err != nil {
		return Fingerprint{}, ErrHostProof
	}
	fpH, err := ParseSDPFingerprint(c.OfferSDP)
	if err != nil {
		return Fingerprint{}, ErrHostProof
	}
	msg, err := HostProof{
		CPOrigin:        c.CPOrigin,
		CID:             c.CID,
		MachineID:       c.MachineID,
		KeyVersion:      c.KeyVersion,
		PermitHash:      PermitHash([]byte(c.Permit)),
		HostFingerprint: fpH,
	}.Encode()
	if err != nil || !VerifyEd25519(pub, msg, sig) {
		return Fingerprint{}, ErrHostProof
	}
	return fpH, nil
}

// The browser hashes the permit without verifying it, but anything else is not
// a permit the host could have accepted.
func compactShape(s string) bool {
	segs, n := 0, 0
	for i := 0; i < len(s); i++ {
		switch {
		case s[i] == '.':
			if n == 0 {
				return false
			}
			segs, n = segs+1, 0
		case isB64URLChar(s[i]):
			n++
		default:
			return false
		}
	}
	return segs == 2 && n > 0
}
