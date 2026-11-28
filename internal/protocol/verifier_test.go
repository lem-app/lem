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
	"crypto/ed25519"
	"crypto/sha256"
	"strings"
	"sync"
	"testing"
	"time"
)

// fixture: a valid connection permit from the vectors, on a fresh host.
type fixture struct {
	f    *permitFile
	h    *testHost
	tok  []byte
	cid  string
	sdpB string // an answer carrying the permit's fp_B
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := loadPermits(t)
	var base permitCase
	for _, c := range f.Connection {
		if c.ID == "conn-ok" {
			base = c
		}
	}
	if base.Token == "" {
		t.Fatal("no conn-ok vector")
	}
	fpB := sha256.Sum256([]byte("browser certificate DER (test)")) // as in vectorgen
	return &fixture{f: f, h: newTestHost(t, f), tok: []byte(base.Token), cid: base.CID, sdpB: answerSDP(fpB)}
}

func answerSDP(fp [32]byte) string {
	parts := make([]string, 32)
	for i, b := range fp {
		parts[i] = strings.ToUpper(hexByte(b))
	}
	return "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:sha-256 " +
		strings.Join(parts, ":") + "\r\na=setup:active\r\n"
}

func hexByte(b byte) string {
	const d = "0123456789abcdef"
	return string([]byte{d[b>>4], d[b&15]})
}

func (fx *fixture) connect(t *testing.T) *ConnectionLease {
	t.Helper()
	l, err := fx.h.v.VerifyConnection(fx.tok, ConnBinding{CID: fx.cid})
	if err != nil {
		t.Fatal(err)
	}
	return l
}

func isClosed(ch <-chan struct{}) bool {
	select {
	case <-ch:
		return true
	default:
		return false
	}
}

func TestForConnectionReturnsUntypedNilError(t *testing.T) {
	fx := newFixture(t)
	var v Verifier = fx.h.v
	l, err := v.ForConnection(fx.tok, ConnBinding{CID: fx.cid})
	if err != nil || l == nil {
		t.Fatalf("lease %v, err %v", l, err)
	}
	g, err := v.ForOperation([]byte("x"), "k", [32]byte{})
	if err == nil {
		t.Fatalf("accepted garbage: %+v", g)
	}
}

func TestNoSessionRejectsEverything(t *testing.T) {
	fx := newFixture(t)
	v, err := NewPermitVerifier(fx.h.v.cfg)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := v.VerifyConnection(fx.tok, ConnBinding{CID: fx.cid}); reasonOf(err) != string(ReasonHeader) {
		t.Fatalf("got %v", err)
	}
	if _, ok := v.CPNow(); ok {
		t.Fatal("CP time before any session")
	}
}

// N-16: a kid from a previous control session's anchor set is refused
// once a new session installs a different set.
func TestNewSessionDropsOldAnchors(t *testing.T) {
	fx := newFixture(t)
	other := ed25519.NewKeyFromSeed(make([]byte, 32))
	set, err := NewAnchorSet(map[string][]byte{"cp-next": other.Public().(ed25519.PublicKey)})
	if err != nil {
		t.Fatal(err)
	}
	fx.h.v.SetSession(Session{Anchors: set, CPTime: NewCPTime(time.Unix(fx.f.Context.CPNow, 0), 0)})
	if _, err := fx.h.v.VerifyConnection(fx.tok, ConnBinding{CID: fx.cid}); reasonOf(err) != string(ReasonHeader) {
		t.Fatalf("got %v", err)
	}
}

func TestAnchorSetRefusesSmallOrderKey(t *testing.T) {
	identity := make([]byte, 32)
	identity[0] = 1
	if _, err := NewAnchorSet(map[string][]byte{"k": identity}); err == nil {
		t.Fatal("small-order anchor accepted")
	}
	if _, err := NewAnchorSet(nil); err == nil {
		t.Fatal("empty anchor set accepted")
	}
	if _, err := NewAnchorSet(map[string][]byte{"bad kid": make([]byte, 32)}); err == nil {
		t.Fatal("bad kid accepted")
	}
}

