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
	"crypto/rand"
	"encoding/json"
	"errors"
	"sync"
	"testing"
	"time"
)

// fakeShares is the engine's share list, in memory.
type fakeShares struct {
	mu sync.Mutex
	m  map[string]Share
}

func (s *fakeShares) Share(id string) (Share, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sh, ok := s.m[id]
	return sh, ok
}

func (s *fakeShares) put(sh Share) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.m[sh.ID] = sh
}

func (s *fakeShares) remove(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.m, id)
}

const (
	guestSub = "u_01JDX5Q0Z8K3M4N5P6R7S8T9GB"
	otherSub = "u_01JDX5Q0Z8K3M4N5P6R7S8T9QT"
	shareA   = "shr_01JDX5Q0Z8K3M4N5P6R7S8T9SA"
	trmB     = "trm_01JDX5Q0Z8K3M4N5P6R7S8T9VB"
)

// guestFixture is a test host holding a "Can view" share of the vectors'
// terminal for guestSub until cp_now + 100 s, and a second terminal.
type guestFixture struct {
	*fixture
	base ConnectionClaims
	key  ed25519.PrivateKey
	kid  string
	now  time.Time
	trm  Ref
}

func newGuestFixture(t *testing.T) *guestFixture {
	t.Helper()
	fx := newFixture(t)
	var base ConnectionClaims
	for _, c := range fx.f.Connection {
		if c.ID == "conn-ok" {
			if err := json.Unmarshal([]byte(c.Payload), &base); err != nil {
				t.Fatal(err)
			}
		}
	}
	g := &guestFixture{fixture: fx, base: base, key: ed25519.NewKeyFromSeed(unhex(t, fx.f.Keys.Anchor.Seed)),
		kid: fx.f.Keys.Anchor.Kid, now: time.Unix(fx.f.Context.CPNow, 0), trm: Ref{Kind: KindTerminal, ID: base.Resource}}
	fx.h.res[Ref{Kind: KindTerminal, ID: trmB}] = true
	g.setShare(RoleTerminalViewer, 100*time.Second)
	return g
}

func (g *guestFixture) setShare(role Role, life time.Duration) {
	g.h.shares.put(Share{ID: shareA, Subject: guestSub, Resource: g.trm, Role: role, NotAfter: g.now.Add(life)})
}

// claims is the share's guest permit: pv 2, grt, terminal.view.
func (g *guestFixture) claims() ConnectionClaims {
	c := g.base
	c.Subject, c.Version, c.Grant, c.Action = guestSub, PermitVersionGuest, shareA, ActTerminalView
	return c
}

// sign signs c as the CP's key would, with a fresh jti, but without the
// signer's own checks: an attacker's permit need not pass them.
func (g *guestFixture) sign(t *testing.T, c ConnectionClaims) []byte {
	t.Helper()
	jti := make([]byte, 16)
	_, _ = rand.Read(jti)
	c.PermitID = EncodeBase64URL(jti)
	c.PermitClaims.setTimes(g.now, ConnPermitLifetime)
	tok, err := signJWS(TypConnection, g.kid, g.key, c)
	if err != nil {
		t.Fatal(err)
	}
	return []byte(tok)
}

// verify signs c with a fresh cid and jti and verifies it.
func (g *guestFixture) verify(t *testing.T, c ConnectionClaims) (*ConnectionLease, error) {
	t.Helper()
	cid := make([]byte, 16)
	_, _ = rand.Read(cid)
	c.CID = EncodeBase64URL(cid)
	return g.h.v.VerifyConnection(g.sign(t, c), ConnBinding{CID: c.CID})
}

// connect verifies c and completes the handshake.
func (g *guestFixture) connectAs(t *testing.T, c ConnectionClaims) *ConnectionLease {
	t.Helper()
	l, err := g.verify(t, c)
	if err != nil {
		t.Fatal(err)
	}
	g.establish(t, l)
	return l
}

