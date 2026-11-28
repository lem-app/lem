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

import (
	"crypto/subtle"
	"encoding/json"
	"sync"
	"time"
)

// PolicyState is the agent's persisted ADR-0004 §6.2 state, read live.
// The agent persists policy.revoke and hello_ack epochs first and then
// calls PermitVerifier.PolicyChanged.
//
// Its methods are called with a lease's lock held, so they must not call
// back into the verifier, and the agent must not hold a lock they take
// while it calls PolicyChanged.
type PolicyState interface {
	PolicyEpochMax() uint64
	Revoked(permitID string) bool
}

// ResourceExists reports whether ref names an existing, active resource of
// that kind on this machine (§8.3 item 8). It must not call back into the
// verifier.
type ResourceExists func(ref Ref) bool

// VerifierConfig is what enrollment pinned plus the agent's live state.
type VerifierConfig struct {
	CPOrigin   string    // enrollment.json cp_origin
	MachineID  string    // enrollment.json machine_id
	KeyVersion uint32    // enrollment.json key_version
	Owner      Principal // {cp_origin, user_id, tenant_id}, pinned at enrollment
	Policy     PolicyState
	Resources  ResourceExists
	Clock      Clock
}

// Session is what the current control session provides: the permit anchors
// from auth.ok and CP time anchored at hello_ack.
type Session struct {
	Anchors *AnchorSet
	CPTime  CPTime
}

// PermitVerifier verifies permits on the host (§8.3) and holds the
// in-memory state that goes with it: the current session, the used-permit
// cache and the live connection leases. It implements Verifier.
type PermitVerifier struct {
	cfg VerifierConfig

	mu      sync.Mutex
	session *Session
	used    map[string]usedEntry        // "jti:"/"cid:" key
	leases  map[string]*ConnectionLease // by cid
}

// usedEntry is a replay-cache entry. It is dropped only when both clocks
// agree the permit can no longer be accepted (§8.3.7: exp + 30 s): the
// monotonic deadline taken at insertion, and CP time as it now stands.
// Either alone would do while CP time is right; together, re-anchoring CP
// time in either direction (§7.3) never reopens a used permit's window.
type usedEntry struct {
	monoAt time.Duration // monotonic reading at which exp + 30 s falls
	cpAt   time.Time     // exp + 30 s
}

var _ Verifier = (*PermitVerifier)(nil)

// NewPermitVerifier checks the configuration. Until SetSession is called
// every permit is rejected.
func NewPermitVerifier(cfg VerifierConfig) (*PermitVerifier, error) {
	switch {
	case ValidateOrigin(cfg.CPOrigin) != nil:
		return nil, fieldErr("cp_origin", "not a serialized https origin")
	case !validStr16(cfg.MachineID) || !validStr16(AudiencePrefix+cfg.MachineID):
		return nil, fieldErr("machine_id", "not 1-255 printable ASCII")
	case cfg.KeyVersion == 0:
		return nil, fieldErr("key_version", "must be at least 1")
	case cfg.Owner.Issuer != cfg.CPOrigin || !validStr16(cfg.Owner.Subject) || !validStr16(cfg.Owner.Tenant):
		return nil, fieldErr("owner", "must be {cp_origin, user_id, tenant_id}")
	case cfg.Policy == nil || cfg.Resources == nil || cfg.Clock == nil:
		return nil, fieldErr("config", "Policy, Resources and Clock are required")
	}
	return &PermitVerifier{
		cfg:    cfg,
		used:   map[string]usedEntry{},
		leases: map[string]*ConnectionLease{},
	}, nil
}

// SetSession installs a new control session's anchors and CP time. Only
// kids from the latest session are accepted (§11). CP time re-anchors on
// every session, forwards or backwards (§7.3); the replay cache does not
// depend on it alone (see usedEntry).
func (v *PermitVerifier) SetSession(s Session) {
	v.mu.Lock()
	defer v.mu.Unlock()
	v.session = &s
}

