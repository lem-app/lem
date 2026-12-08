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
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/cp/cptest"
)

// SECURE (ADR-0014 §3.2, §11; OT-19): the runtime's own-tab switch is the
// control plane's one switch, cfg.OwnTabs(): off by default, and off where
// the frames are same-site with the dashboard even when turned on. Only
// when it is on does a frame's entry page name its tab shell as an
// ancestor, and the runtime learn it (lem-config.js).
func TestRuntimeOwnTabFollowsConfig(t *testing.T) {
	core := strings.Repeat("a", 20)
	cases := []struct {
		name   string
		on     bool
		suffix string
		want   bool
	}{
		{"off by default, cross-site", false, cptest.CrossSiteSuffix, false},
		{"on, same-site", true, cptest.Suffix, false},
		{"on, cross-site", true, cptest.CrossSiteSuffix, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			rt := t.TempDir()
			for name, body := range map[string]string{
				"label-start.html": "start",
				"term.html":        "term",
				"lem-config.js":    "export const OWN_TAB='__LEM_OWN_TAB__';",
			} {
				if err := os.WriteFile(filepath.Join(rt, name), []byte(body), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			h := cptest.New(t, func(s *cptest.Setup) {
				s.Config.OwnTabsEnabled = c.on
				s.Config.OriginSuffix = c.suffix
				s.Config.RuntimeDir = rt
			})
			shell := "https://t" + core + "." + c.suffix
			for _, p := range []struct{ prefix, path string }{{"a", "/__bb/start"}, {"r", "/__bb/term"}} {
				resp := h.Do(cptest.Request{Method: http.MethodGet, Path: p.path, Host: p.prefix + core + "." + c.suffix,
					Header: http.Header{"Sec-Fetch-Dest": {"iframe"}, "Sec-Fetch-Site": {"cross-site"}}})
				csp := resp.Header.Get("Content-Security-Policy")
				if resp.Status != http.StatusOK || !strings.Contains(csp, "frame-ancestors "+cptest.Origin) {
					t.Fatalf("%s %s: %d, CSP %q: not the entry page", p.prefix, p.path, resp.Status, csp)
				}
				if got := strings.Contains(csp, shell); got != c.want {
					t.Errorf("SECURE: OT-19: %s %s names its tab shell %v, want %v: %q", p.prefix, p.path, got, c.want, csp)
				}
			}
			resp := h.Do(cptest.Request{Method: http.MethodGet, Path: "/__bitbang__/lem-config.js", Host: "a" + core + "." + c.suffix,
				Header: http.Header{"Sec-Fetch-Dest": {"script"}, "Sec-Fetch-Site": {"same-origin"}}})
			want := "export const OWN_TAB='';"
			if c.want {
				want = "export const OWN_TAB='on';"
			}
			if got := string(resp.Body); got != want {
				t.Errorf("SECURE: OT-19: lem-config.js %d %q, want %q", resp.Status, got, want)
			}
		})
	}
}