// A non-owner is admitted only through a share the engine holds,
// which admits exactly this subject, resource and action, now.
func TestGuestPermitNeedsAShare(t *testing.T) {
	g := newGuestFixture(t)
	l := g.connectAs(t, g.claims())
	gr, live := l.Grant()
	if !live || gr.Via != shareA || gr.Principal.Subject != guestSub {
		t.Fatalf("guest grant: %+v %v", gr, live)
	}
	if og, _ := g.connectAs(t, g.base).Grant(); og.Via != "" {
		t.Fatalf("owner grant via %q", og.Via)
	}
	for name, mut := range map[string]func(*ConnectionClaims){
		"no grt, pv 1":          func(c *ConnectionClaims) { c.Version, c.Grant, c.Action = PermitVersion, "", ActTerminalAttach },
		"no grt, pv 2":          func(c *ConnectionClaims) { c.Grant = "" },
		"grt in pv 1":           func(c *ConnectionClaims) { c.Version = PermitVersion },
		"grt on the owner":      func(c *ConnectionClaims) { c.Subject = g.base.Subject },
		"owner, pv 2, no grt":   func(c *ConnectionClaims) { c.Subject, c.Grant = g.base.Subject, "" },
		"another user's share":  func(c *ConnectionClaims) { c.Subject = otherSub },
		"another resource":      func(c *ConnectionClaims) { c.Resource = trmB },
		"view on an app":        func(c *ConnectionClaims) { c.Resource = "app_01JDX5Q0Z8K3M4N5P6R7S8T9VX" },
		"attach under a viewer": func(c *ConnectionClaims) { c.Action = ActTerminalAttach },
		"absent share":          func(c *ConnectionClaims) { c.Grant = "shr_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ" },
		"bad grt":               func(c *ConnectionClaims) { c.Grant = "shr_*" },
		"another tenant":        func(c *ConnectionClaims) { c.Tenant = "t_01JDX5Q0Z8K3M4N5P6R7S8T9XX" },
		"another issuer":        func(c *ConnectionClaims) { c.Issuer = "https://evil.example" },
		"pv 1 terminal.view":    func(c *ConnectionClaims) { c.Subject, c.Version, c.Grant = g.base.Subject, PermitVersion, "" },
	} {
		c := g.claims()
		mut(&c)
		if _, err := g.verify(t, c); err == nil {
			t.Errorf("%s: admitted", name)
		}
	}
	// An expired share admits no one, however fresh the permit.
	g.setShare(RoleTerminalViewer, 0)
	if _, err := g.verify(t, g.claims()); err == nil {
		t.Error("an expired share admitted its guest")
	}
}

// The signer mints no pv-1 terminal.view, no grt in pv 1, no guest
// permit without grt and no pv-2 operation permit; the parser refuses them
// whoever signed them.
func TestGuestClaimsValidated(t *testing.T) {
	g := newGuestFixture(t)
	if _, err := SignConnectionPermit(g.claims(), g.now, g.kid, g.key); err != nil {
		t.Fatalf("guest permit refused: %v", err)
	}
	for name, mut := range map[string]func(*ConnectionClaims){
		"pv 1 terminal.view": func(c *ConnectionClaims) { c.Version, c.Grant = PermitVersion, "" },
		"grt in pv 1":        func(c *ConnectionClaims) { c.Version, c.Action = PermitVersion, ActTerminalAttach },
		"pv 2 without grt":   func(c *ConnectionClaims) { c.Grant = "" },
		"grt not a share id": func(c *ConnectionClaims) { c.Grant = "trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW" },
		"view on an app":     func(c *ConnectionClaims) { c.Resource = "app_01JDX5Q0Z8K3M4N5P6R7S8T9VX" },
		"pv 3":               func(c *ConnectionClaims) { c.Version = 3 },
	} {
		c := g.claims()
		mut(&c)
		if _, err := SignConnectionPermit(c, g.now, g.kid, g.key); err == nil {
			t.Errorf("%s: minted", name)
		}
		if name == "view on an app" {
			continue // a scope rule: the verifier's, not the parser's (below)
		}
		c.PermitClaims.setTimes(g.now, ConnPermitLifetime)
		payload, _ := json.Marshal(c)
		if _, err := parseConnectionClaims(payload); err == nil {
			t.Errorf("%s: parsed", name)
		}
	}
	op := OperationClaims{PermitClaims: g.claims().PermitClaims, OpKey: "k1", RequestHash: EncodeBase64URL(make([]byte, 32))}
	op.Resource, op.Action = g.base.MachineID(), ActTerminalCreate
	if _, err := SignOperationPermit(op, g.now, g.kid, g.key); err == nil {
		t.Error("a pv-2 operation permit minted")
	}
}