// §10: the lease ends 300 s after the request on the monotonic clock,
// unless extended; each extension restarts the 300 s.
func TestLeaseExpiryAndExtension(t *testing.T) {
	fx := newFixture(t)
	l := fx.connect(t)
	if err := l.AcceptAnswer(fx.sdpB); err != nil {
		t.Fatal(err)
	}
	fx.h.clock.Advance(200 * time.Second)
	if !fx.h.v.ExtendLease(fx.cid) {
		t.Fatal("extend refused")
	}
	g, ok := l.Grant()
	if !ok {
		t.Fatal("lease dead after extension")
	}
	if want := time.Unix(fx.f.Context.CPNow, 0).Add(200*time.Second + LeaseDuration); !g.NotAfter.Equal(want) {
		t.Fatalf("NotAfter %v, want %v", g.NotAfter, want)
	}
	fx.h.clock.Advance(LeaseDuration - time.Second)
	if isClosed(l.Done()) {
		t.Fatal("closed before lease end")
	}
	fx.h.clock.Advance(time.Second)
	if !isClosed(l.Done()) {
		t.Fatal("Done not closed at lease end")
	}
	if _, ok := l.Grant(); ok {
		t.Fatal("grant live after lease end")
	}
	if fx.h.v.ExtendLease(fx.cid) {
		t.Fatal("extended a dead lease")
	}
}

// N-29: an answer after the 30 s handshake deadline is rejected, and the
// pending lease closes on its own at the deadline.
func TestHandshakeDeadline(t *testing.T) {
	fx := newFixture(t)
	l := fx.connect(t)
	fx.h.clock.Advance(HandshakeDeadline)
	if !isClosed(l.Done()) {
		t.Fatal("pending lease survived the handshake deadline")
	}
	if err := l.AcceptAnswer(fx.sdpB); err == nil {
		t.Fatal("late answer accepted")
	}
}

// N-20: an answer whose fp_B is not the permit's cnf is refused before
// SetRemoteDescription, and closes the lease.
func TestAnswerFingerprintMustBeCnf(t *testing.T) {
	fx := newFixture(t)
	l := fx.connect(t)
	if err := l.AcceptAnswer(answerSDP(sha256.Sum256([]byte("attacker")))); err == nil {
		t.Fatal("substituted fp_B accepted")
	}
	if !isClosed(l.Done()) {
		t.Fatal("lease not closed")
	}
	fx2 := newFixture(t)
	l2 := fx2.connect(t)
	if err := l2.AcceptAnswer(fx2.sdpB + "a=fingerprint:sha-256 " + strings.Repeat("00:", 31) + "00\r\n"); err == nil {
		t.Fatal("answer with a second fingerprint accepted")
	}
}

func TestAnswerAcceptedOnce(t *testing.T) {
	fx := newFixture(t)
	l := fx.connect(t)
	if err := l.AcceptAnswer(fx.sdpB); err != nil {
		t.Fatal(err)
	}
	if err := l.AcceptAnswer(fx.sdpB); err == nil {
		t.Fatal("second answer accepted")
	}
}

// N-27: a revoke arriving between request and answer means the connection
// is never established.
func TestRevokeBetweenRequestAndAnswer(t *testing.T) {
	fx := newFixture(t)
	l := fx.connect(t)
	g, _ := l.Grant()
	fx.h.policy.revoke(0, g.PermitID)
	if err := l.AcceptAnswer(fx.sdpB); err == nil {
		t.Fatal("answer accepted after revocation")
	}
}

// §10: policy.revoke closes a live lease (by jti, and by raised epoch) as
// soon as the agent reports the change.
func TestPolicyChangedClosesLeases(t *testing.T) {
	for _, tc := range []struct {
		name  string
		apply func(p *fakePolicy, jti string)
	}{
		{"permit id", func(p *fakePolicy, jti string) { p.revoke(0, jti) }},
		{"epoch", func(p *fakePolicy, _ string) { p.revoke(5) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fx := newFixture(t)
			l := fx.connect(t)
			if err := l.AcceptAnswer(fx.sdpB); err != nil {
				t.Fatal(err)
			}
			g, _ := l.Grant()
			tc.apply(fx.h.policy, g.PermitID)
			fx.h.v.PolicyChanged()
			if !isClosed(l.Done()) {
				t.Fatal("lease still open")
			}
		})
	}
}

// N-22: after DTLS, the certificate actually presented must hash to cnf.
func TestCheckPeerCertificate(t *testing.T) {
	fx := newFixture(t)
	l := fx.connect(t)
	if err := l.CheckPeerCertificate([]byte("browser certificate DER (test)")); err == nil {
		t.Fatal("certificate check passed before the answer")
	}
	if err := l.AcceptAnswer(fx.sdpB); err != nil {
		t.Fatal(err)
	}
	if err := l.CheckPeerCertificate([]byte("browser certificate DER (test)")); err != nil {
		t.Fatal(err)
	}
	if err := l.CheckPeerCertificate([]byte("another certificate")); err == nil {
		t.Fatal("other certificate accepted")
	}
	if !isClosed(l.Done()) {
		t.Fatal("lease not closed on certificate mismatch")
	}
}

