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

// Permits (ADR-0002 §8) are compact JWS with EdDSA (RFC 8037), signed by
// the CP and verified by the host.
//
// Why a minimal strict implementation and not a JWT library. ADR-0002
// §8.3 item 3 suggests golang-jwt/jwt/v5 [A]. Checked against what the ADR
// needs, the library would contribute only base64url and the Ed25519 call,
// both standard library, while each of these would still need Lem code
// around it or would have to be switched off:
//
//   - duplicate members: encoding/json (which golang-jwt uses) keeps the
//     last of duplicate header parameters or claims, so a second "aud" or
//     "kid" would pass unnoticed;
//   - claim types: its NumericDate decodes through json.Number, which also
//     accepts a JSON string such as "exp":"1795800060", and fractions;
//   - time: it validates against time.Now unless given WithTimeFunc, while
//     §7.3 requires CP time on the monotonic clock;
//   - the header allowlist, typ, the single-string aud, pv and the
//     resource grammar are Lem's anyway (§8.3 item 4: "does not rely on
//     library defaults").
//
// So the token is parsed here: exactly three strict base64url segments, a
// header that is exactly {alg, typ, kid} with alg pinned to "EdDSA", strict
// Ed25519 over the exact received bytes, and claims read by name and type
// with every member required and no other allowed. Nothing is inferred from
// the token about how to verify it except kid, which is looked up in the
// current session's anchors.

import (
	"bytes"
	"crypto/ed25519"
	"encoding/json"
	"strings"
	"time"
)

// Header typ values (§8.1, §8.2).
const (
	TypConnection = "lem-conn+jwt"
	TypOperation  = "lem-op+jwt"
	algEdDSA      = "EdDSA"
	// AudiencePrefix precedes the machine ID in aud.
	AudiencePrefix = "lem:machine:"
	// PermitVersion is the pv of the owner's permits, connection and
	// operation alike: they keep it (ADR-0010 §6.2).
	PermitVersion = 1
	// PermitVersionGuest is the pv of a guest permit (ADR-0010 §6.2): the
	// owner's connection permit plus grt, the share that admits a Lem user
	// who is not the owner, and the action terminal.view. Sharing landed
	// before ADR-0009, so it takes 2. An engine that predates it refuses
	// pv 2 outright, so no guest permit can be read as an owner's.
	PermitVersionGuest = 2
)

// Message size limits of ADR-0002 §8.3 item 1 (ADR-0004 §9 for the
// envelope). Enforcing them on whole messages is the transport's job;
// the verifier refuses evidence longer than MaxPermitBytes.
const (
	MaxConnectionRequestBytes = 16 << 10
	MaxEnvelopeBytes          = 256 << 10
	MaxPermitBytes            = MaxConnectionRequestBytes
)

// Transport is the signed trn claim.
type Transport string

const (
	TransportAuto  Transport = "auto"
	TransportRelay Transport = "relay"
)

// Reason is the code a host reports to the CP for audit when it rejects a
// permit (§8.3). The browser and the requester only ever see the uniform
// "rejected" / not_found.
type Reason string

const (
	ReasonSize      Reason = "size"      // §8.3.1
	ReasonMalformed Reason = "malformed" // not three strict base64url segments
	ReasonHeader    Reason = "header"    // §8.3.2
	ReasonSignature Reason = "signature" // §8.3.3
	ReasonClaims    Reason = "claims"    // §8.3.4
	ReasonBinding   Reason = "binding"   // §8.3.5
	ReasonTime      Reason = "time"      // §8.3.6
	ReasonEpoch     Reason = "epoch"     // §8.3.7
	ReasonRevoked   Reason = "revoked"   // §8.3.7
	ReasonReplay    Reason = "replay"    // §8.3.7
	ReasonScope     Reason = "scope"     // §8.3.8, grammar
	ReasonResource  Reason = "resource"  // §8.3.8, existence
	ReasonPrincipal Reason = "principal" // §8.3.9
	ReasonOperation Reason = "operation" // §8.2, opk / rqh
	ReasonLease     Reason = "lease"     // a lease step: deadline, fp_B, certificate
)

// RejectError is every error the permit code returns.
type RejectError struct {
	Reason Reason
	Detail string // for the local journal; never sent to the browser
}

// Error names the reason only, so an error forwarded as is (for example in
// connection.error) leaks nothing more; Detail is for the local journal.
func (e *RejectError) Error() string { return "permit rejected: " + string(e.Reason) }

func reject(r Reason, detail string) *RejectError { return &RejectError{Reason: r, Detail: detail} }

