// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"crypto/ecdh"
	"crypto/subtle"
	"encoding/json"
	"errors"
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

// The requests this machine took, by their sealed bytes, running or answered: one sent again is
// answered as it was, or refused while it still runs, and never run twice. Called with no lock of the verifier's held.
type OpReplies interface {
	Took(requestHash [32]byte) bool
}

// The same sealed request as one this machine took: its answer is that one's.
var ErrRepeat error = repeatError{}

type repeatError struct{}

func (repeatError) Error() string { return "protocol: a request this machine took already" }

// How far ahead of this machine's clock a browser may set an operation's end: past it, one of the
// two clocks is wrong, and the person is told so rather than given a window the host could use.
const OpMaxLife = 10 * time.Minute

type VerifierConfig struct {
	CPOrigin   string
	MachineID  string
	KeyVersion uint32
	Owner      Principal
	Policy     PolicyState
	Resources  ResourceExists
	// nil admits the owner alone.
	Shares ShareStore
	// nil admits no machine.
	Grants GrantStore
	// K_m, which opens what a browser sealed for this machine, and seals what it answers, and
	// which of the machine's secrets it is.
	Secret      MachineSecret
	SecretEpoch uint32
	// nil: a request sent again is refused as a replay.
	Replies OpReplies
	Clock   Clock
	// This machine's own wall clock, against which an operation's not_after is read; nil is
	// time.Now.
	Wall func() time.Time
}

type Session struct {
	Anchors *AnchorSet
	CPTime  CPTime
	// Without it the engine admits no guest permit, share.grant or lease under a
	// share, whatever a permit says.
	Sharing bool
	// Below 4 an engine would share an app without the controls version 4 brings.
	AppSharing bool
	// Without it the engine admits no other machine, whatever a permit says.
	Machines bool
}

