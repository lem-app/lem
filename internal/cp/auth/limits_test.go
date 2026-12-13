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

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/oidctest"
	"github.com/lem-app/lem/internal/cp/store"
)

// At most 20 live sign-in attempts per IPv4 address or IPv6 /64, each
// live for 10 minutes.
func TestSignInAttemptsCappedAtTwentyPerNetwork(t *testing.T) {
	h := cptest.New(t)
	start := func(ip string) int {
		hdr := http.Header{"Sec-Fetch-Site": {"none"}, "X-Real-IP": {ip}}
		return h.Do(cptest.Request{Method: http.MethodGet, Path: "/auth/login?issuer=idp", Header: hdr}).Status
	}
	fill := func(ips ...string) {
		t.Helper()
		for i := 0; i < 20; i++ {
			if st := start(ips[i%len(ips)]); st != http.StatusFound {
				t.Fatalf("attempt %d from %v: %d, want %d", i+1, ips, st, http.StatusFound)
			}
		}
	}
	fill("192.0.2.77")
	if st := start("192.0.2.77"); st != http.StatusTooManyRequests {
		t.Fatalf("attempt 21 from one address: %d, want %d", st, http.StatusTooManyRequests)
	}
	if st := start("192.0.2.78"); st != http.StatusFound {
		t.Fatalf("another IPv4 address: %d, want %d", st, http.StatusFound)
	}
	// Every address of an IPv6 /64 counts as one network.
	fill("2001:db8:1:2::1", "2001:db8:1:2:ffff::9")
	if st := start("2001:db8:1:2::77"); st != http.StatusTooManyRequests {
		t.Fatalf("attempt 21 from one /64: %d, want %d", st, http.StatusTooManyRequests)
	}
	if st := start("2001:db8:1:3::1"); st != http.StatusFound {
		t.Fatalf("another /64: %d, want %d", st, http.StatusFound)
	}
	h.Clock.Advance(10*time.Minute - time.Second)
	if st := start("192.0.2.77"); st != http.StatusTooManyRequests {
		t.Fatalf("a second before the attempts expire: %d, want %d", st, http.StatusTooManyRequests)
	}
	h.Clock.Advance(time.Second)
	if st := start("192.0.2.77"); st != http.StatusFound {
		t.Fatalf("10 minutes later, the attempts expired: %d, want %d", st, http.StatusFound)
	}
}

// Names and emails from the provider are sanitised, not refused: C0, C1
// and bidi controls are stripped before storage.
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

// An email that sanitising changes is not the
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
		t.Fatalf("OIDC: a sanitised email stayed verified: %q %v", u.Email, u.EmailVerified)
	}
	h.GitHub.AddUser(oidctest.GitHubUser{ID: 4242, Login: "zed", Emails: []oidctest.GitHubEmail{
		{Email: "zed\u2066@example.test", Primary: true, Verified: true}}})
	g := h.NewBrowser()
	g.Login("gh", "zed")
	_, _, gid := g.Me()
	gu, _ := h.Core.DB.UserByID(t.Context(), gid)
	if gu.Email != "zed@example.test" || gu.EmailVerified {
		t.Fatalf("GitHub: a sanitised email stayed verified: %q %v", gu.Email, gu.EmailVerified)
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
// revocation listener.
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
