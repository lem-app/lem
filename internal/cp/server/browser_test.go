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
	"bytes"
	"context"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/oidctest"
	"github.com/lem-app/lem/internal/cp/store"
)

// N-04: every cookie-authenticated non-GET request needs Origin equal to
// the dashboard origin; agent endpoints are exempt.
func TestN04OriginRule(t *testing.T) {
	h := cptest.New(t)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	_, tenant, _ := b.Me()

	routes := []struct {
		method, path string
		body         any
	}{
		{http.MethodPost, "/v1/enrollments/approve", map[string]string{"user_code": "BCDFGHJK", "tenant_id": tenant}},
		{http.MethodPost, "/v1/enrollments/lookup", map[string]string{"user_code": "BCDFGHJK"}},
		{http.MethodPost, "/auth/logout", nil},
	}
	origins := map[string]http.Header{
		"app origin":    {"Origin": {cptest.AppOrigin}},
		"foreign":       {"Origin": {"https://evil.test"}},
		"null":          {"Origin": {"null"}},
		"no Origin":     {},
		"two Origins":   {"Origin": {cptest.Origin, cptest.AppOrigin}},
		"trailing /":    {"Origin": {cptest.Origin + "/"}},
		"other scheme":  {"Origin": {"http://app.lem.test"}},
		"upper case":    {"Origin": {"https://APP.lem.test"}},
		"explicit port": {"Origin": {cptest.Origin + ":443"}},
	}
	for _, rt := range routes {
		for name, hdr := range origins {
			t.Run(rt.path+" "+name, func(t *testing.T) {
				resp := b.DoHeader(rt.method, rt.path, rt.body, hdr)
				if resp.Status != http.StatusForbidden || resp.Error() != "forbidden_origin" {
					t.Fatalf("%d %s", resp.Status, resp.Body)
				}
			})
		}
	}
	// The refused logout left the session alive.
	if st, _, _ := b.Me(); st != http.StatusOK {
		t.Fatalf("session after refused logouts: %d", st)
	}
	// Same-site and cross-site fetches are refused on the API even for GET
	// (ADR-0003 §8.1).
	for _, site := range []string{"same-site", "cross-site"} {
		resp := b.DoHeader(http.MethodGet, "/v1/me", nil, http.Header{"Sec-Fetch-Site": {site}})
		if resp.Status != http.StatusForbidden {
			t.Errorf("Sec-Fetch-Site %s: %d", site, resp.Status)
		}
	}
	// Agent endpoints carry no Origin and still work.
	a := h.NewAgent("192.0.2.10")
	s := a.Start()
	if resp := a.Exchange(s.DeviceCode); resp.Error() != "authorization_pending" {
		t.Fatalf("exchange without Origin: %d %s", resp.Status, resp.Body)
	}
	// And the right Origin is accepted.
	if resp := b.Do(http.MethodPost, "/v1/enrollments/lookup", map[string]string{"user_code": s.UserCode}); resp.Status != http.StatusOK {
		t.Fatalf("lookup with the dashboard Origin: %d %s", resp.Status, resp.Body)
	}
}

func TestOnlyThePublicHost(t *testing.T) {
	h := cptest.New(t)
	for _, host := range []string{"evil.test", "aaaaaaaaaaaaaaaaaaaaa.u.lem.test", "app.lem.test.evil.test"} {
		req, _ := http.NewRequest(http.MethodGet, h.CP.URL+"/auth/login?issuer=idp", nil)
		req.Host = host
		resp, err := (&http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}).Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Errorf("Host %s: %d", host, resp.StatusCode)
		}
	}
}

