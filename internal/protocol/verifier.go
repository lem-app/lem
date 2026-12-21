// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"crypto/subtle"
	"encoding/json"
	"sync"
	"time"
)

// Called with a lease's lock held: must not call back into the verifier, and
// the engine must not hold a lock they take while it calls PolicyChanged.
type PolicyState interface {
	PolicyEpochMax() uint64
	Revoked(permitID string) bool
}

// Must not call back into the verifier.
type ResourceExists func(ref Ref) bool

// Consulted only when ResourceExists denies, so every other refusal stands.
// Must not call back into the verifier.
type OperationReplay func(p Principal, opKey string, reqHash [32]byte, res Ref) bool

type VerifierConfig struct {
	CPOrigin   string
	MachineID  string
	KeyVersion uint32
	Owner      Principal
	Policy     PolicyState
	Resources  ResourceExists
	// nil means Resources. Must not call back into the verifier.
	Named  ResourceExists
	Replay OperationReplay
	// nil admits the owner alone.
	Shares ShareStore
	// The roster this machine pinned in its own terminal. A permit admits nobody without a
	// signature from a browser on it.
	Devices DeviceRoster
	Clock   Clock
}

// Called with a lease's lock held: must not call back into the verifier.
type DeviceRoster interface {
	// false while no roster is pinned: the machine then admits nobody.
	RosterHead() (RosterHead, bool)
	// The hash of the pinned roster's entry at seq, for seq up to the head's.
	RosterHashAt(seq uint32) ([32]byte, bool)
	// Entries that follow the pinned head, already verified to: the machine keeps them, and
	// answers false when it could not, in which case nothing is admitted on them.
	AdvanceRoster(to RosterHead, entries []RosterEntry) bool
	// A member signed under a head this machine's roster does not have at that sequence: two
	// rosters exist. The machine refuses and tells the person at its terminal.
	RosterFork(seq uint32, theirs [32]byte, by DeviceID)
	// Whether the browser has been on the roster at every head from seq to the pinned one.
	MemberSince(id DeviceID, seq uint32) bool
}

type Session struct {
	Anchors *AnchorSet
	CPTime  CPTime
	// Without it the engine admits no guest permit, share.grant or lease under a
	// share, whatever a permit says.
	Sharing bool
	// Without it operation.result could not carry the sealed answer.
	Discovery bool
	// Below 4 an engine would share an app without the controls version 4 brings.
	AppSharing bool
	// Without it no machine.update is admitted: the CP sends one only to a session at 6.
	Update bool
}

type PermitVerifier struct {
	cfg VerifierConfig

	mu        sync.Mutex
	session   *Session
	used      map[string]usedEntry
	leases    map[string]*ConnectionLease
	pruneMark time.Time
}

// CP time re-anchors either way, so an entry may be pruned while its permit is
// still acceptable. pruneMark comes from the claims, not a clock, so a used
// permit is refused whether its entry is cached or pruned.
type usedEntry struct {
	monoAt  time.Duration
	horizon time.Time
}

var _ Verifier = (*PermitVerifier)(nil)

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
	case cfg.Policy == nil || cfg.Resources == nil || cfg.Clock == nil || cfg.Devices == nil:
		return nil, fieldErr("config", "Policy, Resources, Devices and Clock are required")
	}
	return &PermitVerifier{
		cfg:    cfg,
		used:   map[string]usedEntry{},
		leases: map[string]*ConnectionLease{},
	}, nil
}

