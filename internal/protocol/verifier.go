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

// PolicyState is the engine's persisted ADR-0004 §6.2 state, read live.
// The engine persists policy.revoke and hello_ack epochs first and then
// calls PermitVerifier.PolicyChanged.
//
// Its methods are called with a lease's lock held, so they must not call
// back into the verifier, and the engine must not hold a lock they take
// while it calls PolicyChanged.
type PolicyState interface {
	PolicyEpochMax() uint64
	Revoked(permitID string) bool
}

// ResourceExists reports whether ref names an existing, active resource of
// that kind on this machine (§8.3 item 8). It must not call back into the
// verifier.
type ResourceExists func(ref Ref) bool

// OperationReplay reports whether an operation permit is an exact replay
// of an operation the engine has already finished: the same principal, the
// same operation key, the same RequestHash and the same target (ADR-0004
// §3.4: a resend returns the existing operation). It is consulted only for
// an operation permit whose resource ResourceExists denies, such as the
// resend of a terminal.stop or app.delete that already succeeded, so for
// anything other than such a replay the item-8 refusal is unchanged. It
// must not call back into the verifier.
type OperationReplay func(p Principal, opKey string, reqHash [32]byte, res Ref) bool

// VerifierConfig is what enrollment pinned plus the engine's live state.
type VerifierConfig struct {
	CPOrigin   string    // enrollment.json cp_origin
	MachineID  string    // enrollment.json machine_id
	KeyVersion uint32    // enrollment.json key_version
	Owner      Principal // {cp_origin, user_id, tenant_id}, pinned at enrollment
	Policy     PolicyState
	Resources  ResourceExists
	// Named is item 8 for the two rename actions: ref names a resource of
	// that kind on this machine in any state, one that holds a name (a
	// stopped terminal can be renamed, though it can no longer be
	// attached or stopped). Optional: nil means Resources, so a rename
	// then needs an active resource. It must not call back into the
	// verifier.
	Named  ResourceExists
	Replay OperationReplay // optional; nil means no replay is recognised
	// Shares is the engine's share list (ADR-0010 §6.1): a connection
	// permit for anyone but the owner is admitted only through a share
	// found here (§6.3 item 9). Optional: nil admits the owner alone, as
	// before sharing.
	Shares ShareStore
	Clock  Clock
}

// Session is what the current control session provides: the permit anchors
// from auth.ok and CP time anchored at hello_ack.
type Session struct {
	Anchors *AnchorSet
	CPTime  CPTime
	// Sharing is whether the session negotiated sharing's control version
	// (ADR-0010 §6.2). Without it the engine admits no guest permit (grt),
	// no share.grant and no lease under a share: sharing stays dark on
	// the engine too, whatever a permit says.
	Sharing bool
	// Discovery is whether the session negotiated app discovery's control
	// version (ADR-0004 §4.4): without it app.discover is refused, since
	// operation.result could not carry its sealed answer.
	Discovery bool
	// AppSharing is whether the session negotiated sharing apps' control
	// version, 4 (ADR-0013 §10.1). Without it the engine admits no
	// share.grant on an app and no guest permit for an app, and the app
	// guest leases end: an engine at 2 or 3 would share an app without the
	// controls version 4 brings (§3 F1), so neither end does it below 4.
	AppSharing bool
}

// PermitVerifier verifies permits on the host (§8.3) and holds the
// in-memory state that goes with it: the current session, the used-permit
// cache and the live connection leases. It implements Verifier.
type PermitVerifier struct {
	cfg VerifierConfig

	mu        sync.Mutex
	session   *Session
	used      map[string]usedEntry        // "jti:"/"cid:" key
	leases    map[string]*ConnectionLease // by cid
	pruneMark time.Time                   // the largest exp + 30 s of any pruned entry
}

