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
	"encoding/json"
	"errors"
	"fmt"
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

// establish completes the handshake: the answer with cnf, then the
// certificate cnf names.
func (fx *fixture) establish(t *testing.T, l *ConnectionLease) {
	t.Helper()
	if err := l.AcceptAnswer(fx.sdpB); err != nil {
		t.Fatal(err)
	}
	if err := l.CheckPeerCertificate(testBrowserCert); err != nil {
		t.Fatal(err)
	}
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

// A kid from a previous control session's anchor set is refused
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

// The lease ends 300 s after the request on the monotonic clock,
// unless extended; each extension restarts the 300 s.
func TestLeaseExpiryAndExtension(t *testing.T) {
	fx := newFixture(t)
	l := fx.connect(t)
	fx.establish(t, l)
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

// A lease runs on the engine's monotonic clock alone: a new session whose
// server_time is an hour ahead or behind neither ends it early nor
// lengthens it.
func TestLeaseIgnoresServerTime(t *testing.T) {
	for _, skew := range []time.Duration{time.Hour, -time.Hour} {
		fx := newFixture(t)
		l := fx.connect(t)
		fx.establish(t, l)
		fx.h.clock.Advance(100 * time.Second)
		sess := *fx.h.v.session
		sess.CPTime = NewCPTime(time.Unix(fx.f.Context.CPNow, 0).Add(100*time.Second+skew), fx.h.clock.Now())
		fx.h.v.SetSession(sess)
		fx.h.v.PolicyChanged()
		if _, ok := l.Grant(); !ok {
			t.Fatalf("server_time %v off: the lease ended 100 s after the request, want it live until %v", skew, LeaseDuration)
		}
		fx.h.clock.Advance(LeaseDuration - 100*time.Second - time.Second)
		if _, ok := l.Grant(); !ok {
			t.Fatalf("server_time %v off: the lease ended 1 s before %v on the engine's clock", skew, LeaseDuration)
		}
		fx.h.clock.Advance(time.Second)
		if !isClosed(l.Done()) {
			t.Fatalf("server_time %v off: the lease outlived %v on the engine's clock", skew, LeaseDuration)
		}
	}
}

// An answer after the 30 s handshake deadline is rejected, and the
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

	// Answered in time, but the certificate check never happened: the
	// deadline still closes it.
	fx2 := newFixture(t)
	l2 := fx2.connect(t)
	if err := l2.AcceptAnswer(fx2.sdpB); err != nil {
		t.Fatal(err)
	}
	fx2.h.clock.Advance(HandshakeDeadline)
	if !isClosed(l2.Done()) {
		t.Fatal("answered but unestablished lease survived the handshake deadline")
	}
}

// An answer whose fp_B is not the permit's cnf is refused before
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

// A revoke arriving between request and answer means the connection
// is never established.
func TestRevokeBetweenRequestAndAnswer(t *testing.T) {
	fx := newFixture(t)
	l := fx.connect(t)
	fx.h.policy.revoke(0, l.grant.PermitID)
	if err := l.AcceptAnswer(fx.sdpB); err == nil {
		t.Fatal("answer accepted after revocation")
	}
}

// policy.revoke closes a live lease (by jti, and by raised epoch) as
// soon as the engine reports the change.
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
			fx.establish(t, l)
			g, _ := l.Grant()
			tc.apply(fx.h.policy, g.PermitID)
			fx.h.v.PolicyChanged()
			if !isClosed(l.Done()) {
				t.Fatal("lease still open")
			}
		})
	}
}

// After DTLS, the certificate actually presented must hash to cnf.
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
	prune(fx)
	fx.h.v.mu.Lock()
	n = len(fx.h.v.used)
	fx.h.v.mu.Unlock()
	if n != 0 {
		t.Fatalf("%d cache entries after the horizon", n)
	}
}

// Permit times are judged in CP time derived from the monotonic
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

// The effective transport is relay if either side says so.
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