func rejectErr(r Reason, err error) *RejectError { return &RejectError{Reason: r, Detail: err.Error()} }

// PermitClaims are the claims both permit types carry. Res and Act are the
// permit's single resource and single action: per the coordinator's
// amendment to ADR-0002 a permit names exactly one resource, so the §8.1
// scp list is replaced by these two strings (implementation notes).
type PermitClaims struct {
	Issuer      string `json:"iss"`
	Audience    string `json:"aud"`
	Subject     string `json:"sub"`
	Tenant      string `json:"ten"`
	PermitID    string `json:"jti"`
	IssuedAt    int64  `json:"iat"`
	NotBefore   int64  `json:"nbf"`
	Expires     int64  `json:"exp"`
	PolicyEpoch uint64 `json:"pev"`
	KeyVersion  uint32 `json:"mkv"`
	Resource    string `json:"res"`
	Action      Action `json:"act"`
	Version     uint64 `json:"pv"`
}

// Confirmation is cnf: the browser certificate the permit is bound to.
type Confirmation struct {
	X5tS256 string `json:"x5t#S256"`
}

// ConnectionClaims are a connection permit's claims (§8.1). Grant is grt
// (ADR-0010 §6.2): required in a guest permit (pv 2), absent from the
// owner's (pv 1).
type ConnectionClaims struct {
	PermitClaims
	SessionID    string       `json:"sid"`
	CID          string       `json:"cid"`
	Transport    Transport    `json:"trn"`
	Confirmation Confirmation `json:"cnf"`
	Grant        string       `json:"grt,omitempty"`
}

// OperationClaims are an operation permit's claims (§8.2). RequestHash is
// base64url of the 32-byte RequestHash.
type OperationClaims struct {
	PermitClaims
	OpKey       string `json:"opk"`
	RequestHash string `json:"rqh"`
}

// MachineID returns aud without its prefix, or "" if aud lacks it.
func (c PermitClaims) MachineID() string {
	id, ok := strings.CutPrefix(c.Audience, AudiencePrefix)
	if !ok {
		return ""
	}
	return id
}

// Validate checks everything about a connection permit that does not
// depend on the host's state or the time: what the CP checks before
// signing, and what the host checks after parsing (§8.3 items 4, 6 and 8,
// less the clock and resource existence).
func (c ConnectionClaims) Validate() error {
	if err := c.validateClaims(); err != nil {
		return err
	}
	if err := c.validateLifetime(MaxConnPermitLifetime); err != nil {
		return err
	}
	if _, err := c.scope(TypConnection); err != nil {
		return err
	}
	return nil
}

// Validate is the operation-permit counterpart of ConnectionClaims.Validate.
func (c OperationClaims) Validate() error {
	if err := c.validateClaims(); err != nil {
		return err
	}
	if err := c.validateLifetime(MaxOpPermitLifetime); err != nil {
		return err
	}
	if _, err := c.scope(TypOperation); err != nil {
		return err
	}
	return nil
}

func (c ConnectionClaims) validateClaims() *RejectError {
	if err := c.PermitClaims.validateClaims(); err != nil {
		return err
	}
	if !validRandomID(c.SessionID) {
		return reject(ReasonClaims, "sid: not 16 random bytes in base64url")
	}
	if !validRandomID(c.CID) {
		return reject(ReasonClaims, "cid: not 16 random bytes in base64url")
	}
	if c.Transport != TransportAuto && c.Transport != TransportRelay {
		return reject(ReasonClaims, "trn: not auto or relay")
	}
	if _, err := decodeBase64URLN(c.Confirmation.X5tS256, 32); err != nil {
		return reject(ReasonClaims, "cnf.x5t#S256: not 32 bytes in base64url")
	}
	switch {
	case c.Version == PermitVersion && c.Grant != "":
		return reject(ReasonClaims, "grt: not in a pv 1 permit")
	case c.Version == PermitVersionGuest && !ValidShareID(c.Grant):
		return reject(ReasonClaims, "grt: not shr_ and a ULID")
	case c.Version == PermitVersion && c.Action == ActTerminalView:
		return reject(ReasonScope, "act: terminal.view is a guest permit's")
	}
	return nil
}

func (c OperationClaims) validateClaims() *RejectError {
	if err := c.PermitClaims.validateClaims(); err != nil {
		return err
	}
	if c.Version != PermitVersion {
		return reject(ReasonClaims, "pv: an operation permit's must be 1")
	}
	if !validStr16(c.OpKey) {
		return reject(ReasonClaims, "opk: not 1-255 printable ASCII")
	}
	if _, err := decodeBase64URLN(c.RequestHash, 32); err != nil {
		return reject(ReasonClaims, "rqh: not 32 bytes in base64url")
	}
	return nil
}

