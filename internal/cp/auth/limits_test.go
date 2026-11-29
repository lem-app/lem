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

package auth_test

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/oidctest"
	"github.com/lem-app/lem/internal/cp/store"
)

// At most MaxLoginAttemptsPerNet live sign-in attempts per network.
func TestSignInAttemptCap(t *testing.T) {
	h := cptest.New(t)
	start := func(ip string) int {
		hdr := http.Header{"Sec-Fetch-Site": {"none"}, "X-Real-IP": {ip}}
		return h.Do(cptest.Request{Method: http.MethodGet, Path: "/auth/login?issuer=idp", Header: hdr}).Status
	}
	for i := 0; i < auth.MaxLoginAttemptsPerNet; i++ {
		if st := start("192.0.2.77"); st != http.StatusFound {
			t.Fatalf("attempt %d: %d", i+1, st)
		}
	}
	if st := start("192.0.2.77"); st != http.StatusTooManyRequests {
		t.Fatalf("attempt over the cap: %d", st)
	}
	if st := start("192.0.2.78"); st != http.StatusFound {
		t.Fatalf("another network: %d", st)
	}
	h.Clock.Advance(auth.LoginAttemptLifetime + time.Second)
	if st := start("192.0.2.77"); st != http.StatusFound {
		t.Fatalf("after the attempts expired: %d", st)
	}
}

// Names and emails from the provider are sanitised, not refused: C0, C1
// and bidi controls are stripped before storage (ADR-0002 App. B R2-2).
func TestProviderDisplayTextSanitised(t *testing.T) {
	h := cptest.New(t)
	h.IdP.Set(func(s *oidctest.Settings) {
		s.Mutate = func(_, c map[string]any) {
			c["name"] = "Ev\x1b[31mil\u202e\u0085 Name\u2066"
			c["email"] = "mal\x07lory@example.test"
		}
	})
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	_, _, id := b.Me()
	u, err := h.Core.DB.UserByID(t.Context(), id)
	if err != nil {
		t.Fatal(err)
	}
	if u.DisplayName != "Ev[31mil Name" || u.Email != "mallory@example.test" {
		t.Fatalf("stored %q %q", u.DisplayName, u.Email)
	}
}

// S5 (review sign-in-1): an email that sanitising changes is not the
// address the provider verified, so it is stored unverified, for an OIDC
// issuer and for GitHub; an untouched one stays verified.
func TestSanitisedEmailIsUnverified(t *testing.T) {
	h := cptest.New(t)
	h.IdP.Set(func(s *oidctest.Settings) {
		s.Mutate = func(_, c map[string]any) {
			if c["sub"] == cptest.Alice.Subject {
				c["email"] = "alice\u202e@example.test"
			}
		}
	})
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	_, _, id := b.Me()
	u, _ := h.Core.DB.UserByID(t.Context(), id)
	if u.Email != "alice@example.test" || u.EmailVerified {
		t.Fatalf("SECURE: OIDC: a sanitised email stayed verified: %q %v", u.Email, u.EmailVerified)
	}
	h.GitHub.AddUser(oidctest.GitHubUser{ID: 4242, Login: "zed", Emails: []oidctest.GitHubEmail{
		{Email: "zed\u2066@example.test", Primary: true, Verified: true}}})
	g := h.NewBrowser()
	g.Login("gh", "zed")
	_, _, gid := g.Me()
	gu, _ := h.Core.DB.UserByID(t.Context(), gid)
	if gu.Email != "zed@example.test" || gu.EmailVerified {
		t.Fatalf("SECURE: GitHub: a sanitised email stayed verified: %q %v", gu.Email, gu.EmailVerified)
	}
	// Control: Bob's plain address stays verified.
	bob := h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	_, _, bid := bob.Me()
	if bu, _ := h.Core.DB.UserByID(t.Context(), bid); !bu.EmailVerified {
		t.Fatal("an untouched verified email lost its verification")
	}
}

// email_verified must be the JSON boolean true; the string "true" is false.
func TestEmailVerifiedMustBeBoolean(t *testing.T) {
	h := cptest.New(t)
	h.IdP.Set(func(s *oidctest.Settings) {
		s.Mutate = func(_, c map[string]any) { c["email_verified"] = "true" }
	})
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	_, _, id := b.Me()
	u, err := h.Core.DB.UserByID(t.Context(), id)
	if err != nil || u.EmailVerified {
		t.Fatalf("email_verified %v %v", u.EmailVerified, err)
	}
}

// Expiry and disablement end sessions through the sweep, which tells the
// revocation listener (ADR-0002 §10).
func TestSweepEndsStaleSessions(t *testing.T) {
	var heard []string
	h := cptest.New(t, func(su *cptest.Setup) {
		su.Server.OnSessionRevoked = func(_ context.Context, s store.Session) { heard = append(heard, s.SID) }
	})
	idle := h.NewBrowser()
	idle.Login("idp", cptest.Alice.Subject)
	bob := h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	_, _, bobID := bob.Me()
	if n, err := h.Core.Auth.SweepSessions(t.Context()); err != nil || n != 0 {
		t.Fatalf("sweep of live sessions: %d %v", n, err)
	}
	if _, err := h.Core.DB.SQL().Exec(`UPDATE users SET status = 'disabled' WHERE id = ?`, bobID); err != nil {
		t.Fatal(err)
	}
	if n, err := h.Core.Auth.SweepSessions(t.Context()); err != nil || n != 1 || len(heard) != 1 {
		t.Fatalf("disabled user: %d %v %v", n, err, heard)
	}
	h.Clock.Advance(h.Core.Config.SessionIdle + time.Second)
	if n, err := h.Core.Auth.SweepSessions(t.Context()); err != nil || n != 1 || len(heard) != 2 {
		t.Fatalf("expired: %d %v %v", n, err, heard)
	}
	if n, _ := h.Core.Auth.SweepSessions(t.Context()); n != 0 {
		t.Fatal("a session ended twice")
	}
	evs, _ := h.Core.DB.AuditEvents(t.Context(), "session.revoked")
	if len(evs) != 2 || evs[0].Reason != "user_disabled" || evs[1].Reason != "expired" {
		t.Fatalf("audit %+v", evs)
	}
}