// CP side: the signer refuses to mint what the host would reject.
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
	now := time.Unix(1795800000, 0)
	if _, err := SignConnectionPermit(base, now, "k", key); err != nil {
		t.Fatalf("valid claims refused: %v", err)
	}
	for name, mut := range map[string]func(*ConnectionClaims){
		"wildcard":      func(c *ConnectionClaims) { c.Resource = "trm_*" },
		"prefix":        func(c *ConnectionClaims) { c.Resource = "trm_01JDX" },
		"machine scope": func(c *ConnectionClaims) { c.Resource, c.Action = "m_1", ActTerminalCreate },
		"kind mismatch": func(c *ConnectionClaims) { c.Action = ActAppOpen },
		"transport":     func(c *ConnectionClaims) { c.Transport = "direct" },
		"cnf":           func(c *ConnectionClaims) { c.Confirmation.X5tS256 = "" },
		"pv":            func(c *ConnectionClaims) { c.Version = 2 },
		"mkv":           func(c *ConnectionClaims) { c.KeyVersion = 0 },
		"iss":           func(c *ConnectionClaims) { c.Issuer = "https://app.lem.example/" },
	} {
		c := base
		mut(&c)
		if _, err := SignConnectionPermit(c, now, "k", key); err == nil {
			t.Errorf("%s: minted", name)
		}
	}
	if _, err := SignConnectionPermit(base, now, "bad kid", key); err == nil {
		t.Error("bad kid minted")
	}
	op := OperationClaims{PermitClaims: base.PermitClaims, OpKey: "k1", RequestHash: EncodeBase64URL(make([]byte, 32))}
	op.Resource, op.Action = "m_1", ActTerminalCreate
	if _, err := SignOperationPermit(op, now, "k", key); err != nil {
		t.Fatalf("valid op refused: %v", err)
	}
}

// The signer sets iat = nbf = now and exp = now + the permit lifetime,
// whatever the caller put in the claims.
func TestSignerSetsTimes(t *testing.T) {
	key := ed25519.NewKeyFromSeed(make([]byte, 32))
	fx := newFixture(t)
	var claims ConnectionClaims
	for _, c := range fx.f.Connection {
		if c.ID == "conn-ok" {
			if err := json.Unmarshal([]byte(c.Payload), &claims); err != nil {
				t.Fatal(err)
			}
		}
	}
	claims.IssuedAt, claims.NotBefore, claims.Expires = 1, 1, 121
	now := time.Unix(1795800000, 0)
	for _, tc := range []struct {
		name string
		sign func() (string, error)
		life int64
	}{
		{"connection", func() (string, error) { return SignConnectionPermit(claims, now, "k", key) }, 60},
		{"operation", func() (string, error) {
			op := OperationClaims{PermitClaims: claims.PermitClaims, OpKey: "k1", RequestHash: EncodeBase64URL(make([]byte, 32))}
			op.Resource, op.Action = claims.MachineID(), ActTerminalCreate
			return SignOperationPermit(op, now, "k", key)
		}, 60},
	} {
		tok, err := tc.sign()
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		payload, err := DecodeBase64URL(strings.Split(tok, ".")[1])
		if err != nil {
			t.Fatal(err)
		}
		var got PermitClaims
		if err := json.Unmarshal(payload, &got); err != nil {
			t.Fatal(err)
		}
		if got.IssuedAt != now.Unix() || got.NotBefore != now.Unix() || got.Expires != now.Unix()+tc.life {
			t.Errorf("%s: iat %d nbf %d exp %d", tc.name, got.IssuedAt, got.NotBefore, got.Expires)
		}
	}
}

func TestHumanFingerprintLength(t *testing.T) {
	if _, err := HumanFingerprint(make([]byte, 31)); err == nil {
		t.Fatal("31-byte key accepted")
	}
}

// exp - iat near 2^53 must not overflow the lifetime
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

// A revoke persisted mid-verification, which PolicyChanged's snapshot would
// miss, still stops the connection before any PeerConnection exists.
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

// A session replaced while a permit is being verified does not let the old
// session's kid through.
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

// prune runs the cache's pruning at the current monotonic reading.
func prune(fx *fixture) {
	fx.h.v.isUsed(fx.h.clock.Now(), time.Time{}, nil)
}

func cacheLen(fx *fixture) int {
	fx.h.v.mu.Lock()
	defer fx.h.v.mu.Unlock()
	return len(fx.h.v.used)
}

// The traded case: the entry is pruned on its monotonic deadline, then CP time
// re-anchors 61 s back, more than the tolerance. That is a CP clock regression:
// SetSession reports it and lowers the watermark, so this used, pruned permit
// is accepted again until its exp + 30 s in corrected time. Delivering it again
// takes the control channel, i.e. a CP-equivalent.
func TestRegressionReopensPrunedPermit(t *testing.T) {
	fx := newFixture(t) // conn-ok: exp = cp_now + 50, horizon cp_now + 80
	fx.connect(t)
	fx.h.clock.Advance(81 * time.Second)
	prune(fx)
	if cacheLen(fx) != 0 {
		t.Fatal("entry not pruned at its monotonic deadline")
	}
	sess := *fx.h.v.session
	sess.CPTime = NewCPTime(time.Unix(fx.f.Context.CPNow+20, 0), fx.h.clock.Now())
	if r := fx.h.v.SetSession(sess); r != 61*time.Second {
		t.Fatalf("regression reported as %v, want 61s", r)
	}
	if _, err := fx.h.v.VerifyConnection(fx.tok, ConnBinding{CID: fx.cid}); err != nil {
		t.Fatalf("the traded case should be accepted: %v", err)
	}
}

