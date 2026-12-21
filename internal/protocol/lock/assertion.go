// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package lock

import (
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"slices"

	"github.com/lem-app/lem/internal/protocol"
)

// Assertion is what navigator.credentials.get() returned for a passkey, as it returned it.
type Assertion struct {
	CredentialID      []byte
	AuthenticatorData []byte
	ClientDataJSON    []byte
	Signature         []byte
}

func (a Assertion) check() error {
	if len(a.CredentialID) > maxCredentialID || len(a.AuthenticatorData) > maxAuthData ||
		len(a.ClientDataJSON) > maxClientData || len(a.Signature) > maxSignature {
		return ErrSize
	}
	return nil
}

// Expected is what an assertion must have been made for.
type Expected struct {
	RPID      string
	Origins   []string
	Challenge [32]byte
}

const (
	flagUserPresent    = 1 << 0
	flagUserVerified   = 1 << 2
	flagBackupEligible = 1 << 3
	flagBackedUp       = 1 << 4
	flagAttested       = 1 << 6
	flagExtensions     = 1 << 7

	// rpIdHash ‖ flags ‖ signCount, and nothing more without extensions.
	authDataLen = 32 + 1 + 4
)

// VerifyAssertion checks that a passkey in the set made the assertion, with the person verified,
// for exactly what is expected. The signature counter is not read: a synced passkey always
// reports 0.
func VerifyAssertion(set []Passkey, want Expected, a Assertion) error {
	if err := a.check(); err != nil {
		return err
	}
	if err := checkClientData(a.ClientDataJSON, want); err != nil {
		return err
	}
	if err := checkAuthData(a.AuthenticatorData, want.RPID); err != nil {
		return err
	}
	for _, p := range set {
		if bytes.Equal(p.CredentialID, a.CredentialID) && p.signed(a.AuthenticatorData, a.ClientDataJSON, a.Signature) {
			return nil
		}
	}
	return ErrNotSigned
}

func checkClientData(b []byte, want Expected) error {
	// Members this does not know are allowed, as WebAuthn requires; a repeated one is not, since
	// two parsers could read it two ways.
	m, err := protocol.ParseStrictObject(b)
	if err != nil {
		return ErrClientData
	}
	if s, ok := jsonString(m["type"]); !ok || s != "webauthn.get" {
		return ErrType
	}
	challenge, ok := jsonString(m["challenge"])
	if !ok || subtle.ConstantTimeCompare([]byte(challenge), []byte(protocol.EncodeBase64URL(want.Challenge[:]))) != 1 {
		return ErrChallenge
	}
	if s, ok := jsonString(m["origin"]); !ok || !slices.Contains(want.Origins, s) {
		return ErrOrigin
	}
	// Lem never asks from inside another site's frame.
	if v, ok := m["crossOrigin"]; ok && string(v) != "false" {
		return ErrCrossOrigin
	}
	if _, ok := m["topOrigin"]; ok {
		return ErrCrossOrigin
	}
	return nil
}

func jsonString(v json.RawMessage) (string, bool) {
	if len(v) == 0 || v[0] != '"' {
		return "", false
	}
	var s string
	err := json.Unmarshal(v, &s)
	return s, err == nil
}

func checkAuthData(b []byte, rpID string) error {
	if len(b) < authDataLen {
		return ErrAuthData
	}
	// Only a new passkey's data carries a credential.
	if b[32]&flagAttested != 0 {
		return ErrAuthData
	}
	// Whatever extensions answered stands at the end, under the signature like the rest. Nothing
	// here depends on it, so it is not read.
	if (b[32]&flagExtensions != 0) != (len(b) > authDataLen) {
		return ErrAuthData
	}
	id := sha256.Sum256([]byte(rpID))
	if !bytes.Equal(b[:32], id[:]) {
		return ErrRPIDHash
	}
	flags := b[32]
	if flags&flagUserPresent == 0 {
		return ErrUserPresent
	}
	if flags&flagUserVerified == 0 {
		return ErrUserVerified
	}
	if flags&flagBackedUp != 0 && flags&flagBackupEligible == 0 {
		return ErrBackupState
	}
	return nil
}
