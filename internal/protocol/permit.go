// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

// Parsed here, not by a JWT library: encoding/json keeps the last of duplicate members, its
// NumericDate accepts strings and fractions, and permits are checked in CP time, not time.Now.

import (
	"bytes"
	"crypto/ed25519"
	"encoding/json"
	"strings"
	"time"
)

const (
	TypConnection  = "lem-conn+jwt"
	TypOperation   = "lem-op+jwt"
	algEdDSA       = "EdDSA"
	AudiencePrefix = "lem:machine:"
	PermitVersion  = 1
	// An engine that predates pv 2 refuses it outright, so no guest permit can be read as an owner's.
	PermitVersionGuest = 2
	// Likewise, so that no machine's permit can be read as its owner's.
	PermitVersionMachine = 3
)

const (
	MaxConnectionRequestBytes = 16 << 10
	MaxEnvelopeBytes          = 256 << 10
	MaxPermitBytes            = MaxConnectionRequestBytes
)

type Transport string

const (
	TransportAuto  Transport = "auto"
	TransportRelay Transport = "relay"
)

// The browser and the requester only ever see the uniform "rejected" / not_found.
type Reason string

const (
	ReasonSize      Reason = "size"
	ReasonMalformed Reason = "malformed"
	ReasonHeader    Reason = "header"
	ReasonSignature Reason = "signature"
	ReasonClaims    Reason = "claims"
	ReasonBinding   Reason = "binding"
	ReasonTime      Reason = "time"
	ReasonEpoch     Reason = "epoch"
	ReasonRevoked   Reason = "revoked"
	ReasonReplay    Reason = "replay"
	ReasonScope     Reason = "scope"
	ReasonResource  Reason = "resource"
	ReasonPrincipal Reason = "principal"
	ReasonOperation Reason = "operation"
	ReasonLease     Reason = "lease"
)

type RejectError struct {
	Reason Reason
	Detail string // for the local journal; never sent to the browser
	// An operation refused once what the browser sealed was opened: the browser is owed a signed
	// answer and the relay no reason.
	Opened bool
}

// The reason only, so an error forwarded as is leaks nothing more.
func (e *RejectError) Error() string { return "permit rejected: " + string(e.Reason) }

func reject(r Reason, detail string) *RejectError { return &RejectError{Reason: r, Detail: detail} }

func rejectErr(r Reason, err error) *RejectError { return &RejectError{Reason: r, Detail: err.Error()} }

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

type Confirmation struct {
	X5tS256 string `json:"x5t#S256"`
}

type ConnectionClaims struct {
	PermitClaims
	SessionID    string       `json:"sid,omitempty"`
	CID          string       `json:"cid"`
	Transport    Transport    `json:"trn"`
	Confirmation Confirmation `json:"cnf"`
	Grant        string       `json:"grt,omitempty"`
	// The machine that connects. Its permit has no sid: no sign-in stands behind a machine.
	RequesterMachine    string `json:"rqm,omitempty"`
	RequesterKeyVersion uint32 `json:"rqv,omitempty"`
}

type OperationClaims struct {
	PermitClaims
	OpKey       string `json:"opk"`
	RequestHash string `json:"rqh"`
}

func (c PermitClaims) MachineID() string {
	id, ok := strings.CutPrefix(c.Audience, AudiencePrefix)
	if !ok {
		return ""
	}
	return id
}

func (c PermitClaims) principal() Principal {
	return Principal{Issuer: c.Issuer, Subject: c.Subject, Tenant: c.Tenant}
}

func (c ConnectionClaims) principal() Principal {
	p := c.PermitClaims.principal()
	p.Machine = c.RequesterMachine
	return p
}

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
	machine := c.Version == PermitVersionMachine
	switch {
	case machine && c.SessionID != "":
		return reject(ReasonClaims, "sid: not in a pv 3 permit")
	case machine && !validStr16(c.RequesterMachine):
		return reject(ReasonClaims, "rqm: not 1-255 printable ASCII")
	case machine && c.RequesterKeyVersion == 0:
		return reject(ReasonClaims, "rqv: must be at least 1")
	case !machine && (c.RequesterMachine != "" || c.RequesterKeyVersion != 0):
		return reject(ReasonClaims, "rqm, rqv: only in a pv 3 permit")
	case !machine && !validRandomID(c.SessionID):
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
	case machine && !ValidMachineGrantID(c.Grant):
		return reject(ReasonClaims, "grt: not mgr_ and a ULID")
	case c.Version == PermitVersion && c.Action == ActTerminalView:
		return reject(ReasonScope, "act: terminal.view is a guest permit's")
	case c.Version == PermitVersionGuest && c.Action == ActSessionsList:
		return reject(ReasonScope, "act: sessions.list is the owner's own")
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
	case c.Version < PermitVersion || c.Version > PermitVersionMachine:
		return reject(ReasonClaims, "pv: must be 1, 2 or 3")
	}
	return nil
}

