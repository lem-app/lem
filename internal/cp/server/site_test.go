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
	"net/http"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/cp/cptest"
)

// me.response's app_sharing (ADR-0013 §7.1): present and true only when
// sharing is on and the frames are on another registrable domain than the
// dashboard. A same-site deployment (cptest's own layout, app.lem.test with
// frames under u.lem.test, as every self-hosted minimum) never says it,
// with sharing on: a shared app would run same-site with the guest's
// dashboard. Read from the raw body, so that "absent" is tested as absent.
func TestMeAppSharingOnlyCrossSite(t *testing.T) {
	crossSite := func(s *cptest.Setup) { s.Config.OriginSuffix = "lemhost.test" }
	for _, c := range []struct {
		name string
		opts []func(*cptest.Setup)
		want bool
	}{
		{"same-site, sharing on", []func(*cptest.Setup){cptest.WithSharing}, false},
		{"same-site, sharing off", nil, false},
		{"cross-site, sharing off", []func(*cptest.Setup){crossSite}, false},
		{"cross-site, sharing on", []func(*cptest.Setup){crossSite, cptest.WithSharing}, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			h := cptest.New(t, c.opts...)
			b := h.NewBrowser()
			b.Login("idp", cptest.Alice.Subject)
			resp := b.Do(http.MethodGet, "/v1/me", nil)
			if resp.Status != http.StatusOK {
				t.Fatalf("/v1/me: %d %s", resp.Status, resp.Body)
			}
			has := strings.Contains(string(resp.Body), `"app_sharing"`)
			if has != c.want {
				t.Fatalf("SECURE: %s: app_sharing present %v, want %v: %s", c.name, has, c.want, resp.Body)
			}
			if c.want && !meOf(t, b).AppSharing {
				t.Fatalf("app_sharing not true: %s", resp.Body)
			}
		})
	}
}

// me.response's panes (ADR-0015 step 2): present and true only when the
// deployment turns LEM_PANES on; absent by default, so a dashboard keeps
// workspace documents of version 1. Read from the raw body, as above.
func TestMePanesFollowsConfig(t *testing.T) {
	for _, on := range []bool{false, true} {
		h := cptest.New(t, func(s *cptest.Setup) { s.Config.PanesEnabled = on })
		b := h.NewBrowser()
		b.Login("idp", cptest.Alice.Subject)
		resp := b.Do(http.MethodGet, "/v1/me", nil)
		if resp.Status != http.StatusOK {
			t.Fatalf("/v1/me: %d %s", resp.Status, resp.Body)
		}
		if has := strings.Contains(string(resp.Body), `"panes"`); has != on {
			t.Fatalf("switch %v: panes present %v: %s", on, has, resp.Body)
		}
		if on && !meOf(t, b).Panes {
			t.Fatalf("panes not true: %s", resp.Body)
		}
	}
}