// N-05: approval needs a step-up within 10 minutes, for the same
// (iss, sub); a provider that omits auth_time fails closed (Q6).
func TestN05StepUp(t *testing.T) {
	setup := func(t *testing.T) (*cptest.Harness, *cptest.Browser, string, string) {
		h := cptest.New(t)
		b := h.NewBrowser()
		b.Login("idp", cptest.Alice.Subject)
		_, tenant, _ := b.Me()
		s := h.NewAgent("192.0.2.20").Start()
		return h, b, tenant, s.UserCode
	}
	// The step-up check comes before the code lookup, so these approvals
	// skip the lookup (their codes may have expired meanwhile).
	noLookup := map[string]string{"enrollment_id": "enr_00000000000000000000000000"}
	stepUpRequired := func(t *testing.T, resp *cptest.Response) {
		t.Helper()
		if resp.Status != http.StatusUnauthorized || resp.Error() != "reauth_required" {
			t.Fatalf("approve: %d %s", resp.Status, resp.Body)
		}
	}
	t.Run("fresh sign-in approves", func(t *testing.T) {
		_, b, tenant, code := setup(t)
		if resp := b.Approve(code, tenant, nil); resp.Status != http.StatusNoContent {
			t.Fatalf("%d %s", resp.Status, resp.Body)
		}
	})
	t.Run("auth_time older than 10 min", func(t *testing.T) {
		h, b, tenant, code := setup(t)
		h.Clock.Advance(auth.StepUpMaxAge + time.Second)
		stepUpRequired(t, b.Approve(code, tenant, noLookup))
		// A step-up for the same identity makes it fresh again, and was
		// requested with max_age=0.
		authURL := b.StartStepUp()
		if !bytes.Contains([]byte(authURL), []byte("max_age=0")) {
			t.Fatalf("step-up request %s has no max_age=0", authURL)
		}
		if resp := b.Callback(b.Authorize(authURL, cptest.Alice.Subject)); resp.Status != http.StatusFound {
			t.Fatalf("step-up: %d %s", resp.Status, resp.Body)
		}
		code = h.NewAgent("192.0.2.22").Start().UserCode // the first one has expired by now
		if resp := b.Approve(code, tenant, nil); resp.Status != http.StatusNoContent {
			t.Fatalf("after step-up: %d %s", resp.Status, resp.Body)
		}
	})
	t.Run("step-up returns a different subject", func(t *testing.T) {
		h, b, tenant, code := setup(t)
		h.Clock.Advance(auth.StepUpMaxAge + time.Second)
		resp := b.Callback(b.Authorize(b.StartStepUp(), cptest.Bob.Subject))
		if resp.Status != http.StatusBadRequest {
			t.Fatalf("step-up as Bob: %d %s", resp.Status, resp.Body)
		}
		stepUpRequired(t, b.Approve(code, tenant, noLookup))
		evs, _ := h.Core.DB.AuditEvents(context.Background(), audit.StepUpFailed)
		if len(evs) != 1 || evs[0].Reason != "identity_mismatch" {
			t.Fatalf("audit %+v", evs)
		}
	})
	t.Run("step-up with a stale auth_time", func(t *testing.T) {
		h, b, tenant, code := setup(t)
		h.Clock.Advance(auth.StepUpMaxAge + time.Second)
		h.IdP.Set(func(s *oidctest.Settings) { s.AuthTimeAge = time.Hour }) // provider ignored max_age=0
		if resp := b.Callback(b.Authorize(b.StartStepUp(), cptest.Alice.Subject)); resp.Status != http.StatusBadRequest {
			t.Fatalf("stale step-up: %d %s", resp.Status, resp.Body)
		}
		stepUpRequired(t, b.Approve(code, tenant, noLookup))
	})
	t.Run("provider omits auth_time", func(t *testing.T) {
		h := cptest.New(t)
		h.IdP.Set(func(s *oidctest.Settings) { s.OmitAuthTime = true })
		b := h.NewBrowser()
		b.Login("idp", cptest.Alice.Subject) // login without max_age accepts it
		_, tenant, _ := b.Me()
		code := h.NewAgent("192.0.2.21").Start().UserCode
		stepUpRequired(t, b.Approve(code, tenant, noLookup))
		if resp := b.Callback(b.Authorize(b.StartStepUp(), cptest.Alice.Subject)); resp.Status != http.StatusBadRequest {
			t.Fatalf("step-up without auth_time: %d %s", resp.Status, resp.Body)
		}
		stepUpRequired(t, b.Approve(code, tenant, noLookup))
	})
	t.Run("step-up belongs to the session that asked", func(t *testing.T) {
		h, b, tenant, code := setup(t)
		h.Clock.Advance(auth.StepUpMaxAge + time.Second)
		authURL := b.StartStepUp()
		other := h.NewBrowser()
		other.Login("idp", cptest.Alice.Subject)
		other.Jar[auth.PreauthCookie] = b.Jar[auth.PreauthCookie]
		// No further clock step: the attempt is live, so only the binding
		// to b's session can refuse it (review R3).
		if resp := other.Callback(other.Authorize(authURL, cptest.Alice.Subject)); resp.Status != http.StatusBadRequest {
			t.Fatalf("step-up delivered to another session: %d", resp.Status)
		}
		evs, _ := h.Core.DB.AuditEvents(context.Background(), audit.StepUpFailed)
		if len(evs) != 1 || evs[0].Reason != "session" {
			t.Fatalf("audit %+v", evs)
		}
		stepUpRequired(t, b.Approve(code, tenant, noLookup))
	})
	t.Run("step-up rotates the cookie and keeps the session", func(t *testing.T) {
		h, b, _, _ := setup(t)
		h.Clock.Advance(auth.StepUpMaxAge + time.Second)
		before := b.Jar[auth.SessionCookie]
		var sid string
		if err := h.Core.DB.SQL().QueryRow(`SELECT sid FROM sessions WHERE revoked_at IS NULL`).Scan(&sid); err != nil {
			t.Fatal(err)
		}
		b.StepUp(cptest.Alice.Subject)
		if b.Jar[auth.SessionCookie] == before || b.Jar[auth.SessionCookie] == "" {
			t.Fatal("cookie value not rotated")
		}
		var after string
		if err := h.Core.DB.SQL().QueryRow(`SELECT sid FROM sessions WHERE revoked_at IS NULL`).Scan(&after); err != nil || after != sid {
			t.Fatalf("sid %q → %q (%v)", sid, after, err)
		}
		old := h.NewBrowser()
		old.Jar[auth.SessionCookie] = before
		if st, _, _ := old.Me(); st != http.StatusUnauthorized {
			t.Fatalf("pre-step-up cookie still works: %d", st)
		}
		code := h.NewAgent("192.0.2.23").Start().UserCode
		_, tenant, _ := b.Me()
		if resp := b.Approve(code, tenant, nil); resp.Status != http.StatusNoContent {
			t.Fatalf("approve after step-up: %d %s", resp.Status, resp.Body)
		}
	})
}