func (c PermitClaims) validateClaims() *RejectError {
	switch {
	case ValidateOrigin(c.Issuer) != nil:
		return reject(ReasonClaims, "iss: not a serialized https origin")
	case !validStr16(c.Audience) || !validStr16(c.MachineID()):
		return reject(ReasonClaims, "aud: not lem:machine:<id>")
	case !validStr16(c.Subject):
		return reject(ReasonClaims, "sub: not 1-255 printable ASCII")
	case !validStr16(c.Tenant):
		return reject(ReasonClaims, "ten: not 1-255 printable ASCII")
	case !validRandomID(c.PermitID):
		return reject(ReasonClaims, "jti: not 16 random bytes in base64url")
	case c.IssuedAt < 0 || c.NotBefore < 0 || c.Expires < 0 || c.Expires > maxSafeInt:
		return reject(ReasonClaims, "iat/nbf/exp: out of range")
	case c.PolicyEpoch > maxSafeInt:
		return reject(ReasonClaims, "pev: out of range")
	case c.KeyVersion == 0:
		return reject(ReasonClaims, "mkv: must be at least 1")
	case c.Version != PermitVersion && c.Version != PermitVersionGuest:
		return reject(ReasonClaims, "pv: must be 1 or 2")
	}
	return nil
}

// validateLifetime is the structural half of §8.3 item 6: iat <= nbf < exp
// and exp - iat within the permit type's bound.
func (c PermitClaims) validateLifetime(max time.Duration) *RejectError {
	if c.IssuedAt > c.NotBefore || c.NotBefore >= c.Expires {
		return reject(ReasonTime, "need iat <= nbf < exp")
	}
	// Compare in whole seconds: exp - iat can reach 2^53, and multiplying
	// it into a Duration would overflow int64 and wrap negative.
	if c.Expires-c.IssuedAt > int64(max/time.Second) {
		return reject(ReasonTime, "exp - iat exceeds the permit lifetime")
	}
	return nil
}

// scope applies the single-resource grammar (§8.1, §8.2 as amended). The
// action decides the kind, and the resource must be an exact ID of that
// kind: trm_ or app_ followed by an upper-case Crockford ULID, or, for the
// two *.create operations and app.discover, exactly this permit's machine
// ID.
func (c PermitClaims) scope(typ string) (Scope, *RejectError) {
	var kind Kind
	switch typ {
	case TypConnection:
		switch c.Action {
		case ActTerminalAttach, ActTerminalView:
			kind = KindTerminal
		case ActAppOpen:
			kind = KindApp
		default:
			return Scope{}, reject(ReasonScope, "act: not a connection action")
		}
	case TypOperation:
		switch c.Action {
		case ActTerminalCreate, ActAppCreate, ActAppDiscover:
			kind = KindMachine
		case ActTerminalStop, ActTerminalRename:
			kind = KindTerminal
		case ActAppDelete, ActAppRename:
			kind = KindApp
		case ActShareGrant:
			// The shared resource: a terminal now, an app from phase 1b.
			switch {
			case strings.HasPrefix(c.Resource, "trm_"):
				kind = KindTerminal
			case strings.HasPrefix(c.Resource, "app_"):
				kind = KindApp
			default:
				return Scope{}, reject(ReasonScope, "res: share.grant names a terminal or an app")
			}
		default:
			return Scope{}, reject(ReasonScope, "act: not an operation action")
		}
	default:
		return Scope{}, reject(ReasonScope, "unknown permit type")
	}
	switch kind {
	case KindMachine:
		if c.Resource != c.MachineID() {
			return Scope{}, reject(ReasonScope, "res: a create names this machine")
		}
	default:
		if !validResourceID(kind, c.Resource) {
			return Scope{}, reject(ReasonScope, "res: not an exact "+string(kind)+" ID")
		}
	}
	return Scope{Resource: Ref{Kind: kind, ID: c.Resource}, Actions: []Action{c.Action}}, nil
}

// validResourceID: "trm_" or "app_" and a 26-character ULID in canonical
// upper-case Crockford base32, first character 0-7 (ADR-0004 §3.1, §8).
func validResourceID(kind Kind, id string) bool {
	var prefix string
	switch kind {
	case KindTerminal:
		prefix = "trm_"
	case KindApp:
		prefix = "app_"
	default:
		return false
	}
	u, ok := strings.CutPrefix(id, prefix)
	if !ok || len(u) != 26 || u[0] < '0' || u[0] > '7' {
		return false
	}
	for i := 0; i < len(u); i++ {
		if !strings.ContainsRune(crockford, rune(u[i])) {
			return false
		}
	}
	return true
}