// usedEntry is a replay-cache entry, kept until its monotonic deadline:
// the moment exp + 30 s (§8.3.7) fell in CP time as estimated at insertion.
//
// That estimate can be wrong, and CP time re-anchors in either direction
// (§7.3), so an entry may be pruned while its permit is still acceptable
// under a later session's CP time. Pruning therefore raises pruneMark to
// the entry's horizon, and a permit whose exp + 30 s is at or below
// pruneMark is refused as a replay. pruneMark comes from the claims, not
// from a clock, so no clock reading can lower it: a used permit is refused
// whether its entry is still cached or was pruned.
type usedEntry struct {
	monoAt  time.Duration // monotonic reading at which exp + 30 s was estimated to fall
	horizon time.Time     // exp + 30 s, from the claims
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
// every session, forwards or backwards (§7.3); replay protection does not
// depend on it (see usedEntry).
//
// A backward re-anchor by more than ClockTolerance is a CP clock regression
// (the CP's clock was ahead, or it went back). The prune watermark may then
// sit in the corrected future and refuse every fresh permit as a replay, so
// it is lowered to the new CP time; not-yet-pruned cache entries are kept.
// SetSession returns the regression, or 0; the engine logs it and reports it
// to the CP (wire engine.notice, code cp_clock_regression). What this trades
// is stated in ADR-0002 §7.3: a permit used and pruned before the
// regression can be accepted again until its exp + 30 s in corrected time,
// which needs it delivered again over the control channel.
func (v *PermitVerifier) SetSession(s Session) (regression time.Duration) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.session != nil {
		mono := v.cfg.Clock.Now()
		prev, next := v.session.CPTime.Now(mono), s.CPTime.Now(mono)
		if d := prev.Sub(next); d > ClockTolerance {
			regression = d
			// Order matters: pruning is otherwise lazy, and an entry due now
			// would raise the mark again at the next check. So prune first,
			// then lower the mark, then project every kept entry's horizon
			// onto the corrected clock, so that pruning it later raises the
			// mark no further than corrected time (wire review 2).
			v.usedLocked(mono, time.Time{}, nil)
			if v.pruneMark.After(next) {
				v.pruneMark = next
			}
			for k, e := range v.used {
				if h := next.Add(e.monoAt - mono); h.Before(e.horizon) {
					e.horizon = h
					v.used[k] = e
				}
			}
		}
	}
	v.session = &s
	return regression
}

// Sharing reports whether the current control session negotiated
// sharing's version (Session.Sharing); false before the first session. A
// session that did not ends every guest lease (shareLive) at the next
// re-check, PolicyChanged.
func (v *PermitVerifier) Sharing() bool {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.session != nil && v.session.Sharing
}

// AppSharing reports whether the current control session negotiated
// sharing apps' version (Session.AppSharing); false before the first
// session.
func (v *PermitVerifier) AppSharing() bool {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.session != nil && v.session.AppSharing
}

// Owner returns the principal pinned at enrollment.
func (v *PermitVerifier) Owner() Principal { return v.cfg.Owner }

