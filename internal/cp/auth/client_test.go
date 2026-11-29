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
	"net/http"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/oidctest"
)

// S3 (review sign-in-1): every provider call has a deadline and a body cap,
// so a stalled or flooding provider fails the sign-in instead of holding
// the callback.
func TestProviderCallsAreBounded(t *testing.T) {
	const deadline = 300 * time.Millisecond
	fast := func(s *cptest.Setup) { s.Server.ProviderTimeout = deadline }
	within := func(t *testing.T, what string, start time.Time) {
		t.Helper()
		if took := time.Since(start); took > 2*time.Second {
			t.Fatalf("SECURE: %s held the callback %s", what, took)
		}
	}
	t.Run("a stalled GitHub token endpoint", func(t *testing.T) {
		h := cptest.New(t, fast)
		h.GitHub.Stall("/login/oauth/access_token", 6*time.Second)
		b := h.NewBrowser()
		cb := b.Authorize(b.StartLogin("gh", ""), cptest.AliceGH.Login)
		start := time.Now()
		refused(t, b, b.Callback(cb))
		within(t, "a stalled GitHub token endpoint", start)
	})
	t.Run("a stalled GitHub API", func(t *testing.T) {
		h := cptest.New(t, fast)
		h.GitHub.Stall("/api/user", 6*time.Second)
		b := h.NewBrowser()
		cb := b.Authorize(b.StartLogin("gh", ""), cptest.AliceGH.Login)
		start := time.Now()
		refused(t, b, b.Callback(cb))
		within(t, "a stalled GitHub API", start)
	})
	t.Run("a stalled OIDC token endpoint", func(t *testing.T) {
		h := cptest.New(t, fast)
		b := h.NewBrowser()
		authURL := b.StartLogin("idp", "")
		h.IdP.Set(func(s *oidctest.Settings) { s.Stall = 6 * time.Second })
		cb := b.Authorize(authURL, cptest.Alice.Subject)
		start := time.Now()
		refused(t, b, b.Callback(cb))
		within(t, "a stalled OIDC token endpoint", start)
	})
	t.Run("an oversized discovery document", func(t *testing.T) {
		h := cptest.New(t)
		h.IdP.Set(func(s *oidctest.Settings) { s.DiscoveryPad = auth.MaxProviderBody + 1 })
		resp := h.NewBrowser().DoHeader(http.MethodGet, "/auth/login?issuer=idp", nil, http.Header{"Sec-Fetch-Site": {"none"}})
		if resp.Status != http.StatusServiceUnavailable {
			t.Fatalf("SECURE: a discovery document over the cap was read: %d %s", resp.Status, resp.Body)
		}
	})
	t.Run("control: a normal sign-in under the same deadline", func(t *testing.T) {
		h := cptest.New(t, fast)
		h.NewBrowser().Login("gh", cptest.AliceGH.Login)
		h.NewBrowser().Login("idp", cptest.Alice.Subject)
	})
}
