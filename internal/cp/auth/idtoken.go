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

package auth

import (
	"bytes"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"math"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/protocol"
)

// allowedAlgs is ADR-0002 §4 check 1.
var allowedAlgs = map[string]bool{"RS256": true, "ES256": true, "EdDSA": true}

// claimError carries a fixed reason code for the audit log.
type claimError struct{ reason string }

func (e *claimError) Error() string { return "id_token rejected: " + e.reason }

func refuse(reason string) error { return &claimError{reason: reason} }

// reasonOf returns the audit reason for a sign-in failure.
func reasonOf(err error) string {
	var ce *claimError
	if errors.As(err, &ce) {
		return ce.reason
	}
	return "error"
}

// idClaims is what sign-in takes from a validated id_token.
type idClaims struct {
	Issuer        string
	Subject       string
	Email         string
	EmailVerified bool
	Name          string
	AuthTime      *time.Time
}

// tokenExpect is what the id_token must match.
type tokenExpect struct {
	Issuer     string
	ClientID   string
	NonceHash  []byte
	MaxAgeSent bool
	Now        time.Time
}

// clockLeeway allows for clock skew between the CP and the provider on iat.
const clockLeeway = time.Minute

// checkIDToken is Lem's own validation of an id_token (ADR-0002 §4,
// checks 1-6), run in addition to the OIDC library's. It decodes the token
// itself and relies on nothing the library decided, so N-01 can replace the
// library with a stub that accepts anything and still see every bad token
// refused. The signature is the library's job and is not checked here.
func checkIDToken(raw string, want tokenExpect) (idClaims, error) {
	parts := strings.Split(raw, ".")
	if len(parts) != 3 || parts[2] == "" {
		return idClaims{}, refuse("id_token.shape")
	}
	hb, err := protocol.DecodeBase64URL(parts[0])
	if err != nil {
		return idClaims{}, refuse("id_token.shape")
	}
	var header struct {
		Alg string `json:"alg"`
	}
	if err := json.Unmarshal(hb, &header); err != nil {
		return idClaims{}, refuse("id_token.shape")
	}
	// 1. alg
	if !allowedAlgs[header.Alg] {
		return idClaims{}, refuse("id_token.alg")
	}
	pb, err := protocol.DecodeBase64URL(parts[1])
	if err != nil {
		return idClaims{}, refuse("id_token.shape")
	}
	dec := json.NewDecoder(bytes.NewReader(pb))
	dec.UseNumber()
	var c map[string]json.RawMessage
	if err := dec.Decode(&c); err != nil || dec.More() {
		return idClaims{}, refuse("id_token.shape")
	}

	// 2. iss, exactly.
	iss, ok := str(c, "iss")
	if !ok || iss != want.Issuer {
		return idClaims{}, refuse("id_token.iss")
	}
	// 3. aud contains client_id; azp == client_id when aud has several
	// values (and whenever azp is present at all).
	aud, ok := audience(c["aud"])
	if !ok || !contains(aud, want.ClientID) {
		return idClaims{}, refuse("id_token.aud")
	}
	azp, hasAzp := str(c, "azp")
	if _, present := c["azp"]; present && !hasAzp {
		return idClaims{}, refuse("id_token.azp")
	}
	if (len(aud) > 1 || hasAzp) && azp != want.ClientID {
		return idClaims{}, refuse("id_token.azp")
	}
	// 4. exp, iat and sub are present (and exp is in the future).
	exp, ok := numericDate(c["exp"])
	if !ok {
		return idClaims{}, refuse("id_token.exp")
	}
	if !want.Now.Before(exp) {
		return idClaims{}, refuse("id_token.expired")
	}
	iat, ok := numericDate(c["iat"])
	if !ok || iat.After(want.Now.Add(clockLeeway)) {
		return idClaims{}, refuse("id_token.iat")
	}
	sub, ok := str(c, "sub")
	if !ok || sub == "" || len(sub) > 255 {
		return idClaims{}, refuse("id_token.sub")
	}
	// 5. nonce matches the one this attempt sent.
	nonce, ok := str(c, "nonce")
	if !ok || subtle.ConstantTimeCompare(token.HashString(nonce), want.NonceHash) != 1 {
		return idClaims{}, refuse("id_token.nonce")
	}
	// 6. auth_time is present when max_age was sent.
	out := idClaims{Issuer: iss, Subject: sub}
	if _, present := c["auth_time"]; present {
		at, ok := numericDate(c["auth_time"])
		if !ok {
			return idClaims{}, refuse("id_token.auth_time")
		}
		out.AuthTime = &at
	} else if want.MaxAgeSent {
		return idClaims{}, refuse("id_token.auth_time")
	}

	out.Email, _ = str(c, "email")
	if v, present := c["email_verified"]; present {
		var b bool
		if json.Unmarshal(v, &b) == nil {
			out.EmailVerified = b
		}
	}
	out.Name, _ = str(c, "name")
	out.Email = displayText(out.Email, 254)
	out.Name = displayText(out.Name, 128)
	return out, nil
}

func str(c map[string]json.RawMessage, name string) (string, bool) {
	raw, ok := c[name]
	if !ok {
		return "", false
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return "", false
	}
	return s, true
}

func audience(raw json.RawMessage) ([]string, bool) {
	if raw == nil {
		return nil, false
	}
	var one string
	if err := json.Unmarshal(raw, &one); err == nil {
		return []string{one}, true
	}
	var many []string
	if err := json.Unmarshal(raw, &many); err != nil || len(many) == 0 {
		return nil, false
	}
	return many, true
}

func contains(list []string, v string) bool {
	for _, s := range list {
		if s == v {
			return true
		}
	}
	return false
}

// numericDate reads an RFC 7519 NumericDate: a JSON number of seconds,
// finite and positive. A string, null or missing claim is refused.
func numericDate(raw json.RawMessage) (time.Time, bool) {
	// A JSON number starts with a digit (a sign would make it negative);
	// json.Number would also take a quoted string.
	if len(raw) == 0 || raw[0] < '0' || raw[0] > '9' {
		return time.Time{}, false
	}
	var n json.Number
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&n); err != nil {
		return time.Time{}, false
	}
	f, err := n.Float64()
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) || f <= 0 || f > 1<<40 {
		return time.Time{}, false
	}
	return time.Unix(int64(f), 0), true
}

// displayText keeps a display string the CP stores and hands to agents
// (which sanitise again, ADR-0002 App. B R2-2): valid UTF-8, no C0, C1 or
// bidi controls, at most max bytes.
func displayText(s string, max int) string {
	if !utf8.ValidString(s) {
		return ""
	}
	var b strings.Builder
	for _, r := range s {
		if r < 0x20 || (r >= 0x7f && r < 0xa0) || (r >= 0x202a && r <= 0x202e) ||
			(r >= 0x2066 && r <= 0x2069) || r == 0x200e || r == 0x200f || r == 0x061c {
			continue
		}
		if b.Len()+utf8.RuneLen(r) > max {
			break
		}
		b.WriteRune(r)
	}
	return b.String()
}