// A guest's lease ends at the share's not_after, with no word from
// the control plane; at once when the share is removed; and at a shortened
// not_after once the verifier is told the shares changed.
func TestGuestLeaseEndsWithItsShare(t *testing.T) {
	g := newGuestFixture(t)
	l := g.connectAs(t, g.claims())
	g.h.clock.Advance(99 * time.Second)
	if _, live := l.Grant(); !live || isClosed(l.Done()) {
		t.Fatal("lease ended before not_after")
	}
	g.h.clock.Advance(time.Second)
	if !isClosed(l.Done()) {
		t.Fatal("guest lease outlived its share's not_after")
	}

	g = newGuestFixture(t)
	l = g.connectAs(t, g.claims())
	owner := g.connectAs(t, g.base)
	g.h.shares.remove(shareA)
	if _, live := l.Grant(); live {
		t.Fatal("Grant still live after the share was removed")
	}
	g.h.v.PolicyChanged()
	if !isClosed(l.Done()) {
		t.Fatal("guest lease survived its share's removal")
	}
	if isClosed(owner.Done()) {
		t.Fatal("the owner's lease ended with a share")
	}

	g = newGuestFixture(t)
	l = g.connectAs(t, g.claims())
	g.setShare(RoleTerminalViewer, 10*time.Second)
	g.h.v.PolicyChanged()
	g.h.clock.Advance(10 * time.Second)
	if !isClosed(l.Done()) {
		t.Fatal("guest lease outlived a shortened not_after")
	}

	// A share downgraded from "Can type" to "Can view" ends an attach lease.
	g = newGuestFixture(t)
	g.setShare(RoleTerminalTypist, time.Hour)
	c := g.claims()
	c.Action = ActTerminalAttach
	l = g.connectAs(t, c)
	g.setShare(RoleTerminalViewer, time.Hour)
	g.h.v.PolicyChanged()
	if !isClosed(l.Done()) {
		t.Fatal("an attach lease survived its share's downgrade to Can view")
	}
}

// A guest's lease ends 300 s after its last extension like the owner's,
// however long its share still runs: a control plane cut off from the
// engine cannot revoke the share, and the lease bounds that time.
func TestGuestLeaseEndsAt300sWithoutExtension(t *testing.T) {
	g := newGuestFixture(t)
	g.setShare(RoleTerminalViewer, time.Hour)
	l := g.connectAs(t, g.claims())
	g.h.clock.Advance(LeaseDuration - time.Second)
	if _, live := l.Grant(); !live {
		t.Fatalf("a guest lease ended before %v", LeaseDuration)
	}
	g.h.clock.Advance(time.Second)
	if !isClosed(l.Done()) {
		t.Fatalf("a guest lease with no extension outlived %v (its share runs an hour)", LeaseDuration)
	}
}