// The host proof is built from verified values, and the browser-side check
// accepts it end to end.
func TestHostProofRoundTrip(t *testing.T) {
	fx := newFixture(t)
	fpH := sha256.Sum256([]byte("host certificate DER (test)"))
	l, err := fx.h.v.VerifyConnection(fx.tok, ConnBinding{CID: fx.cid, LocalFP: fpH})
	if err != nil {
		t.Fatal(err)
	}
	hp := l.HostProof()
	if hp.CID != fx.cid || hp.MachineID != fx.f.Context.MachineID || hp.PermitHash != PermitHash(fx.tok) || hp.HostFingerprint != fpH {
		t.Fatalf("host proof fields: %+v", hp)
	}
	msg, err := hp.Encode()
	if err != nil {
		t.Fatal(err)
	}
	dev := ed25519.NewKeyFromSeed(sha256.New().Sum(nil)[:32])
	got, err := VerifyOffer(OfferCheck{
		CPOrigin: fx.f.Context.CPOrigin, CID: fx.cid, MachineID: fx.f.Context.MachineID, KeyVersion: 1,
		Permit: string(fx.tok), HostKey: EncodeBase64URL(dev.Public().(ed25519.PublicKey)),
		Proof: EncodeBase64URL(ed25519.Sign(dev, msg)), OfferSDP: answerSDP(fpH),
	})
	if err != nil || got != fpH {
		t.Fatalf("offer check: %v %x", err, got)
	}
}