type PermitVerifier struct {
	cfg VerifierConfig

	mu sync.Mutex
	// A request is opened, and its reply sealed, under one K_m held at once.
	sealing   Sealing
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
	case cfg.Policy == nil || cfg.Resources == nil || cfg.Clock == nil:
		return nil, fieldErr("config", "Policy, Resources and Clock are required")
	case cfg.Secret == MachineSecret{} || cfg.SecretEpoch == 0:
		return nil, fieldErr("secret", "required, with its epoch")
	}
	return &PermitVerifier{
		cfg: cfg,
		sealing: Sealing{Secret: cfg.Secret, Binding: OpBinding{CPOrigin: cfg.CPOrigin, MachineID: cfg.MachineID,
			KeyVersion: cfg.KeyVersion, Epoch: cfg.SecretEpoch}},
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

func (v *PermitVerifier) Machines() bool {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.session != nil && v.session.Machines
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
	// Only the machine's own ID passes scope and checkBindings, and it is in no list of resources.
	if scope.Resource.Kind != KindMachine && !v.cfg.Resources(scope.Resource) {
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
	g := grantFrom(c.principal(), c.PermitClaims, scope)
	g.Via = c.Grant
	l := &ConnectionLease{
		v:           v,
		grant:       g,
		peerVersion: c.RequesterKeyVersion,
		cid:         c.CID,
		permitHash:  jws.hash,
		localFP:     b.LocalFP,
		transport:   transport,
		until:       mono + LeaseDuration,
		deadline:    mono + HandshakeDeadline,
		done:        make(chan struct{}),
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

	// A revoke, or the end of a share or a machine's grant, after the checks above but before the
	// lease was registered is missed by PolicyChanged's snapshot: check again now.
	if rerr := v.checkPolicy(c.PermitID, c.PolicyEpoch); rerr != nil {
		l.Close()
		return nil, rerr
	}
	if !l.viaLive() {
		l.Close()
		return nil, reject(ReasonPrincipal, "the share or grant ended during verification")
	}
	l.mu.Lock()
	l.armLocked()
	l.mu.Unlock()
	return l, nil
}

type OperationRequest struct {
	Key    string
	Kind   Action
	Target Ref
	Args   json.RawMessage
	// When the browser stops waiting for it, in milliseconds since the epoch, by its clock.
	NotAfter uint64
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

// The document as the browser wrote it, opened: what the engine keys its idempotency on.
func (o VerifiedOperation) Request() []byte { return append([]byte(nil), o.request...) }

func (o VerifiedOperation) Document() OperationRequest {
	d := o.doc
	d.Args = append([]byte(nil), o.doc.Args...)
	return d
}

// The secret a request is opened and its reply sealed with, and where both are bound.
type Sealing struct {
	Secret  MachineSecret
	Binding OpBinding
}

func (v *PermitVerifier) Sealing() Sealing {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.sealing
}

// SetSecret replaces K_m: what was sealed under the one before opens no more.
func (v *PermitVerifier) SetSecret(s MachineSecret, epoch uint32) {
	v.mu.Lock()
	defer v.mu.Unlock()
	v.sealing.Secret, v.sealing.Binding.Epoch = s, epoch
}

func (v *PermitVerifier) Binding() OpBinding { return v.Sealing().Binding }

func (v *PermitVerifier) SecretBinding() SecretBinding {
	return SecretBinding{CPOrigin: v.cfg.CPOrigin, MachineID: v.cfg.MachineID, KeyVersion: v.cfg.KeyVersion}
}

// A browser's question about the machine's lock, under the owner's permit for this machine, which
// binds its bytes. It is not an operation: nothing is run.
func (v *PermitVerifier) VerifyLockRequest(permit, request []byte) (LockRequest, error) {
	r, err := ParseLockRequest(request)
	if err != nil {
		return LockRequest{}, err
	}
	g, _, rerr := v.forOperation(permit, LockRequestHash(request))
	if rerr != nil {
		return LockRequest{}, rerr
	}
	if len(g.Scopes) != 1 || len(g.Scopes[0].Actions) != 1 || g.Scopes[0].Actions[0] != ActMachineOperate {
		return LockRequest{}, reject(ReasonScope, "act: not machine.operate")
	}
	return r, nil
}

// A request for K_m: the owner's permit for this machine binds the one-time key the answer is
// sealed to, so the secret goes to the key the permit names and to no other.
func (v *PermitVerifier) VerifySecretRequest(permit, epk []byte) error {
	if len(epk) != SecretKeyLen {
		return reject(ReasonSize, "the key asked with is not a P-256 public key")
	}
	// A point off the curve is refused before anything is weighed, not only when sealing to it.
	if _, err := ecdh.P256().NewPublicKey(epk); err != nil {
		return reject(ReasonOperation, "the key asked with is not a point on P-256")
	}
	g, _, rerr := v.forOperation(permit, SecretRequestHash(epk))
	if rerr != nil {
		return rerr
	}
	if len(g.Scopes) != 1 || len(g.Scopes[0].Actions) != 1 || g.Scopes[0].Actions[0] != ActMachineOperate {
		return reject(ReasonScope, "act: not machine.operate")
	}
	return nil
}

// The owner's permit for this machine binds the exact sealed bytes relayed, and only then are
// they opened. The control plane's own share.grant is the one operation that comes in the clear:
// it builds it itself. The engine must act only on the returned value, never on its own decoding
// of the bytes.
func (v *PermitVerifier) VerifyOperationRequest(permit, request []byte) (VerifiedOperation, error) {
	return v.VerifyOperation(v.Sealing(), permit, request, nil)
}

// ErrGrantUnproven is the control plane's share.grant to a machine that admits nobody on its word.
var ErrGrantUnproven = errors.New("protocol: a share.grant in the clear, which nobody proved")

// OpenedOperation is what a sealed request says of itself once opened.
type OpenedOperation struct {
	RequestHash [32]byte
	Key         string
	NotAfter    uint64
	// Set for the one that was never sealed: the control plane's own share.grant.
	Grant *OperationRequest
}

// VerifyOperation opens the request under sl, which the caller seals the reply with. A machine that
// admits nobody on the permit alone passes admit: it judges the opened request before anything is
// said about it or remembered of it, its refusal is returned as it is, and nothing that does
// not open passes. A share.grant is an operation a browser may send to such a machine and to no other.
func (v *PermitVerifier) VerifyOperation(sl Sealing, permit, request []byte, admit func(OpenedOperation) error) (VerifiedOperation, error) {
	if len(request) == 0 || len(request) > MaxOperationRequestBytes {
		return VerifiedOperation{}, reject(ReasonSize, "operation request length out of range")
	}
	rh := RequestHash(request)
	g, opk, rerr := v.forOperation(permit, rh)
	if rerr != nil {
		return VerifiedOperation{}, rerr
	}
	if len(g.Scopes) != 1 || len(g.Scopes[0].Actions) != 1 {
		return VerifiedOperation{}, reject(ReasonScope, "act: not one action")
	}
	if g.Scopes[0].Actions[0] == ActShareGrant {
		op, err := v.verifyGrant(g, opk, request)
		if err == nil && admit != nil {
			err = admit(OpenedOperation{RequestHash: rh, Key: op.doc.Key, NotAfter: op.doc.NotAfter, Grant: &op.doc})
		}
		if err != nil {
			return VerifiedOperation{}, err
		}
		return op, nil
	}
	recent := g.Scopes[0].Actions[0] == ActMachineOperateRecent
	if !recent && g.Scopes[0].Actions[0] != ActMachineOperate {
		return VerifiedOperation{}, reject(ReasonScope, "act: not machine.operate")
	}
	if len(request) != OpRequestLen {
		return VerifiedOperation{}, reject(ReasonSize, "operation request is not the sealed size")
	}
	took := func() bool { return v.cfg.Replies != nil && v.cfg.Replies.Took(rh) }
	if admit == nil && took() {
		return VerifiedOperation{}, ErrRepeat
	}
	opened := func(r *RejectError) (VerifiedOperation, error) {
		r.Opened = true
		return VerifiedOperation{}, r
	}
	plain, err := sl.Secret.OpenRequest(sl.Binding, request)
	if err != nil && admit != nil {
		return VerifiedOperation{}, ErrOpSealed
	}
	if err != nil {
		return opened(reject(ReasonOperation, "the sealed operation does not open"))
	}
	doc, rerr := parseOperationRequest(plain)
	if admit != nil {
		// A document nobody can read has no key a proof could name.
		if rerr != nil {
			return VerifiedOperation{}, rerr
		}
		if err := admit(OpenedOperation{RequestHash: rh, Key: doc.Key, NotAfter: doc.NotAfter}); err != nil {
			return VerifiedOperation{}, err
		}
		if took() {
			return VerifiedOperation{}, ErrRepeat
		}
	}
	if rerr != nil {
		return opened(rerr)
	}
	if doc.Key != opk {
		return opened(reject(ReasonOperation, "request key is not the permit's opk"))
	}
	if rerr := v.checkEnd(doc); rerr != nil {
		return opened(rerr)
	}
	if recent != needsRecentSignIn(doc.Kind) {
		return opened(reject(ReasonScope, "act: machine.operate_recent is for the operations that need a recent sign-in, and for no other"))
	}
	if doc.Kind == ActShareGrant && admit != nil {
		if rerr := v.checkGrant(doc); rerr != nil {
			return opened(rerr)
		}
	} else if rerr := v.checkTarget(doc); rerr != nil {
		return opened(rerr)
	}
	// What the browser signed for is what the grant covers: this kind, on this target.
	g.Scopes = []Scope{{Resource: doc.Target, Actions: []Action{doc.Kind}}}
	return VerifiedOperation{grant: g, request: plain, doc: doc}, nil
}

// The control plane's grant of a share, in the clear: the permit names its kind and target, and
// the document must be the one the permit binds. Only on a session that carries sharing.
func (v *PermitVerifier) verifyGrant(g Grant, opk string, request []byte) (VerifiedOperation, error) {
	doc, rerr := parseOperationRequest(request)
	if rerr != nil {
		return VerifiedOperation{}, rerr
	}
	s := g.Scopes[0]
	switch {
	case doc.Key != opk:
		return VerifiedOperation{}, reject(ReasonOperation, "request key is not the permit's opk")
	case doc.Kind != ActShareGrant || doc.Target != s.Resource:
		return VerifiedOperation{}, reject(ReasonOperation, "request is not the permit's share.grant")
	}
	if rerr := v.checkGrant(doc); rerr != nil {
		return VerifiedOperation{}, rerr
	}
	if rerr := v.checkEnd(doc); rerr != nil {
		return VerifiedOperation{}, rerr
	}
	return VerifiedOperation{grant: g, request: append([]byte(nil), request...), doc: doc}, nil
}

// What a share.grant names, whoever sent it.
func (v *PermitVerifier) checkGrant(doc OperationRequest) *RejectError {
	kind := doc.Target.Kind
	switch {
	case (kind != KindTerminal && kind != KindApp) || !validResourceID(kind, doc.Target.ID):
		return reject(ReasonOperation, "target: not a terminal or an app")
	case !v.Sharing() || (kind == KindApp && !v.AppSharing()):
		return reject(ReasonScope, "share.grant: no sharing on this session")
	case !v.cfg.Resources(doc.Target):
		return reject(ReasonResource, "no such resource")
	}
	return nil
}

// On this machine's own clock, which the relay cannot move: a request held past the end its
// sender set does not run.
func (v *PermitVerifier) checkEnd(doc OperationRequest) *RejectError {
	wall := time.Now
	if v.cfg.Wall != nil {
		wall = v.cfg.Wall
	}
	now, end := wall(), time.UnixMilli(int64(doc.NotAfter))
	if now.After(end.Add(ClockTolerance)) || end.After(now.Add(OpMaxLife+ClockTolerance)) {
		return reject(ReasonTime, "past the operation's end, or one this machine's clock cannot place")
	}
	return nil
}

func needsRecentSignIn(kind Action) bool {
	return kind == ActTerminalsRestart || kind == ActLinkGrant
}

func (v *PermitVerifier) checkTarget(doc OperationRequest) *RejectError {
	var kind Kind
	switch doc.Kind {
	case ActTerminalCreate, ActAppCreate, ActAppDiscover, ActMachineUpdate, ActLockStart, ActTerminalsRestart,
		ActServiceCreate, ActLinkSet, ActLinkRemove:
		kind = KindMachine
	case ActTerminalStop, ActTerminalRename:
		kind = KindTerminal
	case ActAppDelete, ActAppRename:
		kind = KindApp
	case ActServiceDelete, ActServiceRename, ActLinkGrant, ActLinkRenew, ActLinkRevoke:
		kind = KindService
	default:
		return reject(ReasonOperation, "kind: not an operation a browser sends")
	}
	switch {
	case doc.Target.Kind != kind:
		return reject(ReasonOperation, "target: not this kind's")
	case kind == KindMachine && doc.Target.ID != v.cfg.MachineID:
		return reject(ReasonOperation, "target: another machine")
	case kind != KindMachine && !validResourceID(kind, doc.Target.ID):
		return reject(ReasonOperation, "target: not an exact "+string(kind)+" ID")
	}
	return nil
}

func parseOperationRequest(request []byte) (OperationRequest, *RejectError) {
	m, err := strictObject(request)
	if err != nil {
		return OperationRequest{}, rejectErr(ReasonOperation, err)
	}
	cs := newClaimSet(m)
	doc := OperationRequest{Key: cs.str("key"), Kind: Action(cs.str("kind")), NotAfter: cs.uint("not_after", 1, 1<<53-1)}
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
	// A clear machine.update is for engines below the sealed version: this one would run a
	// document the browser never sealed.
	if c.Action == ActMachineUpdate {
		return Grant{}, "", reject(ReasonScope, "act: machine.update is for an older engine")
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
	g := grantFrom(c.principal(), c.PermitClaims, scope)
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
	if c.principal() != v.cfg.Owner {
		return reject(ReasonPrincipal, "principal is not the owner")
	}
	return nil
}

func (v *PermitVerifier) checkConnPrincipal(c ConnectionClaims, scope Scope, now time.Time, sess *Session) *RejectError {
	owner := c.principal() == v.cfg.Owner
	switch {
	case c.Version == PermitVersionMachine:
		return v.checkMachine(c, scope, now, sess)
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

func (v *PermitVerifier) checkMachine(c ConnectionClaims, scope Scope, now time.Time, sess *Session) *RejectError {
	switch {
	case !sess.Machines:
		return reject(ReasonPrincipal, "a machine's permit on a session that did not negotiate machines")
	case c.PermitClaims.principal() != v.cfg.Owner:
		return reject(ReasonPrincipal, "the machine is not the owner's")
	case c.RequesterMachine == v.cfg.MachineID:
		return reject(ReasonPrincipal, "rqm is this machine")
	case v.cfg.Grants == nil:
		return reject(ReasonPrincipal, "this engine holds no machine grants")
	}
	g, ok := v.cfg.Grants.MachineGrant(c.Grant, c.RequesterMachine)
	if !ok || g.ID != c.Grant {
		return reject(ReasonPrincipal, "no such machine grant")
	}
	if len(scope.Actions) != 1 || !g.Admits(c.RequesterMachine, c.RequesterKeyVersion, scope.Resource, scope.Actions[0], now) {
		return reject(ReasonPrincipal, "the machine grant does not admit this permit")
	}
	return nil
}

// The grant as it stands now, if it admits this machine still. As a guest's, a machine's connection
// ends at not_after and at a revocation with no word from the CP.
func (v *PermitVerifier) grantLive(g Grant, keyVersion uint32) (MachineGrant, bool) {
	if v.cfg.Grants == nil || len(g.Scopes) != 1 || len(g.Scopes[0].Actions) != 1 || !v.Machines() {
		return MachineGrant{}, false
	}
	mg, ok := v.cfg.Grants.MachineGrant(g.Via, g.Principal.Machine)
	now, nowOK := v.CPNow()
	return mg, ok && nowOK && mg.ID == g.Via &&
		mg.Admits(g.Principal.Machine, keyVersion, g.Scopes[0].Resource, g.Scopes[0].Actions[0], now)
}

func (v *PermitVerifier) grantEnd(g Grant, keyVersion uint32, mono time.Duration) (time.Duration, bool) {
	mg, ok := v.grantLive(g, keyVersion)
	now, nowOK := v.CPNow()
	if !ok || !nowOK {
		return 0, false
	}
	return mono + mg.NotAfter.Sub(now), true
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

func grantFrom(p Principal, c PermitClaims, s Scope) Grant {
	return Grant{
		PermitID:    c.PermitID,
		Principal:   p,
		Machine:     c.MachineID(),
		Scopes:      []Scope{s},
		PolicyEpoch: c.PolicyEpoch,
	}
}

// Grants nothing before established. Runs on the monotonic clock only.
type ConnectionLease struct {
	v     *PermitVerifier
	grant Grant
	// Of the machine that asks, where one does; the key is the one its answer proved.
	peerVersion uint32
	peerKey     KeyID
	cid         string
	cnf         Fingerprint
	permitHash  [32]byte
	localFP     Fingerprint
	transport   Transport

	mu          sync.Mutex
	until       time.Duration
	deadline    time.Duration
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

// What the permit admits, before anything is granted: whose certificate, to do what on which
// resource, and under which share or machine grant, if any.
func (l *ConnectionLease) Asked() (asker Fingerprint, scope Scope, via string) {
	return l.cnf, l.grant.Scopes[0], l.grant.Via
}

// Requester is the machine that asks, and empty where a person does.
func (l *ConnectionLease) Requester() string { return l.grant.Principal.Machine }

func (l *ConnectionLease) machine() bool { return l.Requester() != "" }

// viaLive is whether the share or the grant that a lease of anyone's but the owner stands on admits
// it now.
func (l *ConnectionLease) viaLive() bool {
	switch {
	case l.machine():
		mg, ok := l.v.grantLive(l.grant, l.peerVersion)
		return ok && (!l.answered || mg.KeyID == l.peerKey)
	case l.grant.Via != "":
		return l.v.shareLive(l.grant)
	}
	return true
}

func (l *ConnectionLease) viaEnd(mono time.Duration) (time.Duration, bool) {
	if l.machine() {
		return l.v.grantEnd(l.grant, l.peerVersion, mono)
	}
	return l.v.shareEnd(l.grant, mono)
}

// The grant is read once and as it is now: its key may be another than when the permit came.
func (l *ConnectionLease) checkPeer(s PeerSignature) error {
	mg, ok := l.v.grantLive(l.grant, l.peerVersion)
	if !ok {
		return reject(ReasonLease, "the machine grant ended before the answer")
	}
	h := l.HostProof()
	if err := VerifyPeerProof(PeerProof{
		CPOrigin: h.CPOrigin, CID: h.CID, MachineID: h.MachineID, KeyVersion: h.KeyVersion,
		RequesterMachine: mg.Machine, RequesterKeyVersion: mg.KeyVersion,
		RequesterKeyAlg: mg.KeyAlg, RequesterKeyID: mg.KeyID,
		PermitHash: h.PermitHash, Grant: mg.ID, Resource: mg.Resource.ID, Action: l.grant.Scopes[0].Actions[0],
		HostFingerprint: h.HostFingerprint, RequesterFingerprint: l.cnf,
	}, s); err != nil {
		return reject(ReasonLease, "the machine's proof: "+err.Error())
	}
	l.peerKey = mg.KeyID
	return nil
}

// The liveness check closes the handshake-time revocation race. peer is the proof a machine owes
// with its answer, nil from a browser.
func (l *ConnectionLease) AcceptAnswer(answerSDP string, peer *PeerSignature) error {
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
	if l.machine() != (peer != nil) {
		l.closeLocked()
		return reject(ReasonLease, "a machine's answer without its proof, or a browser's with one")
	}
	if peer != nil {
		if err := l.checkPeer(*peer); err != nil {
			l.closeLocked()
			return err
		}
	}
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
	switch {
	case now >= l.until,
		!l.established && now >= l.deadline,
		l.grant.PolicyEpoch < l.v.cfg.Policy.PolicyEpochMax(),
		l.v.cfg.Policy.Revoked(l.grant.PermitID),
		!l.viaLive():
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
		if end, ok := l.viaEnd(now); !ok {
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