// Owner returns the principal pinned at enrollment.
func (v *PermitVerifier) Owner() Principal { return v.cfg.Owner }

// CPNow returns current CP time, or false before the first session. The
// agent prunes its persisted revoked list on this clock (§7.3).
func (v *PermitVerifier) CPNow() (time.Time, bool) {
	v.mu.Lock()
	s := v.session
	v.mu.Unlock()
	if s == nil {
		return time.Time{}, false
	}
	return s.CPTime.Now(v.cfg.Clock.Now()), true
}

// ForConnection implements Verifier. The returned Lease grants nothing
// until the agent has completed the handshake through VerifyConnection's
// *ConnectionLease (AcceptAnswer, then CheckPeerCertificate), so a router
// that sees only the Lease cannot skip either step.
func (v *PermitVerifier) ForConnection(evidence []byte, b ConnBinding) (Lease, error) {
	l, err := v.VerifyConnection(evidence, b)
	if err != nil {
		return nil, err
	}
	return l, nil
}

// VerifyConnection runs every §8.3 check on a connection permit when the
// connection.request arrives, before any PeerConnection exists, and on
// success returns a pending lease. Errors are *RejectError.
func (v *PermitVerifier) VerifyConnection(evidence []byte, b ConnBinding) (*ConnectionLease, error) {
	l, rerr := v.verifyConnection(evidence, b)
	if rerr != nil {
		return nil, rerr
	}
	return l, nil
}

func (v *PermitVerifier) verifyConnection(evidence []byte, b ConnBinding) (*ConnectionLease, *RejectError) {
	sess, rerr := v.currentSession()
	if rerr != nil {
		return nil, rerr
	}
	jws, rerr := verifyJWS(evidence, TypConnection, sess.Anchors) // 1-3
	if rerr != nil {
		return nil, rerr
	}
	c, rerr := parseConnectionClaims(jws.payload) // 4
	if rerr != nil {
		return nil, rerr
	}
	if rerr := v.checkBindings(c.PermitClaims); rerr != nil { // 5
		return nil, rerr
	}
	if c.CID != b.CID {
		return nil, reject(ReasonBinding, "cid differs from the message's")
	}
	if b.Transport != "" && b.Transport != TransportAuto && b.Transport != TransportRelay {
		return nil, reject(ReasonBinding, "request names an unknown transport")
	}
	mono := v.cfg.Clock.Now()
	now := sess.CPTime.Now(mono)
	if rerr := checkTime(c.PermitClaims, MaxConnPermitLifetime, now); rerr != nil { // 6
		return nil, rerr
	}
	if rerr := v.checkPolicy(c.PermitID, c.PolicyEpoch); rerr != nil { // 7
		return nil, rerr
	}
	keys := []string{"jti:" + c.PermitID, "cid:" + c.CID}
	if v.isUsed(mono, now, keys) {
		return nil, reject(ReasonReplay, "jti or cid already used")
	}
	scope, rerr := c.scope(TypConnection) // 8
	if rerr != nil {
		return nil, rerr
	}
	if !v.cfg.Resources(scope.Resource) {
		return nil, reject(ReasonResource, "no such resource")
	}
	if rerr := v.checkPrincipal(c.PermitClaims); rerr != nil { // 9
		return nil, rerr
	}
	cnf, _ := decodeBase64URLN(c.Confirmation.X5tS256, 32)

	transport := c.Transport
	if b.Transport == TransportRelay {
		transport = TransportRelay // the stricter of the two always wins
	}
	l := &ConnectionLease{
		v:          v,
		grant:      grantFrom(c.PermitClaims, scope),
		cid:        c.CID,
		permitHash: jws.hash,
		localFP:    b.LocalFP,
		transport:  transport,
		until:      mono + LeaseDuration,
		deadline:   mono + HandshakeDeadline,
		done:       make(chan struct{}),
	}
	copy(l.cnf[:], cnf)

	v.mu.Lock()
	if v.session != sess { // anchors replaced mid-verification (§11)
		v.mu.Unlock()
		return nil, reject(ReasonHeader, "control session changed during verification")
	}
	if v.usedLocked(mono, now, keys) { // a concurrent verification won the race
		v.mu.Unlock()
		return nil, reject(ReasonReplay, "jti or cid already used")
	}
	e := newUsedEntry(mono, now, c.Expires)
	for _, k := range keys {
		v.used[k] = e
	}
	v.leases[c.CID] = l
	v.mu.Unlock()

	// A policy.revoke persisted after step 7 above but before the lease was
	// registered is missed by PolicyChanged's snapshot; checking again now
	// that the lease is registered closes that window.
	if rerr := v.checkPolicy(c.PermitID, c.PolicyEpoch); rerr != nil {
		l.Close()
		return nil, rerr
	}
	l.mu.Lock()
	l.armLocked()
	l.mu.Unlock()
	return l, nil
}