// Sign-out revokes the session server-side first (ADR-0003 §9.4): the old
// cookie is refused even by a client that never processed the response,
// the listener hears of it, and a repeated logout still succeeds.
func TestSignOut(t *testing.T) {
	var mu sync.Mutex
	var revoked []string
	h := cptest.New(t, func(su *cptest.Setup) {
		su.Server.OnSessionRevoked = func(_ context.Context, s store.Session) {
			mu.Lock()
			defer mu.Unlock()
			revoked = append(revoked, s.SID)
		}
	})
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	cookie := b.Jar[auth.SessionCookie]

	resp := b.Do(http.MethodPost, "/auth/logout", nil)
	if resp.Status != http.StatusNoContent {
		t.Fatalf("logout: %d %s", resp.Status, resp.Body)
	}
	if b.Jar[auth.SessionCookie] != "" {
		t.Fatal("logout did not clear the cookie")
	}
	stale := h.NewBrowser()
	stale.Jar[auth.SessionCookie] = cookie
	if st, _, _ := stale.Me(); st != http.StatusUnauthorized {
		t.Fatalf("revoked session accepted: %d", st)
	}
	if resp := stale.Do(http.MethodPost, "/auth/logout", nil); resp.Status != http.StatusNoContent {
		t.Fatalf("repeated logout: %d", resp.Status)
	}
	evs, _ := h.Core.DB.AuditEvents(context.Background(), audit.SessionRevoked)
	if len(evs) != 1 || evs[0].Reason != "sign_out" {
		t.Fatalf("audit %+v", evs)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(revoked) != 1 || revoked[0] != evs[0].SessionSID {
		t.Fatalf("listener heard %v, audit has %q", revoked, evs[0].SessionSID)
	}
}
