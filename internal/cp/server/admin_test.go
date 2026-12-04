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
	"github.com/lem-app/lem/internal/cp/server"
)

// SECURE: the public listener serves no admin path (ADR-0012 §2.4): every
// /admin path is not found, on the public host and any other, for every
// method, even where the dashboard's fallback would answer with its page
// and even with an admin build planted in the dashboard's directory. And
// nothing is audited for it.
func TestPublicListenerHasNoAdmin(t *testing.T) {
	dash := t.TempDir()
	for name, body := range map[string]string{
		"index.html":          "PUBLIC-DASHBOARD-PAGE",
		"admin.html":          "PLANTED-ADMIN-PAGE",
		"admin/index.html":    "PLANTED-ADMIN-PAGE",
		"admin/api/v1/users":  "PLANTED-ADMIN-API",
		"admin/assets/app.js": "PLANTED-ADMIN-ASSET",
	} {
		p := filepath.Join(dash, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	h := cptest.New(t, func(s *cptest.Setup) { s.Config.DashboardDir = dash })
	count := func() (n int) {
		_ = h.Core.DB.SQL().QueryRow(`SELECT count(*) FROM audit_events`).Scan(&n)
		return n
	}
	before := count()
	// The fallback answers an unknown page with the dashboard: the control
	// below has something to stop.
	if r := h.Do(cptest.Request{Method: http.MethodGet, Path: "/machines"}); r.Status != http.StatusOK ||
		!strings.Contains(string(r.Body), "PUBLIC-DASHBOARD-PAGE") {
		t.Fatalf("the dashboard fallback: %d %s", r.Status, r.Body)
	}
	paths := []string{"/admin", "/admin/", "/admin/users", "/admin/users/u_1", "/admin/api/v1/overview", "/admin/api/v1/users",
		"/admin/assets/app.js", "/admin/index.html", "/admin/?x=1"}
	for _, p := range paths {
		for _, m := range []string{http.MethodGet, http.MethodHead, http.MethodPost, http.MethodOptions} {
			r := h.Do(cptest.Request{Method: m, Path: p, Header: http.Header{"Lem-Admin": {"1"}}})
			if r.Status != http.StatusNotFound || strings.Contains(string(r.Body), "PLANTED") || strings.Contains(string(r.Body), "DASHBOARD") {
				t.Errorf("SECURE: %s %s on the public host: %d %q", m, p, r.Status, r.Body)
			}
			if m == http.MethodGet && r.Error() != "not_found" {
				t.Errorf("SECURE: %s %s: %q", m, p, r.Error())
			}
		}
	}
	// Any other host too (a label host's or none).
	for _, host := range []string{"localhost", "127.0.0.1", "a0123456789.lem.test"} {
		req, _ := http.NewRequest(http.MethodGet, h.CP.URL+"/admin/api/v1/overview", nil)
		req.Host = host
		req.Header.Set("Lem-Admin", "1")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusNotFound {
			t.Errorf("SECURE: host %s: %d", host, resp.StatusCode)
		}
	}
	if n := count(); n != before {
		t.Errorf("audit rows %d, were %d", n, before)
	}
	for p, want := range map[string]bool{"/admin": true, "/admin/": true, "/admin/x": true, "/administrator": false, "/adminx": false, "/": false} {
		if server.AdminPath(p) != want {
			t.Errorf("AdminPath(%q) = %v", p, !want)
		}
	}
}