// ForOperation implements Verifier: §8.3 for an operation permit, then the
// §8.2 binding to exactly this operation key and RequestHash (ADR-0004
// T25). Errors are *RejectError.
//
// It does not re-read the revoked list after committing the jti, unlike
// VerifyConnection: ADR-0004 AdmitOp step 1 re-reads PolicyState anyway,
// immediately before the operation runs.
func (v *PermitVerifier) ForOperation(evidence []byte, opKey string, reqHash [32]byte) (Grant, error) {
	g, opk, rerr := v.forOperation(evidence, reqHash)
	if rerr != nil {
		return Grant{}, rerr
	}
	if opk != opKey {
		return Grant{}, reject(ReasonOperation, "permit binds another operation key")
	}
	return g, nil
}

// ForOperationRequest is the operation path ADR-0004 §9 describes: request
// is the operation request document exactly as received. It is hashed with
// RequestHash, the permit is verified against that hash, and only then is
// the document parsed (strictly: one JSON object, no duplicate members, at
// most MaxOperationRequestBytes). Its "key" member must be the permit's opk.
// The agent decodes the remaining members itself.
func (v *PermitVerifier) ForOperationRequest(evidence, request []byte) (Grant, map[string]json.RawMessage, error) {
	if len(request) == 0 || len(request) > MaxOperationRequestBytes {
		return Grant{}, nil, reject(ReasonSize, "operation request length out of range")
	}
	g, opk, rerr := v.forOperation(evidence, RequestHash(request))
	if rerr != nil {
		return Grant{}, nil, rerr
	}
	doc, err := strictObject(request)
	if err != nil {
		return Grant{}, nil, rejectErr(ReasonOperation, err)
	}
	var key string
	if raw, ok := doc["key"]; !ok || len(raw) == 0 || raw[0] != '"' || json.Unmarshal(raw, &key) != nil || key != opk {
		return Grant{}, nil, reject(ReasonOperation, "request key is not the permit's opk")
	}
	return g, doc, nil
}