// A backward re-anchor beyond ClockTolerance lowers the prune mark, which would
// otherwise refuse every fresh permit; a permit used and pruned before it may
// then be accepted again until its exp + 30 s.
func (v *PermitVerifier) SetSession(s Session) (regression time.Duration) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.session != nil {
		mono := v.cfg.Clock.Now()
		prev, next := v.session.CPTime.Now(mono), s.CPTime.Now(mono)
		if d := prev.Sub(next); d > ClockTolerance {
			regression = d
			// Order matters: prune first, then lower the mark, then project kept entries
			// onto the corrected clock, so pruning them later raises the mark no further.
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

func (v *PermitVerifier) Sharing() bool {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.session != nil && v.session.Sharing
}

func (v *PermitVerifier) AppSharing() bool {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.session != nil && v.session.AppSharing
}

func (v *PermitVerifier) Owner() Principal { return v.cfg.Owner }

func (v *PermitVerifier) CPNow() (time.Time, bool) {
	v.mu.Lock()
	s := v.session
	v.mu.Unlock()
	if s == nil {
		return time.Time{}, false
	}
	return s.CPTime.Now(v.cfg.Clock.Now()), true
}

// The Lease grants nothing until AcceptAnswer and CheckPeerCertificate pass,
// so a router that sees only the Lease cannot skip either step.
func (v *PermitVerifier) ForConnection(evidence []byte, b ConnBinding) (Lease, error) {
	l, err := v.VerifyConnection(evidence, b)
	if err != nil {
		return nil, err
	}
	return l, nil
}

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
	// Before anything of the permit is read: with no roster there is nobody a permit could be for.
	if _, ok := v.cfg.Devices.RosterHead(); !ok {
		return nil, reject(ReasonDevice, "no browser is approved on this machine: run lem approve")
	}
	jws, rerr := verifyJWS(evidence, TypConnection, sess.Anchors)
	if rerr != nil {
		return nil, rerr
	}
	c, rerr := parseConnectionClaims(jws.payload)
	if rerr != nil {
		return nil, rerr
	}
	if rerr := v.checkBindings(c.PermitClaims); rerr != nil {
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
	if rerr := checkTime(c.PermitClaims, MaxConnPermitLifetime, now); rerr != nil {
		return nil, rerr
	}
	if rerr := v.checkPolicy(c.PermitID, c.PolicyEpoch); rerr != nil {
		return nil, rerr
	}
	keys := []string{"jti:" + c.PermitID, "cid:" + c.CID}
	horizon := time.Unix(c.Expires, 0).Add(ClockTolerance)
	if v.isUsed(mono, horizon, keys) {
		return nil, reject(ReasonReplay, "jti or cid already used")
	}
	scope, rerr := c.scope(TypConnection)
	if rerr != nil {
		return nil, rerr
	}
	if !v.cfg.Resources(scope.Resource) {
		return nil, reject(ReasonResource, "no such resource")
	}
	if rerr := v.checkConnPrincipal(c, scope, now, sess); rerr != nil {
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
	if v.session != sess {
		v.mu.Unlock()
		return nil, reject(ReasonHeader, "control session changed during verification")
	}
	if v.usedLocked(mono, horizon, keys) {
		v.mu.Unlock()
		return nil, reject(ReasonReplay, "jti or cid already used")
	}
	e := newUsedEntry(mono, now, c.Expires)
	for _, k := range keys {
		v.used[k] = e
	}
	v.leases[c.CID] = l
	v.mu.Unlock()

	// A revoke or share end after the checks above but before the lease was
	// registered is missed by PolicyChanged's snapshot: check again now.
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

// No re-read of the revoked list after committing the jti: the engine re-reads
// PolicyState immediately before the operation runs.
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

type OperationRequest struct {
	Key    string
	Kind   Action
	Target Ref
	Args   json.RawMessage
}

// The engine must act only on the returned value, never on its own decoding
// of the bytes.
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

// Unexported fields: only the verifier can make one, so a consumer can require
// it instead of trusting a Grant built by its caller.
type VerifiedOperation struct {
	grant   Grant
	request []byte
	doc     OperationRequest
}

func (o VerifiedOperation) Valid() bool { return o.request != nil }

func (o VerifiedOperation) Grant() Grant {
	g := o.grant
	g.Scopes = make([]Scope, len(o.grant.Scopes))
	for i, s := range o.grant.Scopes {
		g.Scopes[i] = Scope{Resource: s.Resource, Actions: append([]Action(nil), s.Actions...)}
	}
	return g
}

func (o VerifiedOperation) Request() []byte { return append([]byte(nil), o.request...) }

func (o VerifiedOperation) Document() OperationRequest {
	d := o.doc
	d.Args = append([]byte(nil), o.doc.Args...)
	return d
}

func (v *PermitVerifier) VerifyOperationRequest(evidence, request []byte) (VerifiedOperation, error) {
	g, d, err := v.ForOperationRequest(evidence, request)
	if err != nil {
		return VerifiedOperation{}, err
	}
	return VerifiedOperation{grant: g, request: append([]byte{}, request...), doc: d}, nil
}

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
	if c.Action == ActMachineUpdate && !sess.Update {
		return Grant{}, "", reject(ReasonScope, "machine.update on a session that did not negotiate updates")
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

func (v *PermitVerifier) ExtendLease(cid string) bool {
	v.mu.Lock()
	l := v.leases[cid]
	v.mu.Unlock()
	return l != nil && l.Extend()
}

// Call it after persisting policy.revoke, a raised epoch or a change to the shares.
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

func (v *PermitVerifier) checkPolicy(jti string, pev uint64) *RejectError {
	if pev < v.cfg.Policy.PolicyEpochMax() {
		return reject(ReasonEpoch, "pev below policy_epoch_max")
	}
	if v.cfg.Policy.Revoked(jti) {
		return reject(ReasonRevoked, "jti is revoked")
	}
	return nil
}

// Every operation stays the owner's, share.grant included.
func (v *PermitVerifier) checkPrincipal(c PermitClaims) *RejectError {
	if (Principal{Issuer: c.Issuer, Subject: c.Subject, Tenant: c.Tenant}) != v.cfg.Owner {
		return reject(ReasonPrincipal, "principal is not the owner")
	}
	return nil
}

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

// A browser taken off the roster, or a roster replaced, ends its connections.
// The browser that proved a lease under seq is on the roster still, and was not removed since:
// a removal ends its connections and its tabs' at once, and adding it again revives none.
func (v *PermitVerifier) deviceKnown(d DeviceID, seq uint32) bool {
	return v.cfg.Devices.MemberSince(d, seq)
}

// The engine ends a guest's connection at not_after and at a revocation with
// no word from the CP.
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

func newUsedEntry(mono time.Duration, now time.Time, exp int64) usedEntry {
	horizon := time.Unix(exp, 0).Add(ClockTolerance)
	return usedEntry{monoAt: mono + horizon.Sub(now), horizon: horizon}
}

// The cache keys both jti and cid.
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

// Grants nothing before established. Runs on the monotonic clock only.
type ConnectionLease struct {
	v          *PermitVerifier
	grant      Grant
	cid        string
	cnf        Fingerprint
	permitHash [32]byte
	localFP    Fingerprint
	transport  Transport

	mu       sync.Mutex
	until    time.Duration
	deadline time.Duration
	// The browser whose proof the answer carried, and the roster sequence it signed under; set
	// with answered.
	device      DeviceID
	deviceSeq   uint32
	forDevice   bool
	answered    bool
	established bool
	restarting  bool
	closed      bool
	done        chan struct{}
	stop        func() bool
}

var _ Lease = (*ConnectionLease)(nil)

// A ConnectionLease the verifier did not make grants nothing.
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

// Whether the lease ended over the device proof or the roster: the reason its end is reported
// with, whichever of the engine's goroutines sees the end first.
func (l *ConnectionLease) EndedForDevice() bool {
	if l == nil {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.forDevice
}

func (l *ConnectionLease) Done() <-chan struct{} {
	if l == nil || l.done == nil {
		return closedChan
	}
	return l.done
}

var closedChan = func() chan struct{} { c := make(chan struct{}); close(c); return c }()

func (l *ConnectionLease) Transport() Transport { return l.transport }

// Built only from verified values.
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

// The signature is over values this lease holds itself, never ones the answer brought: the
// permit as verified, this connection's own certificate, the permit's cnf, and the pinned head.
// So a proof made for another connection, certificate, resource, action, machine or roster does
// not verify here, and a permit with no proof is a permit for nobody.
func (l *ConnectionLease) checkDeviceLocked(ev DeviceEvidence) *RejectError {
	rs := l.v.cfg.Devices
	head, ok := rs.RosterHead()
	if !ok {
		return reject(ReasonDevice, "no browser is approved on this machine: run lem approve")
	}
	if len(l.grant.Scopes) != 1 || len(l.grant.Scopes[0].Actions) != 1 {
		return reject(ReasonDevice, "the lease names no single action")
	}
	// A longer roster is taken only as entries that follow the pinned head one by one, each
	// signed by a browser already on it, and only up to exactly the head the proof names.
	if ev.RosterSeq > head.Seq {
		next, err := ExtendRoster(head, ev.Roster)
		if err != nil || next.Seq != ev.RosterSeq || next.Hash != ev.RosterHead {
			return reject(ReasonDevice, "the proof names a later roster, and what came with it does not extend this machine's")
		}
		if !rs.AdvanceRoster(next, ev.Roster) {
			return reject(ReasonDevice, "the longer roster could not be kept")
		}
		head = next
	}
	m, ok := head.Member(ev.Device)
	if !ok {
		return reject(ReasonDevice, "the proof is from a browser this machine does not know")
	}
	proof := l.DeviceProof(ev.Device, RosterHead{Seq: ev.RosterSeq, Hash: ev.RosterHead})
	// The proof is the browser's own, or a tab's that the browser signed for: for this machine
	// and this resource only, under the head the proof names, and for the key that signs here.
	signer := m.Sig[:]
	if d := ev.Delegation; d != nil {
		if rerr := l.checkDelegationLocked(d, m, proof); rerr != nil {
			return rerr
		}
		signer = d.TabKey[:]
	}
	msg, err := proof.Encode()
	if err != nil || !VerifyP256(signer, msg, ev.Signature) {
		return reject(ReasonDevice, "the device proof does not verify")
	}
	// A browser behind this machine is still a member, and is admitted under the head it has:
	// but only one this roster went through. Checked after the signature, so only a member's own
	// word, never a relay's, can say that two rosters exist. A head from before what this machine
	// keeps cannot be judged, and is no fork: it is taken from a browser that has been a member
	// without a break since then, as this machine has seen it, so a tab's delegation outlives the
	// chain's window; from any other, the browser signs again under the head the offer brought it.
	at, ok := rs.RosterHashAt(ev.RosterSeq)
	if !ok && !rs.MemberSince(ev.Device, ev.RosterSeq) {
		return reject(ReasonDevice, "the proof names a roster head older than this machine keeps")
	}
	if ok && at != ev.RosterHead {
		rs.RosterFork(ev.RosterSeq, ev.RosterHead, ev.Device)
		return reject(ReasonDevice, "roster fork: another head at a sequence this machine holds")
	}
	if !rs.MemberSince(ev.Device, ev.RosterSeq) {
		return reject(ReasonDevice, "the browser was removed after the head its proof names")
	}
	return nil
}

// Every value of the message but the tab's own (its key, its secret, its origin, the end it was
// given) is this machine's or the verified permit's: a delegation made for another resource,
// another machine, another control plane, another head or another key signs a different message.
func (l *ConnectionLease) checkDelegationLocked(d *Delegation, by RosterDevice, proof DeviceProof) *RejectError {
	binding, err := TabBinding(d.O, d.TabKey[:])
	if err != nil {
		return reject(ReasonDevice, "the delegation names no key")
	}
	msg, err := DelegationMessage{
		CPOrigin: proof.CPOrigin, TabOrigin: d.TabOrigin, Binding: binding, MachineID: proof.MachineID,
		Resource: proof.Resource, NotAfterMs: d.NotAfterMs, Device: proof.Device,
		RosterSeq: proof.RosterSeq, RosterHead: proof.RosterHead,
	}.Encode()
	if err != nil || !VerifyP256(by.Sig[:], msg, d.Signature[:]) {
		return reject(ReasonDevice, "the delegation does not verify")
	}
	if d.NotAfterMs != 0 {
		now, ok := l.v.CPNow()
		if !ok || uint64(now.UnixMilli()) > d.NotAfterMs {
			return reject(ReasonDevice, "the delegation has ended")
		}
	}
	return nil
}

// What a browser on head signs for this connection. Built only from verified values.
func (l *ConnectionLease) DeviceProof(device DeviceID, head RosterHead) DeviceProof {
	p := DeviceProof{
		CPOrigin:           l.v.cfg.CPOrigin,
		CID:                l.cid,
		MachineID:          l.v.cfg.MachineID,
		KeyVersion:         l.v.cfg.KeyVersion,
		PermitHash:         l.permitHash,
		HostFingerprint:    l.localFP,
		BrowserFingerprint: l.cnf,
		Device:             device,
		RosterSeq:          head.Seq,
		RosterHead:         head.Hash,
	}
	if len(l.grant.Scopes) == 1 && len(l.grant.Scopes[0].Actions) == 1 {
		p.Resource, p.Action = l.grant.Scopes[0].Resource.ID, l.grant.Scopes[0].Actions[0]
	}
	return p
}

// The liveness check closes the handshake-time revocation race.
func (l *ConnectionLease) AcceptAnswer(answerSDP string, ev DeviceEvidence) error {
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
	if rerr := l.checkDeviceLocked(ev); rerr != nil {
		l.forDevice = true
		l.closeLocked()
		return rerr
	}
	l.device, l.deviceSeq = ev.Device, ev.RosterSeq
	l.answered = true
	return nil
}

// Does not rely on the DTLS stack's own fingerprint enforcement.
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

// A round already begun and not answered is replaced: the caller bounds how often.
func (l *ConnectionLease) BeginRestart() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.liveLocked() || !l.established {
		return reject(ReasonLease, "lease does not grant: no restart")
	}
	l.restarting = true
	return nil
}

// A restart is proven again, by the browser that proved the connection.
func (l *ConnectionLease) AcceptRestartAnswer(answerSDP string, ev DeviceEvidence) error {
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
	if ev.Device != l.device {
		l.forDevice = true
		l.closeLocked()
		return reject(ReasonDevice, "restart proof is from another browser")
	}
	// Judged as a first answer is: an older head is taken only while the browser is on the
	// machine's roster now and was not removed after that head, so a removed browser's restart is
	// refused under any head it held, and a member's tab, whose delegation names the head it was
	// given, restarts across an unrelated roster change.
	if rerr := l.checkDeviceLocked(ev); rerr != nil {
		l.forDevice = true
		l.closeLocked()
		return rerr
	}
	l.deviceSeq = ev.RosterSeq
	l.restarting = false
	return nil
}

// A restart never renegotiates DTLS; this holds that independently of the DTLS stack.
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
	if l.answered && !l.v.deviceKnown(l.device, l.deviceSeq) {
		l.forDevice = true
		l.closeLocked()
		return false
	}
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