const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

// validRandomID: a 22-character random ID (jti, cid, sid) is base64url of
// exactly 16 bytes, so its last character carries no stray bits.
func validRandomID(s string) bool {
	if len(s) != 22 {
		return false
	}
	_, err := decodeBase64URLN(s, 16)
	return err == nil
}

// AnchorSet is the permit-signing keys of one control session, by kid.
type AnchorSet struct{ keys map[string]ed25519.PublicKey }

// NewAnchorSet validates and copies the anchors from auth.ok. Each kid must
// be 1-255 printable ASCII and each key a strict Ed25519 public key.
func NewAnchorSet(anchors map[string][]byte) (*AnchorSet, error) {
	if len(anchors) == 0 {
		return nil, fieldErr("permit_anchors", "empty")
	}
	s := &AnchorSet{keys: make(map[string]ed25519.PublicKey, len(anchors))}
	for kid, pub := range anchors {
		if !validStr16(kid) {
			return nil, fieldErr("permit_anchors", "bad kid")
		}
		if err := ValidatePublicKey(pub); err != nil {
			return nil, fieldErr("permit_anchors", "bad key for kid %q", kid)
		}
		s.keys[kid] = bytes.Clone(pub)
	}
	return s, nil
}

func (s *AnchorSet) key(kid string) (ed25519.PublicKey, bool) {
	if s == nil {
		return nil, false
	}
	k, ok := s.keys[kid]
	return k, ok
}

type jwsHeader struct {
	Alg string `json:"alg"`
	Typ string `json:"typ"`
	Kid string `json:"kid"`
}

// SignConnectionPermit is the CP's signer. It sets iat = nbf = now and
// exp = now + ConnPermitLifetime itself, overwriting whatever c holds, then
// validates c and signs it with key under kid.
func SignConnectionPermit(c ConnectionClaims, now time.Time, kid string, key ed25519.PrivateKey) (string, error) {
	c.PermitClaims.setTimes(now, ConnPermitLifetime)
	if err := c.Validate(); err != nil {
		return "", err
	}
	return signJWS(TypConnection, kid, key, c)
}

// SignOperationPermit is SignConnectionPermit for operation permits, with
// exp = now + OpPermitLifetime.
func SignOperationPermit(c OperationClaims, now time.Time, kid string, key ed25519.PrivateKey) (string, error) {
	c.PermitClaims.setTimes(now, OpPermitLifetime)
	if err := c.Validate(); err != nil {
		return "", err
	}
	return signJWS(TypOperation, kid, key, c)
}

func (c *PermitClaims) setTimes(now time.Time, lifetime time.Duration) {
	c.IssuedAt = now.Unix()
	c.NotBefore = c.IssuedAt
	c.Expires = c.IssuedAt + int64(lifetime/time.Second)
}

func signJWS(typ, kid string, key ed25519.PrivateKey, claims any) (string, error) {
	if !validStr16(kid) {
		return "", fieldErr("kid", "not 1-255 printable ASCII")
	}
	if len(key) != ed25519.PrivateKeySize {
		return "", fieldErr("key", "not an Ed25519 private key")
	}
	h, err := json.Marshal(jwsHeader{Alg: algEdDSA, Typ: typ, Kid: kid})
	if err != nil {
		return "", err
	}
	p, err := json.Marshal(claims)
	if err != nil {
		return "", err
	}
	input := EncodeBase64URL(h) + "." + EncodeBase64URL(p)
	return input + "." + EncodeBase64URL(ed25519.Sign(key, []byte(input))), nil
}

// verifiedJWS is a token whose structure, header and signature passed.
type verifiedJWS struct {
	payload []byte
	hash    [32]byte
}