// forOperation verifies an operation permit bound to reqHash and returns
// the grant and the permit's opk for the caller to compare.
func (v *PermitVerifier) forOperation(evidence []byte, reqHash [32]byte) (Grant, string, *RejectError) {
	sess, rerr := v.currentSession()
	if rerr != nil {
		return Grant{}, "", rerr
	}
	jws, rerr := verifyJWS(evidence, TypOperation, sess.Anchors)
	if rerr != nil {
		return Grant{}, "", rerr
	}
	c, rerr := parseOperationClaims(jws.payload)
	if rerr != nil {
		return Grant{}, "", rerr
	}
	if rerr := v.checkBindings(c.PermitClaims); rerr != nil {
		return Grant{}, "", rerr
	}
	mono := v.cfg.Clock.Now()
	now := sess.CPTime.Now(mono)
	if rerr := checkTime(c.PermitClaims, MaxOpPermitLifetime, now); rerr != nil {
		return Grant{}, "", rerr
	}
	if rerr := v.checkPolicy(c.PermitID, c.PolicyEpoch); rerr != nil {
		return Grant{}, "", rerr
	}
	keys := []string{"jti:" + c.PermitID}
	if v.isUsed(mono, now, keys) {
		return Grant{}, "", reject(ReasonReplay, "jti already used")
	}
	scope, rerr := c.scope(TypOperation)
	if rerr != nil {
		return Grant{}, "", rerr
	}
	if scope.Resource.Kind != KindMachine && !v.cfg.Resources(scope.Resource) {
		return Grant{}, "", reject(ReasonResource, "no such resource")
	}
	if rerr := v.checkPrincipal(c.PermitClaims); rerr != nil {
		return Grant{}, "", rerr
	}
	rqh, _ := decodeBase64URLN(c.RequestHash, 32)
	if subtle.ConstantTimeCompare(rqh, reqHash[:]) != 1 {
		return Grant{}, "", reject(ReasonOperation, "permit binds another request hash")
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.session != sess {
		return Grant{}, "", reject(ReasonHeader, "control session changed during verification")
	}
	if v.usedLocked(mono, now, keys) {
		return Grant{}, "", reject(ReasonReplay, "jti already used")
	}
	v.used[keys[0]] = newUsedEntry(mono, now, c.Expires)
	g := grantFrom(c.PermitClaims, scope)
	g.NotAfter = time.Unix(c.Expires, 0).Add(ClockTolerance)
	return g, c.OpKey, nil
}

// ExtendLease handles lease.extend{cid}: it reports whether a live lease
// was extended.
func (v *PermitVerifier) ExtendLease(cid string) bool {
	v.mu.Lock()
	l := v.leases[cid]
	v.mu.Unlock()
	return l != nil && l.Extend()
}

// PolicyChanged re-checks every lease against the persisted epoch and
// revoked list and closes those they now refuse, pending handshakes
// included (§10). Call it after persisting policy.revoke or a raised
// hello_ack epoch.
func (v *PermitVerifier) PolicyChanged() {
	v.mu.Lock()
	ls := make([]*ConnectionLease, 0, len(v.leases))
	for _, l := range v.leases {
		ls = append(ls, l)
	}
	v.mu.Unlock()
	for _, l := range ls {
		l.mu.Lock()
		l.liveLocked()
		l.mu.Unlock()
	}
}

func (v *PermitVerifier) currentSession() (*Session, *RejectError) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.session == nil || v.session.Anchors == nil {
		return nil, reject(ReasonHeader, "no control session")
	}
	return v.session, nil
}

// checkBindings is §8.3 item 5, less cid (connection permits only).
func (v *PermitVerifier) checkBindings(c PermitClaims) *RejectError {
	switch {
	case c.Issuer != v.cfg.CPOrigin:
		return reject(ReasonBinding, "iss is not cp_origin")
	case c.Audience != AudiencePrefix+v.cfg.MachineID:
		return reject(ReasonBinding, "aud names another machine")
	case c.Tenant != v.cfg.Owner.Tenant:
		return reject(ReasonBinding, "ten is not the owner's tenant")
	case c.KeyVersion != v.cfg.KeyVersion:
		return reject(ReasonBinding, "mkv is not this machine's key_version")
	}
	return nil
}

// checkTime is §8.3 item 6 in CP time: nbf - 30 <= t < exp + 30, plus the
// structural lifetime bound.
func checkTime(c PermitClaims, maxLifetime time.Duration, now time.Time) *RejectError {
	if rerr := c.validateLifetime(maxLifetime); rerr != nil {
		return rerr
	}
	if now.Before(time.Unix(c.NotBefore, 0).Add(-ClockTolerance)) {
		return reject(ReasonTime, "not yet valid")
	}
	if !now.Before(time.Unix(c.Expires, 0).Add(ClockTolerance)) {
		return reject(ReasonTime, "expired")
	}
	return nil
}