// A "Can type" share admits both its actions and nothing else.
func TestTypistShareAdmitsViewAndAttach(t *testing.T) {
	g := newGuestFixture(t)
	g.setShare(RoleTerminalTypist, time.Hour)
	for _, act := range []Action{ActTerminalView, ActTerminalAttach} {
		c := g.claims()
		c.Action = act
		if _, err := g.verify(t, c); err != nil {
			t.Errorf("%s: %v", act, err)
		}
	}
	c := g.claims()
	c.Action, c.Resource = ActAppOpen, "app_01JDX5Q0Z8K3M4N5P6R7S8T9VX"
	if _, err := g.verify(t, c); err == nil {
		t.Error("a terminal share admitted app.open")
	}
}

// A session that did not negotiate sharing's
// version admits no guest permit and no share.grant, and ends the guest
// leases admitted before it; the owner's are unchanged.
func TestSharingDarkOnVersionOne(t *testing.T) {
	g := newGuestFixture(t)
	l := g.connectAs(t, g.claims())
	owner := g.connectAs(t, g.base)
	g.h.v.mu.Lock()
	s := *g.h.v.session
	g.h.v.mu.Unlock()
	s.Sharing = false
	g.h.v.SetSession(s)
	g.h.v.PolicyChanged()
	if !isClosed(l.Done()) {
		t.Fatal("a guest lease survived a session without sharing")
	}
	if isClosed(owner.Done()) {
		t.Fatal("the owner's lease ended with the version")
	}
	if _, err := g.verify(t, g.claims()); err == nil {
		t.Fatal("a guest permit admitted on a session without sharing")
	}
	op := OperationClaims{PermitClaims: g.base.PermitClaims, OpKey: "k1"}
	op.Resource, op.Action = g.trm.ID, ActShareGrant
	doc := []byte(`{"key":"k1","kind":"share.grant","target":{"kind":"terminal","id":"` + g.trm.ID + `"},"args":{}}`)
	h := RequestHash(doc)
	op.RequestHash = EncodeBase64URL(h[:])
	jti := make([]byte, 16)
	_, _ = rand.Read(jti)
	op.PermitID = EncodeBase64URL(jti)
	op.PermitClaims.setTimes(g.now, OpPermitLifetime)
	tok, err := signJWS(TypOperation, g.kid, g.key, op)
	if err != nil {
		t.Fatal(err)
	}
	_, err = g.h.v.VerifyOperationRequest([]byte(tok), doc)
	var re *RejectError
	if !errors.As(err, &re) || re.Reason != ReasonScope {
		t.Fatalf("share.grant on a session without sharing: %v", err)
	}
	s.Sharing = true
	g.h.v.SetSession(s)
	jti2 := make([]byte, 16)
	_, _ = rand.Read(jti2)
	op.PermitID = EncodeBase64URL(jti2)
	tok, _ = signJWS(TypOperation, g.kid, g.key, op)
	if _, err := g.h.v.VerifyOperationRequest([]byte(tok), doc); errors.As(err, &re) && re.Reason == ReasonScope {
		t.Fatalf("share.grant refused on a sharing session: %v", err)
	}
}