// verifyJWS performs §8.3 items 1-3 for a token of the expected typ.
func verifyJWS(evidence []byte, typ string, anchors *AnchorSet) (verifiedJWS, *RejectError) {
	if len(evidence) == 0 || len(evidence) > MaxPermitBytes {
		return verifiedJWS{}, reject(ReasonSize, "permit length out of range")
	}
	parts := bytes.Split(evidence, []byte{'.'})
	if len(parts) != 3 || len(parts[0]) == 0 || len(parts[1]) == 0 || len(parts[2]) == 0 {
		return verifiedJWS{}, reject(ReasonMalformed, "not three non-empty segments")
	}
	hdr, err1 := DecodeBase64URL(string(parts[0]))
	payload, err2 := DecodeBase64URL(string(parts[1]))
	sig, err3 := DecodeBase64URL(string(parts[2]))
	if err1 != nil || err2 != nil || err3 != nil {
		return verifiedJWS{}, reject(ReasonMalformed, "segment is not strict base64url")
	}

	// §8.3.2: the header is exactly {alg, typ, kid}; nothing else (jku, jwk,
	// x5u, x5c, crit, ...) and no duplicates.
	hm, err := strictObject(hdr)
	if err != nil {
		return verifiedJWS{}, rejectErr(ReasonHeader, err)
	}
	hc := newClaimSet(hm)
	alg, gotTyp, kid := hc.str("alg"), hc.str("typ"), hc.str("kid")
	if err := hc.done(); err != nil {
		return verifiedJWS{}, rejectErr(ReasonHeader, err)
	}
	if alg != algEdDSA {
		return verifiedJWS{}, reject(ReasonHeader, "alg is not EdDSA")
	}
	if gotTyp != typ {
		return verifiedJWS{}, reject(ReasonHeader, "typ is not "+typ)
	}
	pub, ok := anchors.key(kid)
	if !ok {
		return verifiedJWS{}, reject(ReasonHeader, "kid is not in the current session's anchors")
	}

	// §8.3.3: over the exact received bytes of the first two segments.
	input := evidence[:len(parts[0])+1+len(parts[1])]
	if !VerifyEd25519(pub, input, sig) {
		return verifiedJWS{}, reject(ReasonSignature, "signature does not verify")
	}
	return verifiedJWS{payload: payload, hash: PermitHash(evidence)}, nil
}

// readCommon reads the shared claims by name and type (§8.3.4).
func readCommon(c *claimSet) PermitClaims {
	return PermitClaims{
		Issuer:      c.str("iss"),
		Audience:    c.str("aud"),
		Subject:     c.str("sub"),
		Tenant:      c.str("ten"),
		PermitID:    c.str("jti"),
		IssuedAt:    int64(c.uint("iat", 0, maxSafeInt)),
		NotBefore:   int64(c.uint("nbf", 0, maxSafeInt)),
		Expires:     int64(c.uint("exp", 0, maxSafeInt)),
		PolicyEpoch: c.uint("pev", 0, maxSafeInt),
		KeyVersion:  uint32(c.uint("mkv", 1, 1<<32-1)),
		Resource:    c.str("res"),
		Action:      Action(c.str("act")),
		Version:     c.uint("pv", PermitVersion, PermitVersionGuest),
	}
}

// parseConnectionClaims decodes a verified payload: every claim present,
// with its type, and no other claim.
func parseConnectionClaims(payload []byte) (ConnectionClaims, *RejectError) {
	m, err := strictObject(payload)
	if err != nil {
		return ConnectionClaims{}, rejectErr(ReasonClaims, err)
	}
	cs := newClaimSet(m)
	c := ConnectionClaims{PermitClaims: readCommon(cs)}
	c.SessionID = cs.str("sid")
	c.CID = cs.str("cid")
	c.Transport = Transport(cs.str("trn"))
	cnf := cs.object("cnf")
	c.Confirmation.X5tS256 = cnf.str("x5t#S256")
	if c.Version == PermitVersionGuest {
		// Required in a guest permit; in any other, an unknown member.
		c.Grant = cs.str("grt")
	}
	if err := cs.done(); err != nil {
		return ConnectionClaims{}, rejectErr(ReasonClaims, err)
	}
	if err := cnf.done(); err != nil {
		return ConnectionClaims{}, rejectErr(ReasonClaims, err)
	}
	if err := c.validateClaims(); err != nil {
		return ConnectionClaims{}, err
	}
	return c, nil
}

// parseOperationClaims is parseConnectionClaims for operation permits.
func parseOperationClaims(payload []byte) (OperationClaims, *RejectError) {
	m, err := strictObject(payload)
	if err != nil {
		return OperationClaims{}, rejectErr(ReasonClaims, err)
	}
	cs := newClaimSet(m)
	c := OperationClaims{PermitClaims: readCommon(cs)}
	c.OpKey = cs.str("opk")
	c.RequestHash = cs.str("rqh")
	if err := cs.done(); err != nil {
		return OperationClaims{}, rejectErr(ReasonClaims, err)
	}
	if err := c.validateClaims(); err != nil {
		return OperationClaims{}, err
	}
	return c, nil
}