// checkPolicy is the persisted half of §8.3 item 7.
func (v *PermitVerifier) checkPolicy(jti string, pev uint64) *RejectError {
	if pev < v.cfg.Policy.PolicyEpochMax() {
		return reject(ReasonEpoch, "pev below policy_epoch_max")
	}
	if v.cfg.Policy.Revoked(jti) {
		return reject(ReasonRevoked, "jti is revoked")
	}
	return nil
}

// checkPrincipal is §8.3 item 9: owner-only admission.
func (v *PermitVerifier) checkPrincipal(c PermitClaims) *RejectError {
	if (Principal{Issuer: c.Issuer, Subject: c.Subject, Tenant: c.Tenant}) != v.cfg.Owner {
		return reject(ReasonPrincipal, "principal is not the owner")
	}
	return nil
}

func (v *PermitVerifier) isUsed(mono time.Duration, now time.Time, keys []string) bool {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.usedLocked(mono, now, keys)
}

// newUsedEntry records the §8.3.7 horizon, exp + 30 s, on both clocks.
func newUsedEntry(mono time.Duration, now time.Time, exp int64) usedEntry {
	cpAt := time.Unix(exp, 0).Add(ClockTolerance)
	return usedEntry{monoAt: mono + cpAt.Sub(now), cpAt: cpAt}
}

// usedLocked prunes entries both clocks consider expired and reports
// whether any key is in the cache. The cache keys both jti and cid
// (Appendix B).
func (v *PermitVerifier) usedLocked(mono time.Duration, now time.Time, keys []string) bool {
	for k, e := range v.used {
		if mono >= e.monoAt && !now.Before(e.cpAt) {
			delete(v.used, k)
		}
	}
	for _, k := range keys {
		if _, ok := v.used[k]; ok {
			return true
		}
	}
	return false
}

func (v *PermitVerifier) forget(cid string, l *ConnectionLease) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.leases[cid] == l {
		delete(v.leases, cid)
	}
}

func grantFrom(c PermitClaims, s Scope) Grant {
	return Grant{
		PermitID:    c.PermitID,
		Principal:   Principal{Issuer: c.Issuer, Subject: c.Subject, Tenant: c.Tenant},
		Machine:     c.MachineID(),
		Scopes:      []Scope{s},
		PolicyEpoch: c.PolicyEpoch,
	}
}

// ConnectionLease is a verified connection permit from connection.request
// until the connection ends. It implements Lease and carries the
// handshake steps of ADR-0002 §9 that need the permit.
//
// It moves pending -> answered (AcceptAnswer) -> established
// (CheckPeerCertificate), and grants nothing before established. The lease
// runs on the monotonic clock only: it ends LeaseDuration after the request
// or after the last Extend, and HandshakeDeadline after the request if it
// is not established by then.
type ConnectionLease struct {
	v          *PermitVerifier
	grant      Grant
	cid        string
	cnf        Fingerprint
	permitHash [32]byte
	localFP    Fingerprint
	transport  Transport

	mu          sync.Mutex
	until       time.Duration
	deadline    time.Duration
	answered    bool
	established bool
	closed      bool
	done        chan struct{}
	stop        func() bool
}

var _ Lease = (*ConnectionLease)(nil)

// Grant returns the grant and whether the lease grants anything now:
// established (the post-DTLS certificate check passed), not closed, not
// past its end, pev not below policy_epoch_max and jti not revoked. A
// lease found dead here is closed.
func (l *ConnectionLease) Grant() (Grant, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.liveLocked() || !l.established {
		return Grant{}, false
	}
	g := l.grant
	g.Scopes = make([]Scope, len(l.grant.Scopes))
	for i, s := range l.grant.Scopes {
		g.Scopes[i] = Scope{Resource: s.Resource, Actions: append([]Action(nil), s.Actions...)}
	}
	if now, ok := l.v.CPNow(); ok {
		g.NotAfter = now.Add(l.until - l.v.cfg.Clock.Now())
	}
	return g, true
}