// Within the tolerance a backward re-anchor is not a regression: nothing
// is reported and the watermark still refuses the pruned permit.
func TestSmallBackwardStepKeepsWatermark(t *testing.T) {
	fx := newFixture(t)
	fx.connect(t)
	fx.h.clock.Advance(81 * time.Second)
	prune(fx)
	sess := *fx.h.v.session
	sess.CPTime = NewCPTime(time.Unix(fx.f.Context.CPNow+61, 0), fx.h.clock.Now()) // 20 s back
	if r := fx.h.v.SetSession(sess); r != 0 {
		t.Fatalf("a 20 s step reported as a regression: %v", r)
	}
	if _, err := fx.h.v.VerifyConnection(fx.tok, ConnBinding{CID: fx.cid}); reasonOf(err) != string(ReasonReplay) {
		t.Fatalf("used permit after a small backward step: %v", err)
	}
}

// A CP clock ahead by delta, one permit used,
// the clock corrected. Fresh permits must be accepted at once and stay
// accepted, with no explicit pruning anywhere (pruning is lazy, which is
// what hid the lockout before):
//
//	case 1: the used entry is due but unpruned when the correction arrives;
//	case 2: the used entry is still inside its monotonic window at the
//	        correction, and is pruned 90 s later.
//
// In case 2 the used permit, not yet pruned, is still refused after the
// regression.
func TestNoLockoutAfterClockCorrection(t *testing.T) {
	for _, delta := range []int64{35, 3600, 365 * 24 * 3600} {
		for _, tc := range []struct {
			name          string
			before, after time.Duration
		}{
			{"due at correction", 100 * time.Second, 0},
			{"pruned after correction", 10 * time.Second, 90 * time.Second},
		} {
			t.Run(fmt.Sprintf("%ds/%s", delta, tc.name), func(t *testing.T) {
				fx := newFixture(t)
				key := ed25519.NewKeyFromSeed(unhex(t, fx.f.Keys.Anchor.Seed))
				var claims ConnectionClaims
				for _, c := range fx.f.Connection {
					if c.ID == "conn-ok" {
						if err := json.Unmarshal([]byte(c.Payload), &claims); err != nil {
							t.Fatal(err)
						}
					}
				}
				mint := func(n byte, at int64) ([]byte, string) {
					c := claims
					id := make([]byte, 16)
					id[0] = n
					c.PermitID = EncodeBase64URL(id)
					id[1] = 1
					c.CID = EncodeBase64URL(id)
					tok, err := SignConnectionPermit(c, time.Unix(at, 0), fx.f.Keys.Anchor.Kid, key)
					if err != nil {
						t.Fatal(err)
					}
					return []byte(tok), c.CID
				}
				base := fx.f.Context.CPNow
				sess := *fx.h.v.session
				sess.CPTime = NewCPTime(time.Unix(base+delta, 0), fx.h.clock.Now())
				fx.h.v.SetSession(sess)
				used, usedCID := mint(1, base+delta)
				if _, err := fx.h.v.VerifyConnection(used, ConnBinding{CID: usedCID}); err != nil {
					t.Fatal(err)
				}
				fx.h.clock.Advance(tc.before)
				now := base + int64(tc.before/time.Second)
				sess.CPTime = NewCPTime(time.Unix(now, 0), fx.h.clock.Now())
				if r := fx.h.v.SetSession(sess); r < time.Duration(delta-60)*time.Second {
					t.Fatalf("regression %v not reported", r)
				}
				tok, cid := mint(2, now)
				if _, err := fx.h.v.VerifyConnection(tok, ConnBinding{CID: cid}); err != nil {
					t.Fatalf("fresh permit right after the correction: %v", err)
				}
				if tc.after > 0 {
					// Refused: by replay when it is still time-valid (a step
					// just past the tolerance), by time when its nbf now lies
					// in the corrected future.
					want := string(ReasonTime)
					if delta <= 40 {
						want = string(ReasonReplay)
					}
					if _, err := fx.h.v.VerifyConnection(used, ConnBinding{CID: usedCID}); reasonOf(err) != want {
						t.Fatalf("a used, not yet pruned permit after the regression: %v, want %s", err, want)
					}
					fx.h.clock.Advance(tc.after)
					now += int64(tc.after / time.Second)
					tok, cid := mint(3, now)
					if _, err := fx.h.v.VerifyConnection(tok, ConnBinding{CID: cid}); err != nil {
						t.Fatalf("fresh permit after the old entry was pruned: %v", err)
					}
				}
			})
		}
	}
}

