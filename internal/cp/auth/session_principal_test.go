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
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/cptest"
)

// SECURE: SessionPrincipal (ADR-0010 §18) is a user's own live session and
// nothing else: another user's session ID, an unknown one, an empty one,
// and a session signed out are ErrUnauthenticated; the user's live session
// is the principal Authenticate makes for its cookie.
func TestSessionPrincipal(t *testing.T) {
	h := cptest.New(t)
	alice, bob := h.NewBrowser(), h.NewBrowser()
	alice.Login("idp", cptest.Alice.Subject)
	bob.Login("idp", cptest.Bob.Subject)
	pa, pb := alice.Principal(), bob.Principal()
	ctx := t.Context()
	got, err := h.Core.Auth.SessionPrincipal(ctx, pa.Session.SID, pa.User.ID)
	if err != nil || !got.Authenticated() || got.User.ID != pa.User.ID || got.Tenant.ID != pa.Tenant.ID ||
		got.Session.SID != pa.Session.SID {
		t.Fatalf("Alice's live session: %+v %v", got, err)
	}
	for name, c := range map[string][2]string{
		"Bob's session as Alice": {pb.Session.SID, pa.User.ID},
		"an unknown session":     {"no-such-sid", pa.User.ID},
		"no session":             {"", pa.User.ID},
		"no user":                {pa.Session.SID, ""},
	} {
		if _, err := h.Core.Auth.SessionPrincipal(ctx, c[0], c[1]); !errors.Is(err, auth.ErrUnauthenticated) {
			t.Errorf("SECURE: %s: %v", name, err)
		}
	}
	if r := alice.Do(http.MethodPost, "/auth/logout-all", nil); r.Status != http.StatusNoContent {
		t.Fatalf("logout-all: %d %s", r.Status, r.Body)
	}
	if _, err := h.Core.Auth.SessionPrincipal(ctx, pa.Session.SID, pa.User.ID); !errors.Is(err, auth.ErrUnauthenticated) {
		t.Fatalf("SECURE: a signed-out session: %v", err)
	}
}

// S1 (review of #215). SECURE: SessionPrincipal's own checks, each alone:
// a user disabled with the session left live (status only, so that the
// session lookup cannot be what refuses), and a session past its idle
// expiry, and one in use past its absolute expiry, are ErrUnauthenticated.
// On the acceptance path the signer and authz check again; here nothing
// else does, so removing a check of SessionPrincipal's fails this test.
func TestSessionPrincipalRefusals(t *testing.T) {
	t.Run("disabled", func(t *testing.T) {
		h := cptest.New(t)
		b := h.NewBrowser()
		b.Login("idp", cptest.Alice.Subject)
		p := b.Principal()
		if _, err := h.Core.DB.SQL().Exec(`UPDATE users SET status = 'disabled' WHERE id = ?`, p.User.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := h.Core.Auth.SessionPrincipal(t.Context(), p.Session.SID, p.User.ID); !errors.Is(err, auth.ErrUnauthenticated) {
			t.Fatalf("SECURE: a disabled user's live session: %v", err)
		}
	})
	t.Run("idle", func(t *testing.T) {
		h := cptest.New(t, func(s *cptest.Setup) { s.Config.SessionIdle = 2 * time.Hour })
		b := h.NewBrowser()
		b.Login("idp", cptest.Alice.Subject)
		p := b.Principal()
		h.Clock.Advance(2*time.Hour + time.Minute)
		if _, err := h.Core.Auth.SessionPrincipal(t.Context(), p.Session.SID, p.User.ID); !errors.Is(err, auth.ErrUnauthenticated) {
			t.Fatalf("SECURE: a session past its idle expiry: %v", err)
		}
	})
	t.Run("absolute", func(t *testing.T) {
		h := cptest.New(t, func(s *cptest.Setup) {
			s.Config.SessionIdle, s.Config.SessionAbsolute = 2*time.Hour, 5*time.Hour
		})
		b := h.NewBrowser()
		b.Login("idp", cptest.Alice.Subject)
		p := b.Principal()
		for range 4 {
			h.Clock.Advance(time.Hour)
			if st, _, _ := b.Me(); st != http.StatusOK {
				t.Fatalf("precondition: the session in use: %d", st)
			}
		}
		if _, err := h.Core.Auth.SessionPrincipal(t.Context(), p.Session.SID, p.User.ID); err != nil {
			t.Fatalf("precondition: live at 4 h: %v", err)
		}
		h.Clock.Advance(time.Hour + time.Minute)
		if _, err := h.Core.Auth.SessionPrincipal(t.Context(), p.Session.SID, p.User.ID); !errors.Is(err, auth.ErrUnauthenticated) {
			t.Fatalf("SECURE: a session past its absolute expiry: %v", err)
		}
	})
}
