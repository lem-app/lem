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

package server_test

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/oidctest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Re-authentication before approving or replacing a machine: the
// session's last successful callback must be under 10 minutes
// old; the provider's auth_time is display and audit only.

// noLookup skips the code lookup: the freshness check comes first, so an
// approval refused for it never reaches the code (which may have expired).
var noLookup = map[string]string{"enrollment_id": "enr_00000000000000000000000000"}

func meOf(t *testing.T, b *cptest.Browser) wire.MeResponse {
	t.Helper()
	return cptest.Body[wire.MeResponse](t, b.Do(http.MethodGet, "/v1/me", nil), "me.response")
}

func reauthRequired(t *testing.T, what string, resp *cptest.Response) {
	t.Helper()
	if resp.Status != http.StatusUnauthorized || resp.Error() != "reauth_required" {
		t.Fatalf("%s: %d %s, want 401 reauth_required", what, resp.Status, resp.Body)
	}
}

// By default the window is 10 minutes: a sign-in exactly 10 minutes old
// still approves and replaces a machine, one a second older does neither.
func TestApprovingAMachineNeedsASignInWithinTenMinutes(t *testing.T) {
	t.Run("10 minutes", func(t *testing.T) {
		h := cptest.New(t)
		b, tenant, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		c := cptest.Enroll(t, b, h.NewEngine("192.0.2.64"), nil)
		h.Clock.Advance(b.Principal().Session.LastAuthAt.Add(10 * time.Minute).Sub(h.Clock.Now()))
		s := h.NewEngine("192.0.2.65").Start()
		if resp := b.Approve(s.UserCode, tenant, map[string]string{"replaces_machine_id": c.MachineID}); resp.Status != http.StatusNoContent {
			t.Fatalf("replace 10 minutes after the sign-in: %d %s, want 204", resp.Status, resp.Body)
		}
	})
	t.Run("10 minutes and a second", func(t *testing.T) {
		h := cptest.New(t)
		b, tenant, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		c := cptest.Enroll(t, b, h.NewEngine("192.0.2.66"), nil)
		h.Clock.Advance(b.Principal().Session.LastAuthAt.Add(10*time.Minute + time.Second).Sub(h.Clock.Now()))
		reauthRequired(t, "approve 10 minutes and a second after the sign-in", b.Approve("BCDFGHJK", tenant, noLookup))
		extra := map[string]string{"replaces_machine_id": c.MachineID, "enrollment_id": noLookup["enrollment_id"]}
		reauthRequired(t, "replace 10 minutes and a second after the sign-in", b.Approve("BCDFGHJK", tenant, extra))
	})
}

// Approve or replace with a last callback older than N →
// reauth_required; inside N → allowed. A provider's auth_time, however
// fresh it claims to be, extends nothing.
func TestFreshnessWindow(t *testing.T) {
	t.Run("inside the window, approve and replace", func(t *testing.T) {
		h := cptest.New(t)
		b, tenant, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		c := cptest.Enroll(t, b, h.NewEngine("192.0.2.60"), nil)
		// Exactly N after the sign-in's callback: still allowed.
		h.Clock.Advance(b.Principal().Session.LastAuthAt.Add(auth.StepUpMaxAge).Sub(h.Clock.Now()))
		s := h.NewEngine("192.0.2.61").Start()
		if resp := b.Approve(s.UserCode, tenant, map[string]string{"replaces_machine_id": c.MachineID}); resp.Status != http.StatusNoContent {
			t.Fatalf("replace at N: %d %s", resp.Status, resp.Body)
		}
	})
	t.Run("past the window, approve and replace", func(t *testing.T) {
		h := cptest.New(t)
		b, tenant, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		c := cptest.Enroll(t, b, h.NewEngine("192.0.2.62"), nil)
		h.Clock.Advance(auth.StepUpMaxAge + time.Second)
		reauthRequired(t, "approve", b.Approve("BCDFGHJK", tenant, noLookup))
		extra := map[string]string{"replaces_machine_id": c.MachineID, "enrollment_id": noLookup["enrollment_id"]}
		reauthRequired(t, "replace", b.Approve("BCDFGHJK", tenant, extra))
		if me := meOf(t, b); me.StepUpFresh {
			t.Fatal("me.response says fresh past the window")
		}
		// A step-up makes the same session fresh again.
		b.StepUp(cptest.Alice.Subject)
		if me := meOf(t, b); !me.StepUpFresh {
			t.Fatal("me.response not fresh after a step-up")
		}
		s := h.NewEngine("192.0.2.63").Start()
		if resp := b.Approve(s.UserCode, tenant, nil); resp.Status != http.StatusNoContent {
			t.Fatalf("approve after step-up: %d %s", resp.Status, resp.Body)
		}
	})
	t.Run("a fresh auth_time claimed by the provider extends nothing", func(t *testing.T) {
		h := cptest.New(t)
		// The provider claims an authentication 5 minutes after the sign-in:
		// counted from it, the session would still be fresh at N + 1 s.
		h.IdP.Set(func(s *oidctest.Settings) { s.AuthTimeAge = -5 * time.Minute })
		b, tenant, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		h.Clock.Advance(auth.StepUpMaxAge + time.Second)
		reauthRequired(t, "approve with a future auth_time", b.Approve("BCDFGHJK", tenant, noLookup))
	})
	t.Run("a last callback in the future is not fresh", func(t *testing.T) {
		// The CP's clock stepped back (an NTP correction, a restore onto
		// a host behind): without the age >= 0 rule the session would stay
		// fresh for as long as the error.
		h := cptest.New(t)
		b, tenant, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		if _, err := h.Core.DB.SQL().Exec(`UPDATE sessions SET last_auth_at = last_auth_at + 300`); err != nil {
			t.Fatal(err)
		}
		reauthRequired(t, "approve with a last callback 5 minutes ahead", b.Approve("BCDFGHJK", tenant, noLookup))
		if meOf(t, b).StepUpFresh {
			t.Fatal("me.response says fresh for a last callback in the future")
		}
	})
	t.Run("a configured shorter window", func(t *testing.T) {
		h := cptest.New(t, func(s *cptest.Setup) { s.Config.ReauthWindow = 2 * time.Minute })
		b, tenant, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		h.Clock.Advance(2*time.Minute + time.Second)
		reauthRequired(t, "approve past a 2-minute window", b.Approve("BCDFGHJK", tenant, noLookup))
	})
	t.Run("the step-up request still asks OIDC issuers for max_age=0", func(t *testing.T) {
		h := cptest.New(t)
		b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		if u := b.StartStepUp(); !strings.Contains(u, "max_age=0") {
			t.Fatalf("step-up request %s has no max_age=0", u)
		}
	})
}