// sharing an app needs a session at
// control version 4. Below it the engine admits no guest permit for an app
// and no share.grant on an app, and ends the app guest leases admitted
// before; terminal sharing and the owner's own app connections are
// unchanged.
func TestAppSharingNeedsVersion4(t *testing.T) {
	g := newGuestFixture(t)
	var app Ref
	for _, c := range g.f.Connection {
		if c.ID == "conn-ok-app" {
			var cl ConnectionClaims
			if err := json.Unmarshal([]byte(c.Payload), &cl); err != nil {
				t.Fatal(err)
			}
			app = Ref{Kind: KindApp, ID: cl.Resource}
		}
	}
	if app.ID == "" || !g.h.res[app] {
		t.Fatal("no app in the permit vectors' context")
	}
	const shareApp = "shr_01JDX5Q0Z8K3M4N5P6R7S8T9AP"
	g.h.shares.put(Share{ID: shareApp, Subject: guestSub, Resource: app, Role: RoleAppUser, NotAfter: g.now.Add(100 * time.Second)})
	appGuest := g.base
	appGuest.Subject, appGuest.Version, appGuest.Grant, appGuest.Action, appGuest.Resource = guestSub, PermitVersionGuest, shareApp, ActAppOpen, app.ID
	appOwner := g.base
	appOwner.Action, appOwner.Resource = ActAppOpen, app.ID

	guestLease := g.connectAs(t, appGuest) // the session is at 4
	termLease := g.connectAs(t, g.claims())
	ownerLease := g.connectAs(t, appOwner)

	grant := func(res Ref) error {
		t.Helper()
		op := OperationClaims{PermitClaims: g.base.PermitClaims, OpKey: "k1"}
		op.Resource, op.Action = res.ID, ActShareGrant
		doc := []byte(`{"key":"k1","kind":"share.grant","target":{"kind":"` + string(res.Kind) + `","id":"` + res.ID + `"},"args":{}}`)
		h := RequestHash(doc)
		op.RequestHash = EncodeBase64URL(h[:])
		jti := make([]byte, 16)
		_, _ = rand.Read(jti)
		op.PermitID = EncodeBase64URL(jti)
		op.PermitClaims.setTimes(g.now, OpPermitLifetime)
		tok, err := signJWS(TypOperation, g.kid, g.key, op)
		if err != nil {
			t.Fatal(err)
		}
		_, err = g.h.v.VerifyOperationRequest([]byte(tok), doc)
		return err
	}
	var re *RejectError
	if err := grant(app); errors.As(err, &re) && re.Reason == ReasonScope {
		t.Fatalf("an app share.grant refused on a version 4 session: %v", err)
	}

	// The same machine's next session is at 3 (an older CP, or one that
	// chose 3).
	g.h.v.mu.Lock()
	s := *g.h.v.session
	g.h.v.mu.Unlock()
	s.AppSharing = false
	g.h.v.SetSession(s)
	g.h.v.PolicyChanged()
	if !isClosed(guestLease.Done()) {
		t.Fatal("an app guest lease survived a session below 4")
	}
	if isClosed(termLease.Done()) || isClosed(ownerLease.Done()) {
		t.Fatal("a terminal guest's or the owner's lease ended with app sharing")
	}
	_, err := g.verify(t, appGuest)
	if !errors.As(err, &re) || re.Reason != ReasonPrincipal {
		t.Fatalf("an app guest permit on a session below 4: %v", err)
	}
	// Item 9 refuses it itself, before a lease exists: the check after
	// registration (shareLive) is the second line, not the only one.
	below := &Session{Sharing: true, Discovery: true}
	appScope := Scope{Resource: app, Actions: []Action{ActAppOpen}}
	if rerr := g.h.v.checkConnPrincipal(appGuest, appScope, g.now, below); rerr == nil || rerr.Reason != ReasonPrincipal {
		t.Fatalf("item 9 admitted an app guest permit below 4: %v", rerr)
	}
	below.AppSharing = true
	if rerr := g.h.v.checkConnPrincipal(appGuest, appScope, g.now, below); rerr != nil {
		t.Fatalf("item 9 refused an app guest permit at 4: %v", rerr)
	}
	if err := grant(app); !errors.As(err, &re) || re.Reason != ReasonScope {
		t.Fatalf("an app share.grant on a session below 4: %v", err)
	}
	if err := grant(g.trm); errors.As(err, &re) && re.Reason == ReasonScope {
		t.Fatalf("a terminal share.grant refused below 4: %v", err)
	}
	if _, err := g.verify(t, g.claims()); err != nil {
		t.Fatalf("a terminal guest refused below 4: %v", err)
	}
	if _, err := g.verify(t, appOwner); err != nil {
		t.Fatalf("the owner's own app connection refused below 4: %v", err)
	}
}
