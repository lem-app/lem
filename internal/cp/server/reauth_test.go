// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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

// Opening a line to add a machine is the step that needs a recent sign-in.
func openLine(b *cptest.Browser) *cptest.Response {
	_, _, resp := b.OpenLine()
	return resp
}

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

func TestAddingAMachineNeedsASignInWithinTenMinutes(t *testing.T) {
	t.Run("10 minutes", func(t *testing.T) {
		h := cptest.New(t)
		b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		h.Clock.Advance(b.Principal().Session.LastAuthAt.Add(10 * time.Minute).Sub(h.Clock.Now()))
		if resp := openLine(b); resp.Status != http.StatusNoContent {
			t.Fatalf("open 10 minutes after the sign-in: %d %s, want 204", resp.Status, resp.Body)
		}
	})
	t.Run("10 minutes and a second", func(t *testing.T) {
		h := cptest.New(t)
		b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		h.Clock.Advance(b.Principal().Session.LastAuthAt.Add(10*time.Minute + time.Second).Sub(h.Clock.Now()))
		reauthRequired(t, "open 10 minutes and a second after the sign-in", openLine(b))
	})
	t.Run("a shown link's claim", func(t *testing.T) {
		h := cptest.New(t)
		b, tenant, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		h.Clock.Advance(auth.StepUpMaxAge + time.Second)
		c := h.NewEngine("192.0.2.65").StartShown()
		reauthRequired(t, "claim past the window", b.Claim(c.RID, tenant))
		b.StepUp(cptest.Alice.Subject)
		if resp := b.Claim(c.RID, tenant); resp.Status != http.StatusOK {
			t.Fatalf("claim after step-up: %d %s", resp.Status, resp.Body)
		}
	})
}

// A provider's auth_time, however fresh it claims to be, extends nothing.
func TestFreshnessWindow(t *testing.T) {
	t.Run("inside the window", func(t *testing.T) {
		h := cptest.New(t)
		b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		h.Clock.Advance(b.Principal().Session.LastAuthAt.Add(auth.StepUpMaxAge).Sub(h.Clock.Now()))
		if resp := openLine(b); resp.Status != http.StatusNoContent {
			t.Fatalf("open at N: %d %s", resp.Status, resp.Body)
		}
	})
	t.Run("past the window", func(t *testing.T) {
		h := cptest.New(t)
		b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		h.Clock.Advance(auth.StepUpMaxAge + time.Second)
		reauthRequired(t, "open", openLine(b))
		if me := meOf(t, b); me.StepUpFresh {
			t.Fatal("me.response says fresh past the window")
		}
		b.StepUp(cptest.Alice.Subject)
		if me := meOf(t, b); !me.StepUpFresh {
			t.Fatal("me.response not fresh after a step-up")
		}
		if resp := openLine(b); resp.Status != http.StatusNoContent {
			t.Fatalf("open after step-up: %d %s", resp.Status, resp.Body)
		}
	})
	t.Run("a fresh auth_time claimed by the provider extends nothing", func(t *testing.T) {
		h := cptest.New(t)
		// The provider claims an authentication 5 minutes after the sign-in:
		// counted from it, the session would still be fresh at N + 1 s.
		h.IdP.Set(func(s *oidctest.Settings) { s.AuthTimeAge = -5 * time.Minute })
		b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		h.Clock.Advance(auth.StepUpMaxAge + time.Second)
		reauthRequired(t, "open with a future auth_time", openLine(b))
	})
	t.Run("a last callback in the future is not fresh", func(t *testing.T) {
		// The CP's clock stepped back (an NTP correction, a restore onto
		// a host behind): without the age >= 0 rule the session would stay
		// fresh for as long as the error.
		h := cptest.New(t)
		b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		if _, err := h.Core.DB.SQL().Exec(`UPDATE sessions SET last_auth_at = last_auth_at + 300`); err != nil {
			t.Fatal(err)
		}
		reauthRequired(t, "open with a last callback 5 minutes ahead", openLine(b))
		if meOf(t, b).StepUpFresh {
			t.Fatal("me.response says fresh for a last callback in the future")
		}
	})
	t.Run("a configured shorter window", func(t *testing.T) {
		h := cptest.New(t, func(s *cptest.Setup) { s.Config.ReauthWindow = 2 * time.Minute })
		b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		h.Clock.Advance(2*time.Minute + time.Second)
		reauthRequired(t, "open past a 2-minute window", openLine(b))
	})
	t.Run("the step-up request still asks OIDC issuers for max_age=0", func(t *testing.T) {
		h := cptest.New(t)
		b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		if u := b.StartStepUp(); !strings.Contains(u, "max_age=0") {
			t.Fatalf("step-up request %s has no max_age=0", u)
		}
	})
}

func TestSameIdentitySameSession(t *testing.T) {
	t.Run("another subject", func(t *testing.T) {
		h := cptest.New(t)
		b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		h.Clock.Advance(auth.StepUpMaxAge + time.Second)
		before := b.Jar[auth.SessionCookie]
		if resp := b.Callback(b.Authorize(b.StartStepUp(), cptest.Bob.Subject)); resp.Status != http.StatusBadRequest {
			t.Fatalf("step-up as Bob: %d %s", resp.Status, resp.Body)
		}
		if b.Jar[auth.SessionCookie] != before {
			t.Fatal("a refused step-up changed the cookie")
		}
		reauthRequired(t, "after a step-up as another subject", openLine(b))
		evs, _ := h.Core.DB.AuditEvents(context.Background(), audit.StepUpFailed)
		if len(evs) != 1 || evs[0].Reason != "identity_mismatch" {
			t.Fatalf("audit %+v", evs)
		}
	})
	t.Run("another session", func(t *testing.T) {
		h := cptest.New(t)
		b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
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
		reauthRequired(t, "the session that asked", openLine(b))
	})
}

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
			b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
			// The sign-in itself is the round trip: fresh, whatever auth_time says.
			if !meOf(t, b).StepUpFresh {
				t.Fatal("a new sign-in is not fresh")
			}
			h.Clock.Advance(auth.StepUpMaxAge + time.Second)
			reauthRequired(t, "before the step-up", openLine(b))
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
			if resp := openLine(b); resp.Status != http.StatusNoContent {
				t.Fatalf("open after a step-up with %s: %d %s", name, resp.Status, resp.Body)
			}
			evs, _ := h.Core.DB.AuditEvents(context.Background(), audit.StepUpSucceeded)
			if len(evs) != 1 || evs[0].Reason != tc.reason {
				t.Fatalf("audit %+v, want reason %s", evs, tc.reason)
			}
		})
	}
}
