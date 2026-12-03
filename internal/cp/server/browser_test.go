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
	"sync"
	"testing"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/store"
)

// N-04: every cookie-authenticated non-GET request needs Origin equal to
// the dashboard origin; engine endpoints are exempt.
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
	// Engine endpoints carry no Origin and still work.
	a := h.NewEngine("192.0.2.10")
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