// CP time 20 s ahead at first use makes the monotonic
// deadline 20 s early; the entry is pruned early, then the next session
// brings true CP time back. The watermark refuses the replay.
func TestReplayAfterAheadThenCorrected(t *testing.T) {
	fx := newFixture(t)
	sess := *fx.h.v.session
	sess.CPTime = NewCPTime(time.Unix(fx.f.Context.CPNow+20, 0), 0)
	fx.h.v.SetSession(sess)
	fx.connect(t)
	fx.h.clock.Advance(61 * time.Second)
	prune(fx)
	sess.CPTime = NewCPTime(time.Unix(fx.f.Context.CPNow+61, 0), fx.h.clock.Now())
	fx.h.v.SetSession(sess)
	if _, err := fx.h.v.VerifyConnection(fx.tok, ConnBinding{CID: fx.cid}); reasonOf(err) != string(ReasonReplay) {
		t.Fatalf("used permit after an early prune and a corrected clock: %v", err)
	}
}

// Pruning must not follow CP time, and a regression keeps every not-yet-pruned
// entry. A session far ahead (as if a glitch) must not prune an entry whose
// monotonic deadline has not passed; after the correction (a regression) the
// used permit is still refused.
func TestReplayAfterForwardGlitchThenCorrected(t *testing.T) {
	fx := newFixture(t)
	fx.connect(t)
	fx.h.clock.Advance(time.Second)
	sess := *fx.h.v.session
	sess.CPTime = NewCPTime(time.Unix(fx.f.Context.CPNow+1000, 0), fx.h.clock.Now())
	fx.h.v.SetSession(sess)
	prune(fx)
	if cacheLen(fx) != 2 {
		t.Fatal("a CP-time glitch pruned the replay cache")
	}
	sess.CPTime = NewCPTime(time.Unix(fx.f.Context.CPNow+1, 0), fx.h.clock.Now())
	fx.h.v.SetSession(sess)
	if _, err := fx.h.v.VerifyConnection(fx.tok, ConnBinding{CID: fx.cid}); reasonOf(err) != string(ReasonReplay) {
		t.Fatalf("used permit after a forward glitch: %v", err)
	}
}

// The watermark does not cost availability: after pruning, a fresh permit
// (later exp) is accepted.
func TestFreshPermitAfterPrune(t *testing.T) {
	f := loadPermits(t)
	h := newTestHost(t, f)
	var first, later permitCase
	for _, c := range f.Connection {
		switch c.ID {
		case "conn-ok-exp-minus-29": // exp = cp_now - 29
			first = c
		case "conn-ok":
			later = c
		}
	}
	if _, err := h.v.VerifyConnection([]byte(first.Token), ConnBinding{CID: first.CID}); err != nil {
		t.Fatal(err)
	}
	h.clock.Advance(2 * time.Second) // past first's horizon (cp_now + 1)
	h.v.isUsed(h.clock.Now(), time.Time{}, nil)
	h.v.mu.Lock()
	mark := h.v.pruneMark
	h.v.mu.Unlock()
	if !mark.Equal(time.Unix(f.Context.CPNow+1, 0)) {
		t.Fatalf("prune watermark %v", mark)
	}
	// Different jti and cid would be needed for a true second permit; the
	// vectors' conn-ok shares cid with conn-ok-exp-minus-29, so use a fresh host
	// with the watermark carried over.
	h2 := newTestHost(t, f)
	h2.v.pruneMark = mark
	if _, err := h2.v.VerifyConnection([]byte(later.Token), ConnBinding{CID: later.CID}); err != nil {
		t.Fatalf("fresh permit refused after prune: %v", err)
	}
}

// One session with server_time an hour ahead,
// then a correct one. CP time follows the correct session and a fresh
// permit is accepted.
func TestCPTimeReanchorsAfterBadServerTime(t *testing.T) {
	fx := newFixture(t)
	sess := *fx.h.v.session
	sess.CPTime = NewCPTime(time.Unix(fx.f.Context.CPNow+3600, 0), 0)
	fx.h.v.SetSession(sess)
	sess.CPTime = NewCPTime(time.Unix(fx.f.Context.CPNow, 0), 0)
	fx.h.v.SetSession(sess)
	if _, err := fx.h.v.VerifyConnection(fx.tok, ConnBinding{CID: fx.cid}); err != nil {
		t.Fatalf("fresh permit after a corrected server_time: %v", err)
	}
}