func (c PermitClaims) validateLifetime(max time.Duration) *RejectError {
	if c.IssuedAt > c.NotBefore || c.NotBefore >= c.Expires {
		return reject(ReasonTime, "need iat <= nbf < exp")
	}
	// Compare in whole seconds: exp - iat can reach 2^53, and multiplying it into a Duration
	// would overflow int64 and wrap negative.
	if c.Expires-c.IssuedAt > int64(max/time.Second) {
		return reject(ReasonTime, "exp - iat exceeds the permit lifetime")
	}
	return nil
}

func (c PermitClaims) scope(typ string) (Scope, *RejectError) {
	var kind Kind
	switch typ {
	case TypConnection:
		if (c.Action == ActServiceConnect) != (c.Version == PermitVersionMachine) {
			return Scope{}, reject(ReasonScope, "act: service.connect is a pv 3 permit's, and its only one")
		}
		switch c.Action {
		case ActTerminalAttach, ActTerminalView:
			kind = KindTerminal
		case ActAppOpen:
			kind = KindApp
		case ActSessionsList:
			kind = KindMachine
		case ActServiceConnect:
			kind = KindService
		default:
			return Scope{}, reject(ReasonScope, "act: not a connection action")
		}
	case TypOperation:
		switch c.Action {
		// One action for every operation a browser asks: which one is sealed, for the machine
		// alone to read.
		case ActMachineOperate, ActMachineOperateRecent:
			kind = KindMachine
		// Minted in the clear for an engine below the sealed version, so that it can be updated to
		// one that reads sealed operations. The verifier here takes none (forOperation).
		case ActMachineUpdate:
			kind = KindMachine
		// The control plane's own, in the clear: it builds the grant itself.
		case ActShareGrant:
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
			return Scope{}, reject(ReasonScope, "res: not this machine")
		}
	default:
		if !validResourceID(kind, c.Resource) {
			return Scope{}, reject(ReasonScope, "res: not an exact "+string(kind)+" ID")
		}
	}
	return Scope{Resource: Ref{Kind: kind, ID: c.Resource}, Actions: []Action{c.Action}}, nil
}

func validResourceID(kind Kind, id string) bool {
	switch kind {
	case KindTerminal:
		return validULID("trm_", id)
	case KindApp:
		return validULID("app_", id)
	case KindService:
		return validULID("svc_", id)
	}
	return false
}

func validULID(prefix, id string) bool {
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

// Exactly 16 bytes, so the last character carries no stray bits.
func validRandomID(s string) bool {
	if len(s) != 22 {
		return false
	}
	_, err := decodeBase64URLN(s, 16)
	return err == nil
}

type AnchorSet struct{ keys map[string]ed25519.PublicKey }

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

// Sets iat, nbf and exp itself, overwriting whatever c holds.
func SignConnectionPermit(c ConnectionClaims, now time.Time, kid string, key ed25519.PrivateKey) (string, error) {
	c.PermitClaims.setTimes(now, ConnPermitLifetime)
	if err := c.Validate(); err != nil {
		return "", err
	}
	return signJWS(TypConnection, kid, key, c)
}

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

type verifiedJWS struct {
	payload []byte
	hash    [32]byte
}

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

	// Exactly {alg, typ, kid}: nothing else (jku, jwk, x5u, x5c, crit, ...) and no duplicates.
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

	// The signature is over the exact received bytes of the first two segments.
	input := evidence[:len(parts[0])+1+len(parts[1])]
	if !VerifyEd25519(pub, input, sig) {
		return verifiedJWS{}, reject(ReasonSignature, "signature does not verify")
	}
	return verifiedJWS{payload: payload, hash: PermitHash(evidence)}, nil
}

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
		Version:     c.uint("pv", PermitVersion, PermitVersionMachine),
	}
}

func parseConnectionClaims(payload []byte) (ConnectionClaims, *RejectError) {
	m, err := strictObject(payload)
	if err != nil {
		return ConnectionClaims{}, rejectErr(ReasonClaims, err)
	}
	cs := newClaimSet(m)
	c := ConnectionClaims{PermitClaims: readCommon(cs)}
	c.CID = cs.str("cid")
	c.Transport = Transport(cs.str("trn"))
	cnf := cs.object("cnf")
	c.Confirmation.X5tS256 = cnf.str("x5t#S256")
	// Each is required in the versions that read it, and an unknown member in the others.
	if c.Version != PermitVersionMachine {
		c.SessionID = cs.str("sid")
	}
	if c.Version == PermitVersionGuest || c.Version == PermitVersionMachine {
		c.Grant = cs.str("grt")
	}
	if c.Version == PermitVersionMachine {
		c.RequesterMachine = cs.str("rqm")
		c.RequesterKeyVersion = uint32(cs.uint("rqv", 1, 1<<32-1))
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