// Done is closed when the lease ends for any reason.
func (l *ConnectionLease) Done() <-chan struct{} { return l.done }

// Transport is the effective transport: relay when the permit's trn or the
// request says relay (§8.1: the host then gathers only relay candidates).
func (l *ConnectionLease) Transport() Transport { return l.transport }

// HostProof returns the M_host fields for this connection, built only from
// verified values. The agent signs HostProof().Encode() with its device key.
func (l *ConnectionLease) HostProof() HostProof {
	return HostProof{
		CPOrigin:        l.v.cfg.CPOrigin,
		CID:             l.cid,
		MachineID:       l.v.cfg.MachineID,
		KeyVersion:      l.v.cfg.KeyVersion,
		PermitHash:      l.permitHash,
		HostFingerprint: l.localFP,
	}
}

// AcceptAnswer is the host's step before SetRemoteDescription (§9, "Host,
// on the answer", 1-3): within the handshake deadline, the answer's fp_B by
// the strict grammar equals cnf, and the lease is still live (closing the
// handshake-time revocation race). Any failure closes the lease.
func (l *ConnectionLease) AcceptAnswer(answerSDP string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.liveLocked() {
		return reject(ReasonLease, "lease is not live")
	}
	if l.answered {
		l.closeLocked()
		return reject(ReasonLease, "answer already accepted")
	}
	fp, err := ParseSDPFingerprint(answerSDP)
	if err != nil || !fp.Equal(l.cnf) {
		l.closeLocked()
		return reject(ReasonLease, "answer fingerprint is not the permit's cnf")
	}
	l.answered = true
	return nil
}

// CheckPeerCertificate is the mandatory post-handshake check (§9 step 5):
// the DER certificate the peer actually presented hashes to cnf. It does
// not rely on the DTLS stack's own fingerprint enforcement. Only after it
// passes does the lease grant anything; a mismatch closes the lease.
func (l *ConnectionLease) CheckPeerCertificate(der []byte) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.liveLocked() || !l.answered {
		return reject(ReasonLease, "lease is not live and answered")
	}
	if !CertificateFingerprint(der).Equal(l.cnf) {
		l.closeLocked()
		return reject(ReasonLease, "peer certificate is not the permit's cnf")
	}
	l.established = true
	l.armLocked()
	return nil
}

// Extend handles lease.extend: lease_until = mono_now + LeaseDuration.
func (l *ConnectionLease) Extend() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.liveLocked() {
		return false
	}
	l.until = l.v.cfg.Clock.Now() + LeaseDuration
	l.armLocked()
	return true
}

// Close ends the lease.
func (l *ConnectionLease) Close() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.closeLocked()
}

func (l *ConnectionLease) liveLocked() bool {
	if l.closed {
		return false
	}
	now := l.v.cfg.Clock.Now()
	switch {
	case now >= l.until,
		!l.established && now >= l.deadline,
		l.grant.PolicyEpoch < l.v.cfg.Policy.PolicyEpochMax(),
		l.v.cfg.Policy.Revoked(l.grant.PermitID):
		l.closeLocked()
		return false
	}
	return true
}

func (l *ConnectionLease) closeLocked() {
	if l.closed {
		return
	}
	l.closed = true
	if l.stop != nil {
		l.stop()
	}
	close(l.done)
	l.v.forget(l.cid, l)
}

// armLocked schedules a re-check for the next moment the lease can end.
func (l *ConnectionLease) armLocked() {
	if l.closed {
		return
	}
	if l.stop != nil {
		l.stop()
	}
	next := l.until
	if !l.established && l.deadline < next {
		next = l.deadline
	}
	l.stop = l.v.cfg.Clock.AfterFunc(next-l.v.cfg.Clock.Now(), l.onTimer)
}

func (l *ConnectionLease) onTimer() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.liveLocked() {
		l.armLocked()
	}
}