// A step-up returning another (iss, sub), or completing for another
// session, is refused, and the session is not refreshed.
func TestSameIdentitySameSession(t *testing.T) {
	t.Run("another subject", func(t *testing.T) {
		h := cptest.New(t)
		b, tenant, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		h.Clock.Advance(auth.StepUpMaxAge + time.Second)
		before := b.Jar[auth.SessionCookie]
		if resp := b.Callback(b.Authorize(b.StartStepUp(), cptest.Bob.Subject)); resp.Status != http.StatusBadRequest {
			t.Fatalf("step-up as Bob: %d %s", resp.Status, resp.Body)
		}
		if b.Jar[auth.SessionCookie] != before {
			t.Fatal("a refused step-up changed the cookie")
		}
		reauthRequired(t, "after a step-up as another subject", b.Approve("BCDFGHJK", tenant, noLookup))
		evs, _ := h.Core.DB.AuditEvents(context.Background(), audit.StepUpFailed)
		if len(evs) != 1 || evs[0].Reason != "identity_mismatch" {
			t.Fatalf("audit %+v", evs)
		}
	})
	t.Run("another session", func(t *testing.T) {
		h := cptest.New(t)
		b, tenant, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		h.Clock.Advance(auth.StepUpMaxAge + time.Second)
		authURL := b.StartStepUp()
		other := h.NewBrowser()
		other.Login("idp", cptest.Alice.Subject)
		other.Jar[auth.PreauthCookie] = b.Jar[auth.PreauthCookie]
		// No further clock step: the attempt is live, so only the binding
		// to b's session can refuse it.
		if resp := other.Callback(other.Authorize(authURL, cptest.Alice.Subject)); resp.Status != http.StatusBadRequest {
			t.Fatalf("step-up delivered to another session: %d", resp.Status)
		}
		evs, _ := h.Core.DB.AuditEvents(context.Background(), audit.StepUpFailed)
		if len(evs) != 1 || evs[0].Reason != "session" {
			t.Fatalf("audit %+v", evs)
		}
		reauthRequired(t, "the session that asked", b.Approve("BCDFGHJK", tenant, noLookup))
	})
}

// A step-up callback with a stale or absent auth_time refreshes the
// session, and its cookie value changes (the old one stops working); the
// sid is kept. The audit says what the provider reported.
func TestCallbackTimeIsFreshness(t *testing.T) {
	for name, tc := range map[string]struct {
		set    func(*oidctest.Settings)
		reason string
	}{
		"stale auth_time":  {func(s *oidctest.Settings) { s.AuthTimeAge = time.Hour }, "auth_time.stale"},
		"absent auth_time": {func(s *oidctest.Settings) { s.OmitAuthTime = true }, "auth_time.absent"},
		"fresh auth_time":  {func(*oidctest.Settings) {}, "auth_time.fresh"},
	} {
		t.Run(name, func(t *testing.T) {
			h := cptest.New(t)
			h.IdP.Set(tc.set)
			b, tenant, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
			// The sign-in itself is the round trip: fresh, whatever auth_time says.
			if !meOf(t, b).StepUpFresh {
				t.Fatal("a new sign-in is not fresh")
			}
			h.Clock.Advance(auth.StepUpMaxAge + time.Second)
			reauthRequired(t, "before the step-up", b.Approve("BCDFGHJK", tenant, noLookup))
			sid := b.Principal().Session.SID
			before := b.Jar[auth.SessionCookie]
			b.StepUp(cptest.Alice.Subject)
			if after := b.Jar[auth.SessionCookie]; after == before || after == "" {
				t.Fatal("the step-up did not rotate the cookie")
			}
			if got := b.Principal().Session.SID; got != sid {
				t.Fatalf("the step-up changed the sid: %q → %q", sid, got)
			}
			old := h.NewBrowser()
			old.Jar[auth.SessionCookie] = before
			if st, _, _ := old.Me(); st != http.StatusUnauthorized {
				t.Fatalf("the pre-step-up cookie still works: %d", st)
			}
			s := h.NewEngine("192.0.2.70").Start()
			if resp := b.Approve(s.UserCode, tenant, nil); resp.Status != http.StatusNoContent {
				t.Fatalf("approve after a step-up with %s: %d %s", name, resp.Status, resp.Body)
			}
			evs, _ := h.Core.DB.AuditEvents(context.Background(), audit.StepUpSucceeded)
			if len(evs) != 1 || evs[0].Reason != tc.reason {
				t.Fatalf("audit %+v, want reason %s", evs, tc.reason)
			}
		})
	}
}
