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
	"crypto/sha256"
	"testing"
	"time"
)

// ADR-0017 R6: only a lease that grants now begins a restart: not one
// still in its handshake, not a revoked one, not one under a raised epoch,
// not a guest's whose share ended.
func TestRestartOnlyWhenTheLeaseGrants(t *testing.T) {
	fx := newFixture(t)
	l := fx.connect(t)
	if err := l.BeginRestart(); err == nil {
		t.Fatal("SECURE: a restart began before the connection was established")
	}
	fx.establish(t, l)
	if err := l.BeginRestart(); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name  string
		apply func(p *fakePolicy, jti string)
	}{
		{"permit id", func(p *fakePolicy, jti string) { p.revoke(0, jti) }},
		{"epoch", func(p *fakePolicy, _ string) { p.revoke(9) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fx := newFixture(t)
			l := fx.connect(t)
			fx.establish(t, l)
			g, _ := l.Grant()
			tc.apply(fx.h.policy, g.PermitID)
			if err := l.BeginRestart(); err == nil {
				t.Fatal("SECURE: a revoked lease began a restart")
			}
			if !isClosed(l.Done()) {
				t.Fatal("lease still open")
			}
		})
	}
	// A guest's lease whose share ended (removed, or past its not_after)
	// before any policy change was applied: the restart reads the share
	// itself.
	for _, tc := range []struct {
		name string
		end  func(g *guestFixture)
	}{
		{"share removed", func(g *guestFixture) { g.h.shares.remove(shareA) }},
		{"share expired", func(g *guestFixture) { g.setShare(RoleTerminalViewer, -time.Second) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := newGuestFixture(t)
			l := g.connectAs(t, g.claims())
			tc.end(g)
			if err := l.BeginRestart(); err == nil {
				t.Fatal("SECURE: a guest lease whose share ended began a restart")
			}
		})
	}
}

// ADR-0017 R3: a restart's answer must carry cnf, one per round; any other
// ends the connection.
func TestRestartAnswerMustBeCnf(t *testing.T) {
	fx := newFixture(t)
	l := fx.connect(t)
	fx.establish(t, l)
	if err := l.AcceptRestartAnswer(fx.sdpB); err == nil {
		t.Fatal("SECURE: a restart answer was taken with no restart begun")
	}
	if !isClosed(l.Done()) {
		t.Fatal("lease open after an unasked restart answer")
	}

	fx = newFixture(t)
	l = fx.connect(t)
	fx.establish(t, l)
	if err := l.BeginRestart(); err != nil {
		t.Fatal(err)
	}
	if err := l.AcceptRestartAnswer(answerSDP(sha256.Sum256([]byte("attacker")))); err == nil {
		t.Fatal("SECURE: a restart answer with another fingerprint was taken")
	}
	if !isClosed(l.Done()) {
		t.Fatal("lease open after a restart answer with another fingerprint")
	}

	fx = newFixture(t)
	l = fx.connect(t)
	fx.establish(t, l)
	if err := l.BeginRestart(); err != nil {
		t.Fatal(err)
	}
	if err := l.AcceptRestartAnswer(fx.sdpB); err != nil {
		t.Fatal(err)
	}
	if _, ok := l.Grant(); !ok {
		t.Fatal("the restarted lease grants nothing")
	}
	if err := l.AcceptRestartAnswer(fx.sdpB); err == nil {
		t.Fatal("SECURE: a second answer was taken in one restart round")
	}
	if !isClosed(l.Done()) {
		t.Fatal("lease open after a second restart answer")
	}
}

// ADR-0017 R3: after a restart the peer's certificate is still cnf.
func TestRestartCertificateMustBeCnf(t *testing.T) {
	fx := newFixture(t)
	l := fx.connect(t)
	fx.establish(t, l)
	if err := l.CheckRestartCertificate(testBrowserCert); err != nil {
		t.Fatal(err)
	}
	if err := l.CheckRestartCertificate([]byte("another certificate")); err == nil {
		t.Fatal("SECURE: another certificate passed after a restart")
	}
	if !isClosed(l.Done()) {
		t.Fatal("lease open after a certificate mismatch")
	}
}

// A restart extends nothing: the lease ends when it would have.
func TestRestartExtendsNothing(t *testing.T) {
	fx := newFixture(t)
	l := fx.connect(t)
	fx.establish(t, l)
	l.mu.Lock()
	until := l.until
	l.mu.Unlock()
	if err := l.BeginRestart(); err != nil {
		t.Fatal(err)
	}
	if err := l.AcceptRestartAnswer(fx.sdpB); err != nil {
		t.Fatal(err)
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.until != until {
		t.Fatalf("lease moved from %v to %v", until, l.until)
	}
}