// CPNow returns current CP time, or false before the first session. The
// engine prunes its persisted revoked list on this clock (§7.3).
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
// until the engine has completed the handshake through VerifyConnection's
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
	horizon := time.Unix(c.Expires, 0).Add(ClockTolerance)
	if v.isUsed(mono, horizon, keys) {
		return nil, reject(ReasonReplay, "jti or cid already used")
	}
	scope, rerr := c.scope(TypConnection) // 8
	if rerr != nil {
		return nil, rerr
	}
	if !v.cfg.Resources(scope.Resource) {
		return nil, reject(ReasonResource, "no such resource")
	}
	if rerr := v.checkConnPrincipal(c, scope, now, sess); rerr != nil { // 9, as ADR-0010 §6.3 and ADR-0013 §10.1 amend it
		return nil, rerr
	}
	cnf, _ := decodeBase64URLN(c.Confirmation.X5tS256, 32)

	transport := c.Transport
	if b.Transport == TransportRelay {
		transport = TransportRelay // the stricter of the two always wins
	}
	g := grantFrom(c.PermitClaims, scope)
	g.Via = c.Grant
	l := &ConnectionLease{
		v:          v,
		grant:      g,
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
	if v.usedLocked(mono, horizon, keys) { // a concurrent verification won the race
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
	// that the lease is registered closes that window. The same holds for
	// a share revoked or expired after step 9.
	if rerr := v.checkPolicy(c.PermitID, c.PolicyEpoch); rerr != nil {
		l.Close()
		return nil, rerr
	}
	if g.Via != "" && !v.shareLive(g) {
		l.Close()
		return nil, reject(ReasonPrincipal, "share ended during verification")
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

// OperationRequest is the operation request document (ADR-0004 §9):
// exactly the members key, kind, target and args. Args is left undecoded
// for the kind's own strict decoder (internal/protocol/wire), and is always
// a JSON object.
type OperationRequest struct {
	Key    string
	Kind   Action
	Target Ref
	Args   json.RawMessage
}

// ForOperationRequest is the operation path ADR-0004 §9 describes, and the
// one the engine should use: request is the operation request document
// exactly as received. It is hashed with RequestHash, the permit is
// verified against that hash, and only then is the document parsed:
// strictly (one JSON object, no member duplicated even under ASCII case
// folding, at most MaxOperationRequestBytes), with exactly the members key,
// kind, target and args. The document must agree with the permit: key ==
// opk, kind == act, and target == res, which is {machine, this machine}
// for the two *.create kinds. The engine must act only on the returned
// value, never on its own decoding of the bytes.
func (v *PermitVerifier) ForOperationRequest(evidence, request []byte) (Grant, OperationRequest, error) {
	if len(request) == 0 || len(request) > MaxOperationRequestBytes {
		return Grant{}, OperationRequest{}, reject(ReasonSize, "operation request length out of range")
	}
	g, opk, rerr := v.forOperation(evidence, RequestHash(request))
	if rerr != nil {
		return Grant{}, OperationRequest{}, rerr
	}
	doc, rerr := parseOperationRequest(request)
	if rerr != nil {
		return Grant{}, OperationRequest{}, rerr
	}
	s := g.Scopes[0]
	switch {
	case doc.Key != opk:
		return Grant{}, OperationRequest{}, reject(ReasonOperation, "request key is not the permit's opk")
	case len(s.Actions) != 1 || doc.Kind != s.Actions[0]:
		return Grant{}, OperationRequest{}, reject(ReasonOperation, "request kind is not the permit's act")
	case doc.Target != s.Resource:
		return Grant{}, OperationRequest{}, reject(ReasonOperation, "request target is not the permit's res")
	}
	return g, doc, nil
}

// VerifiedOperation is an operation request that passed
// ForOperationRequest: the grant, the exact request bytes and the parsed
// document, bound together. Its fields are unexported, so only the
// verifier can make one, and a consumer (the engine's resource manager)
// can require one instead of trusting a Grant built by its caller. The
// zero value is not valid.
type VerifiedOperation struct {
	grant   Grant
	request []byte
	doc     OperationRequest
}

// Valid reports whether o came from VerifyOperationRequest.
func (o VerifiedOperation) Valid() bool { return o.request != nil }

// Grant is the operation's grant.
func (o VerifiedOperation) Grant() Grant {
	g := o.grant
	g.Scopes = make([]Scope, len(o.grant.Scopes))
	for i, s := range o.grant.Scopes {
		g.Scopes[i] = Scope{Resource: s.Resource, Actions: append([]Action(nil), s.Actions...)}
	}
	return g
}

// Request is a copy of the exact request bytes the permit was verified for.
func (o VerifiedOperation) Request() []byte { return append([]byte(nil), o.request...) }

// Document is the request document as ForOperationRequest parsed it.
func (o VerifiedOperation) Document() OperationRequest {
	d := o.doc
	d.Args = append([]byte(nil), o.doc.Args...)
	return d
}

// VerifyOperationRequest is ForOperationRequest returning the sealed
// VerifiedOperation.
func (v *PermitVerifier) VerifyOperationRequest(evidence, request []byte) (VerifiedOperation, error) {
	g, d, err := v.ForOperationRequest(evidence, request)
	if err != nil {
		return VerifiedOperation{}, err
	}
	return VerifiedOperation{grant: g, request: append([]byte{}, request...), doc: d}, nil
}

// parseOperationRequest reads the document's members by exact name; any
// other member, or a target other than exactly {kind, id}, rejects.
func parseOperationRequest(request []byte) (OperationRequest, *RejectError) {
	m, err := strictObject(request)
	if err != nil {
		return OperationRequest{}, rejectErr(ReasonOperation, err)
	}
	cs := newClaimSet(m)
	doc := OperationRequest{Key: cs.str("key"), Kind: Action(cs.str("kind"))}
	target := cs.object("target")
	doc.Target = Ref{Kind: Kind(target.str("kind")), ID: target.str("id")}
	args, ok := cs.raw("args")
	if ok && (len(args) == 0 || args[0] != '{') {
		cs.fail("args", "not an object")
	}
	doc.Args = args
	if err := cs.done(); err != nil {
		return OperationRequest{}, rejectErr(ReasonOperation, err)
	}
	if err := target.done(); err != nil {
		return OperationRequest{}, rejectErr(ReasonOperation, err)
	}
	return doc, nil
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
	horizon := time.Unix(c.Expires, 0).Add(ClockTolerance)
	if v.isUsed(mono, horizon, keys) {
		return Grant{}, "", reject(ReasonReplay, "jti already used")
	}
	scope, rerr := c.scope(TypOperation)
	if rerr != nil {
		return Grant{}, "", rerr
	}
	if c.Action == ActShareGrant && !sess.Sharing {
		return Grant{}, "", reject(ReasonScope, "share.grant on a session that did not negotiate sharing")
	}
	if c.Action == ActShareGrant && scope.Resource.Kind == KindApp && !sess.AppSharing {
		return Grant{}, "", reject(ReasonScope, "share.grant on an app on a session that did not negotiate sharing apps")
	}
	if c.Action == ActAppDiscover && !sess.Discovery {
		return Grant{}, "", reject(ReasonScope, "app.discover on a session that did not negotiate discovery")
	}
	exists := v.cfg.Resources
	if v.cfg.Named != nil && (c.Action == ActTerminalRename || c.Action == ActAppRename) {
		exists = v.cfg.Named
	}
	if scope.Resource.Kind != KindMachine && !exists(scope.Resource) &&
		(v.cfg.Replay == nil || !v.cfg.Replay(Principal{c.Issuer, c.Subject, c.Tenant}, c.OpKey, reqHash, scope.Resource)) {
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
	if v.usedLocked(mono, horizon, keys) {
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

// PolicyChanged re-checks every lease against the persisted epoch, revoked
// list and share list, and closes those they now refuse, pending
// handshakes included (§10); a lease that stays live is re-armed, so that
// a share's new not_after takes effect. Call it after persisting
// policy.revoke, a raised hello_ack epoch, or a change to the shares.
func (v *PermitVerifier) PolicyChanged() {
	v.mu.Lock()
	ls := make([]*ConnectionLease, 0, len(v.leases))
	for _, l := range v.leases {
		ls = append(ls, l)
	}
	v.mu.Unlock()
	for _, l := range ls {
		l.mu.Lock()
		if l.liveLocked() {
			l.armLocked()
		}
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

// checkPrincipal is §8.3 item 9 for an operation permit: owner-only
// admission. Every operation stays the owner's (ADR-0010 §6.3), share.grant
// included.
func (v *PermitVerifier) checkPrincipal(c PermitClaims) *RejectError {
	if (Principal{Issuer: c.Issuer, Subject: c.Subject, Tenant: c.Tenant}) != v.cfg.Owner {
		return reject(ReasonPrincipal, "principal is not the owner")
	}
	return nil
}

// checkConnPrincipal is §8.3 item 9 for a connection permit, as ADR-0010
// §6.3 amends it. The owner's permit carries no grt and keeps pv 1.
// Anyone else's must be pv 2 and name, in grt, a share in the engine's own
// list (a revoked share is gone from it) whose grantee is the permit's
// sub, whose resource is res, whose role includes act, and whose
// not_after is after now in CP time. iss and ten were checked in item 5:
// a guest's permit carries the owner's tenant and its own sub (ADR-0010
// §5.4). A guest's permit for an app also needs a session at version 4
// (ADR-0013 §10.1).
func (v *PermitVerifier) checkConnPrincipal(c ConnectionClaims, scope Scope, now time.Time, sess *Session) *RejectError {
	owner := Principal{Issuer: c.Issuer, Subject: c.Subject, Tenant: c.Tenant} == v.cfg.Owner
	switch {
	case owner && (c.Grant != "" || c.Version != PermitVersion):
		return reject(ReasonPrincipal, "grt or pv 2 on the owner's permit")
	case owner:
		return nil
	case c.Grant == "" || c.Version != PermitVersionGuest:
		return reject(ReasonPrincipal, "principal is not the owner and the permit names no share")
	case !sess.Sharing:
		return reject(ReasonPrincipal, "a guest permit on a session that did not negotiate sharing")
	case scope.Resource.Kind == KindApp && !sess.AppSharing:
		return reject(ReasonPrincipal, "a guest permit for an app on a session that did not negotiate sharing apps")
	case v.cfg.Shares == nil:
		return reject(ReasonPrincipal, "this engine holds no shares")
	}
	sh, ok := v.cfg.Shares.Share(c.Grant)
	if !ok || sh.ID != c.Grant {
		return reject(ReasonPrincipal, "no such share")
	}
	if len(scope.Actions) != 1 || !sh.Admits(c.Subject, scope.Resource, scope.Actions[0], now) {
		return reject(ReasonPrincipal, "the share does not admit this permit")
	}
	return nil
}

// shareLive reports whether a guest lease's share still admits it: it is
// in the engine's list and admits the lease's subject, resource and action
// at the current CP time (ADR-0010 §6.3: the engine ends a guest's
// connection at not_after, and at a revocation, with no word from the CP).
// An app guest's lease also needs the session at version 4 (ADR-0013
// §10.1).
func (v *PermitVerifier) shareLive(g Grant) bool {
	if g.Via == "" || v.cfg.Shares == nil || len(g.Scopes) != 1 || len(g.Scopes[0].Actions) != 1 || !v.Sharing() {
		return false
	}
	if g.Scopes[0].Resource.Kind == KindApp && !v.AppSharing() {
		return false
	}
	sh, ok := v.cfg.Shares.Share(g.Via)
	now, nowOK := v.CPNow()
	return ok && nowOK && sh.ID == g.Via &&
		sh.Admits(g.Principal.Subject, g.Scopes[0].Resource, g.Scopes[0].Actions[0], now)
}

// shareEnd is the monotonic reading at which a guest lease's share reaches
// its not_after by the current CP-time estimate; false if that cannot be
// told (no share, no CP time), and the lease is then re-checked at once.
func (v *PermitVerifier) shareEnd(g Grant, mono time.Duration) (time.Duration, bool) {
	if v.cfg.Shares == nil {
		return 0, false
	}
	sh, ok := v.cfg.Shares.Share(g.Via)
	now, nowOK := v.CPNow()
	if !ok || !nowOK {
		return 0, false
	}
	return mono + sh.NotAfter.Sub(now), true
}

func (v *PermitVerifier) isUsed(mono time.Duration, horizon time.Time, keys []string) bool {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.usedLocked(mono, horizon, keys)
}

// newUsedEntry records a used permit's horizon, exp + 30 s, and the
// monotonic reading at which it falls by the current CP-time estimate.
func newUsedEntry(mono time.Duration, now time.Time, exp int64) usedEntry {
	horizon := time.Unix(exp, 0).Add(ClockTolerance)
	return usedEntry{monoAt: mono + horizon.Sub(now), horizon: horizon}
}

// usedLocked prunes entries past their monotonic deadline, raising
// pruneMark, and reports whether a permit with this horizon must be
// refused as a replay: one of its keys is cached, or its horizon is at or
// below pruneMark. The cache keys both jti and cid (Appendix B).
func (v *PermitVerifier) usedLocked(mono time.Duration, horizon time.Time, keys []string) bool {
	for k, e := range v.used {
		if mono >= e.monoAt {
			if e.horizon.After(v.pruneMark) {
				v.pruneMark = e.horizon
			}
			delete(v.used, k)
		}
	}
	if !horizon.After(v.pruneMark) {
		return true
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
	restarting  bool // a restart round awaits its answer (BeginRestart)
	closed      bool
	done        chan struct{}
	stop        func() bool
}

var _ Lease = (*ConnectionLease)(nil)

// Grant returns the grant and whether the lease grants anything now:
// established (the post-DTLS certificate check passed), not closed, not
// past its end, pev not below policy_epoch_max and jti not revoked. A
// lease found dead here is closed. A ConnectionLease the verifier did not
// make (nil, or a zero value) grants nothing, so a consumer that takes a
// *ConnectionLease accepts only the verifier's leases.
func (l *ConnectionLease) Grant() (Grant, bool) {
	if l == nil || l.v == nil {
		return Grant{}, false
	}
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

// Done is closed when the lease ends for any reason. For a lease the
// verifier did not make it is already closed.
func (l *ConnectionLease) Done() <-chan struct{} {
	if l == nil || l.done == nil {
		return closedChan
	}
	return l.done
}

var closedChan = func() chan struct{} { c := make(chan struct{}); close(c); return c }()

// Transport is the effective transport: relay when the permit's trn or the
// request says relay (§8.1: the host then gathers only relay candidates).
func (l *ConnectionLease) Transport() Transport { return l.transport }

// HostProof returns the M_host fields for this connection, built only from
// verified values. The engine signs HostProof().Encode() with its device key.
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

// BeginRestart starts an ICE restart round (ADR-0017 §4, R6): only a
// lease that grants now (established, live, not revoked, its epoch and
// share current) restarts, and it extends nothing. A round already
// begun and not answered is replaced: the caller bounds how often.
func (l *ConnectionLease) BeginRestart() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.liveLocked() || !l.established {
		return reject(ReasonLease, "lease does not grant: no restart")
	}
	l.restarting = true
	return nil
}

// AcceptRestartAnswer is AcceptAnswer for a restart round (ADR-0017 §4,
// R3): one answer per round, the lease still live and established, and
// the answer's fp_B by the strict grammar equal to cnf, the identity the
// DTLS association was made with. Anything else closes the lease, which
// ends the connection.
func (l *ConnectionLease) AcceptRestartAnswer(answerSDP string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.liveLocked() || !l.established {
		return reject(ReasonLease, "lease is not live and established")
	}
	if !l.restarting {
		l.closeLocked()
		return reject(ReasonLease, "no restart awaits an answer")
	}
	fp, err := ParseSDPFingerprint(answerSDP)
	if err != nil || !fp.Equal(l.cnf) {
		l.closeLocked()
		return reject(ReasonLease, "restart answer fingerprint is not the permit's cnf")
	}
	l.restarting = false
	return nil
}

// CheckRestartCertificate is CheckPeerCertificate after a restart (R3):
// the certificate the peer presents now still hashes to cnf. A restart
// never renegotiates DTLS, so it is the one checked at establishment; this
// holds that independently of the DTLS stack. A mismatch closes the lease.
func (l *ConnectionLease) CheckRestartCertificate(der []byte) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.liveLocked() || !l.established {
		return reject(ReasonLease, "lease is not live and established")
	}
	if !CertificateFingerprint(der).Equal(l.cnf) {
		l.closeLocked()
		return reject(ReasonLease, "peer certificate is not the permit's cnf")
	}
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
		l.v.cfg.Policy.Revoked(l.grant.PermitID),
		l.grant.Via != "" && !l.v.shareLive(l.grant):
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
	now := l.v.cfg.Clock.Now()
	next := l.until
	if !l.established && l.deadline < next {
		next = l.deadline
	}
	if l.grant.Via != "" {
		// A guest's connection ends at its share's not_after (ADR-0010
		// §6.3, §6.5).
		if end, ok := l.v.shareEnd(l.grant, now); !ok {
			next = now
		} else if end < next {
			next = end
		}
	}
	l.stop = l.v.cfg.Clock.AfterFunc(max(next-now, 0), l.onTimer)
}

func (l *ConnectionLease) onTimer() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.liveLocked() {
		l.armLocked()
	}
}