// Replay protection holds under concurrency: of many simultaneous
// verifications of one permit, exactly one succeeds.
func TestConcurrentReplay(t *testing.T) {
	fx := newFixture(t)
	var wg sync.WaitGroup
	var mu sync.Mutex
	wins := 0
	for i := 0; i < 32; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := fx.h.v.VerifyConnection(fx.tok, ConnBinding{CID: fx.cid}); err == nil {
				mu.Lock()
				wins++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	if wins != 1 {
		t.Fatalf("%d verifications succeeded, want 1", wins)
	}
}

// The used cache keeps an entry until exp + 30 s in CP time, then drops it.
func TestReplayCacheHorizon(t *testing.T) {
	fx := newFixture(t)
	fx.connect(t)
	fx.h.v.mu.Lock()
	n := len(fx.h.v.used)
	fx.h.v.mu.Unlock()
	if n != 2 {
		t.Fatalf("%d cache entries, want jti and cid", n)
	}
	fx.h.clock.Advance(5 * time.Minute)
	fx.h.v.isUsed(fx.h.clock.Now(), nil)
	fx.h.v.mu.Lock()
	n = len(fx.h.v.used)
	fx.h.v.mu.Unlock()
	if n != 0 {
		t.Fatalf("%d cache entries after the horizon", n)
	}
}

// N-13: permit times are judged in CP time derived from the monotonic
// clock only. A host whose own clock is wrong by any amount still
// accepts, because nothing here reads it; and CP time advances with the
// monotonic clock, not with anything else.
func TestCPTimeFollowsMonotonicClock(t *testing.T) {
	server := time.Unix(1795800000, 0)
	c := NewCPTime(server, 7*time.Second)
	if got := c.Now(7 * time.Second); !got.Equal(server) {
		t.Fatalf("at receipt: %v", got)
	}
	if got := c.Now(17 * time.Second); !got.Equal(server.Add(10 * time.Second)) {
		t.Fatalf("10 s later: %v", got)
	}
	// The monotonic reading inside time.Now must not leak into CP time.
	c2 := NewCPTime(time.Now(), 0)
	if c2.server.Round(0) != c2.server {
		t.Fatal("server time kept a monotonic reading")
	}
}

func TestSystemClockIsMonotonic(t *testing.T) {
	c := SystemClock()
	a := c.Now()
	b := c.Now()
	if b < a {
		t.Fatal("went backwards")
	}
	done := make(chan struct{})
	stop := c.AfterFunc(time.Millisecond, func() { close(done) })
	<-done
	if stop() {
		t.Fatal("stop reported a pending timer after it fired")
	}
}

func TestSkew(t *testing.T) {
	cp := time.Unix(1795800000, 0)
	if got := Skew(cp.Add(10*time.Minute), cp); got != 10*time.Minute {
		t.Fatal(got)
	}
	if got := Skew(cp.Add(-10*time.Minute), cp); got != -10*time.Minute {
		t.Fatal(got)
	}
	if RevocationRetention != 180*time.Second {
		t.Fatal(RevocationRetention)
	}
}

// The effective transport is relay if either side says so (N-26).
func TestEffectiveTransport(t *testing.T) {
	fx := newFixture(t)
	l, err := fx.h.v.VerifyConnection(fx.tok, ConnBinding{CID: fx.cid, Transport: TransportAuto})
	if err != nil {
		t.Fatal(err)
	}
	if l.Transport() != TransportRelay {
		t.Fatalf("transport %q", l.Transport())
	}
}

func TestNewPermitVerifierValidatesConfig(t *testing.T) {
	fx := newFixture(t)
	good := fx.h.v.cfg
	for name, mut := range map[string]func(*VerifierConfig){
		"origin":      func(c *VerifierConfig) { c.CPOrigin = "http://x" },
		"machine":     func(c *VerifierConfig) { c.MachineID = "" },
		"key version": func(c *VerifierConfig) { c.KeyVersion = 0 },
		"owner iss":   func(c *VerifierConfig) { c.Owner.Issuer = "https://other.example" },
		"owner ten":   func(c *VerifierConfig) { c.Owner.Tenant = "" },
		"policy":      func(c *VerifierConfig) { c.Policy = nil },
		"resources":   func(c *VerifierConfig) { c.Resources = nil },
		"clock":       func(c *VerifierConfig) { c.Clock = nil },
	} {
		c := good
		mut(&c)
		if _, err := NewPermitVerifier(c); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// N-17, CP side: the signer refuses to mint what the host would reject.
func TestSignerRefusesInvalidClaims(t *testing.T) {
	key := ed25519.NewKeyFromSeed(make([]byte, 32))
	base := ConnectionClaims{
		PermitClaims: PermitClaims{
			Issuer: "https://app.lem.example", Audience: "lem:machine:m_1", Subject: "u_1", Tenant: "t_1",
			PermitID: EncodeBase64URL(make([]byte, 16)), IssuedAt: 100, NotBefore: 100, Expires: 160,
			PolicyEpoch: 1, KeyVersion: 1, Resource: "trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW", Action: ActTerminalAttach,
			Version: 1,
		},
		SessionID: EncodeBase64URL(make([]byte, 16)), CID: EncodeBase64URL(make([]byte, 16)),
		Transport: TransportRelay, Confirmation: Confirmation{X5tS256: EncodeBase64URL(make([]byte, 32))},
	}
	if _, err := SignConnectionPermit(base, "k", key); err != nil {
		t.Fatalf("valid claims refused: %v", err)
	}
	for name, mut := range map[string]func(*ConnectionClaims){
		"wildcard":      func(c *ConnectionClaims) { c.Resource = "trm_*" },
		"prefix":        func(c *ConnectionClaims) { c.Resource = "trm_01JDX" },
		"machine scope": func(c *ConnectionClaims) { c.Resource, c.Action = "m_1", ActTerminalCreate },
		"kind mismatch": func(c *ConnectionClaims) { c.Action = ActAppOpen },
		"lifetime":      func(c *ConnectionClaims) { c.Expires = 221 },
		"transport":     func(c *ConnectionClaims) { c.Transport = "direct" },
		"cnf":           func(c *ConnectionClaims) { c.Confirmation.X5tS256 = "" },
		"pv":            func(c *ConnectionClaims) { c.Version = 2 },
		"mkv":           func(c *ConnectionClaims) { c.KeyVersion = 0 },
		"iss":           func(c *ConnectionClaims) { c.Issuer = "https://app.lem.example/" },
	} {
		c := base
		mut(&c)
		if _, err := SignConnectionPermit(c, "k", key); err == nil {
			t.Errorf("%s: minted", name)
		}
	}
	if _, err := SignConnectionPermit(base, "bad kid", key); err == nil {
		t.Error("bad kid minted")
	}
	op := OperationClaims{PermitClaims: base.PermitClaims, OpKey: "k1", RequestHash: EncodeBase64URL(make([]byte, 32))}
	op.Resource, op.Action = "m_1", ActTerminalCreate
	if _, err := SignOperationPermit(op, "k", key); err != nil {
		t.Fatalf("valid op refused: %v", err)
	}
	op.Expires = op.IssuedAt + 61
	if _, err := SignOperationPermit(op, "k", key); err == nil {
		t.Error("op lifetime 61 s minted")
	}
}

func TestHumanFingerprintLength(t *testing.T) {
	if _, err := HumanFingerprint(make([]byte, 31)); err == nil {
		t.Fatal("31-byte key accepted")
	}
}

// Review finding: exp - iat near 2^53 must not overflow the lifetime
// check into a negative Duration, on the CP or on the host.
func TestLifetimeOverflowRefused(t *testing.T) {
	c := PermitClaims{IssuedAt: 1795800000, NotBefore: 1795800000, Expires: 1795800000 + 9223372037}
	for _, max := range []time.Duration{MaxConnPermitLifetime, MaxOpPermitLifetime} {
		if err := c.validateLifetime(max); err == nil {
			t.Fatalf("lifetime %d s accepted under %v", c.Expires-c.IssuedAt, max)
		}
	}
}

// revokeOnFirstCheck revokes the permit the moment the verifier first
// reads it: after step 7 has passed, before the lease is registered.
type revokeOnFirstCheck struct {
	*fakePolicy
	calls int
}

func (p *revokeOnFirstCheck) Revoked(id string) bool {
	p.calls++
	if p.calls == 1 {
		p.fakePolicy.revoke(0, id)
		return false
	}
	return p.fakePolicy.Revoked(id)
}

// Review finding: a revoke persisted mid-verification, which
// PolicyChanged's snapshot would miss, still stops the connection before
// any PeerConnection exists.
func TestRevokeDuringVerification(t *testing.T) {
	fx := newFixture(t)
	cfg := fx.h.v.cfg
	cfg.Policy = &revokeOnFirstCheck{fakePolicy: fx.h.policy}
	v, err := NewPermitVerifier(cfg)
	if err != nil {
		t.Fatal(err)
	}
	v.SetSession(*fx.h.v.session)
	if _, err := v.VerifyConnection(fx.tok, ConnBinding{CID: fx.cid}); reasonOf(err) != string(ReasonRevoked) {
		t.Fatalf("got %v", err)
	}
	if len(v.leases) != 0 {
		t.Fatal("a revoked lease stayed registered")
	}
}

// Review finding: a session replaced while a permit is being verified
// does not let the old session's kid through.
func TestSessionChangeDuringVerification(t *testing.T) {
	fx := newFixture(t)
	other := ed25519.NewKeyFromSeed(make([]byte, 32))
	set, err := NewAnchorSet(map[string][]byte{"cp-next": other.Public().(ed25519.PublicKey)})
	if err != nil {
		t.Fatal(err)
	}
	cfg := fx.h.v.cfg
	var v *PermitVerifier
	cfg.Resources = func(r Ref) bool {
		v.SetSession(Session{Anchors: set, CPTime: NewCPTime(time.Unix(fx.f.Context.CPNow, 0), 0)})
		return true
	}
	v, err = NewPermitVerifier(cfg)
	if err != nil {
		t.Fatal(err)
	}
	v.SetSession(*fx.h.v.session)
	if _, err := v.VerifyConnection(fx.tok, ConnBinding{CID: fx.cid}); reasonOf(err) != string(ReasonHeader) {
		t.Fatalf("got %v", err)
	}
}

// Review finding: a new session whose server_time is behind the previous
// estimate must not reopen a used permit's window after the replay cache
// dropped it.
func TestCPTimeNeverStepsBack(t *testing.T) {
	fx := newFixture(t)
	fx.connect(t)
	// conn-ok: exp = cp_now + 50, so the cache drops it at cp_now + 80.
	fx.h.clock.Advance(100 * time.Second)
	sess := *fx.h.v.session
	sess.CPTime = NewCPTime(time.Unix(fx.f.Context.CPNow+60, 0), fx.h.clock.Now()) // 40 s behind
	fx.h.v.SetSession(sess)
	if now, _ := fx.h.v.CPNow(); now.Before(time.Unix(fx.f.Context.CPNow+100, 0)) {
		t.Fatalf("CP time stepped back to %v", now)
	}
	if _, err := fx.h.v.VerifyConnection(fx.tok, ConnBinding{CID: fx.cid}); err == nil {
		t.Fatal("used permit accepted again after CP time stepped back")
	}
	// A forward step is taken as is.
	sess.CPTime = NewCPTime(time.Unix(fx.f.Context.CPNow+1000, 0), fx.h.clock.Now())
	fx.h.v.SetSession(sess)
	if now, _ := fx.h.v.CPNow(); !now.Equal(time.Unix(fx.f.Context.CPNow+1000, 0)) {
		t.Fatalf("forward step not taken: %v", now)
	}
}

// Review finding: Grant returns copies; a caller cannot change the lease.
func TestGrantIsACopy(t *testing.T) {
	fx := newFixture(t)
	l := fx.connect(t)
	g, _ := l.Grant()
	g.Scopes[0].Actions[0] = ActTerminalCreate
	g2, _ := l.Grant()
	if g2.Scopes[0].Actions[0] != ActTerminalAttach {
		t.Fatal("grant shares the lease's actions")
	}
}