// Grant returns copies; a caller cannot change the lease.
func TestGrantIsACopy(t *testing.T) {
	fx := newFixture(t)
	l := fx.connect(t)
	fx.establish(t, l)
	g, _ := l.Grant()
	g.Scopes[0].Actions[0] = ActTerminalCreate
	g2, _ := l.Grant()
	if g2.Scopes[0].Actions[0] != ActTerminalAttach {
		t.Fatal("grant shares the lease's actions")
	}
}

// A lease grants nothing until the post-DTLS certificate check has
// passed, so a caller holding only the Lease interface cannot skip it.
func TestGrantRequiresCertificateCheck(t *testing.T) {
	fx := newFixture(t)
	var v Verifier = fx.h.v
	lease, err := v.ForConnection(fx.tok, ConnBinding{CID: fx.cid})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := lease.Grant(); ok {
		t.Fatal("grants while pending")
	}
	l := lease.(*ConnectionLease)
	if err := l.AcceptAnswer(fx.sdpB); err != nil {
		t.Fatal(err)
	}
	fx.h.clock.Advance(10 * time.Second)
	if _, ok := lease.Grant(); ok {
		t.Fatal("grants after the answer, before the certificate check")
	}
	if err := l.CheckPeerCertificate(testBrowserCert); err != nil {
		t.Fatal(err)
	}
	if _, ok := lease.Grant(); !ok {
		t.Fatal("no grant after the certificate check")
	}
	// Established, the lease outlives the handshake deadline.
	fx.h.clock.Advance(HandshakeDeadline)
	if _, ok := lease.Grant(); !ok {
		t.Fatal("established lease closed at the handshake deadline")
	}
}

// The certificate check fails on a revoked lease.
func TestCheckPeerCertificateOnRevokedLease(t *testing.T) {
	fx := newFixture(t)
	l := fx.connect(t)
	if err := l.AcceptAnswer(fx.sdpB); err != nil {
		t.Fatal(err)
	}
	fx.h.policy.revoke(0, l.grant.PermitID)
	if err := l.CheckPeerCertificate(testBrowserCert); err == nil {
		t.Fatal("certificate check passed on a revoked lease")
	}
	if _, ok := l.Grant(); ok {
		t.Fatal("revoked lease grants")
	}
}

// A session replaced while an operation permit is being
// verified rejects it, as for connections.
func TestForOperationSessionChange(t *testing.T) {
	f := loadPermits(t)
	var c permitCase
	for _, x := range f.Operation {
		if x.ID == "op-ok-terminal-stop" {
			c = x
		}
	}
	other := ed25519.NewKeyFromSeed(make([]byte, 32))
	set, err := NewAnchorSet(map[string][]byte{"cp-next": other.Public().(ed25519.PublicKey)})
	if err != nil {
		t.Fatal(err)
	}
	h := newTestHost(t, f)
	cfg := h.v.cfg
	var v *PermitVerifier
	cfg.Resources = func(Ref) bool {
		v.SetSession(Session{Anchors: set, CPTime: NewCPTime(time.Unix(f.Context.CPNow, 0), 0)})
		return true
	}
	if v, err = NewPermitVerifier(cfg); err != nil {
		t.Fatal(err)
	}
	v.SetSession(*h.v.session)
	var rh [32]byte
	copy(rh[:], unhex(t, c.ReqHash))
	if _, err := v.ForOperation([]byte(c.Token), c.OpKey, rh); reasonOf(err) != string(ReasonHeader) {
		t.Fatalf("got %v", err)
	}
}

// Admitting a key needs prime order; a mixed-order anchor is refused.
func TestAnchorSetRefusesMixedOrderKey(t *testing.T) {
	f := loadIdentity(t)
	for _, c := range f.EnrollmentKey {
		if c.ID != "enroll-mixed-order" {
			continue
		}
		if _, err := NewAnchorSet(map[string][]byte{"k": unhex(t, c.Pub)}); err == nil {
			t.Fatal("mixed-order anchor accepted")
		}
		return
	}
	t.Fatal("no enroll-mixed-order vector")
}

// Error() names the reason only; Detail stays for the local journal.
func TestRejectErrorHidesDetail(t *testing.T) {
	fx := newFixture(t)
	_, err := fx.h.v.VerifyConnection(fx.tok, ConnBinding{CID: "other"})
	var re *RejectError
	if !errors.As(err, &re) || re.Detail == "" {
		t.Fatalf("got %v", err)
	}
	if err.Error() != "permit rejected: binding" || strings.Contains(err.Error(), re.Detail) {
		t.Fatalf("Error() leaks detail: %q", err.Error())
	}
}
