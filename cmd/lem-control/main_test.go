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

package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func envOf(m map[string]string) func(string) (string, bool) {
	return func(k string) (string, bool) { v, ok := m[k]; return v, ok }
}

// The control core is no longer optional: without configuration the
// binary refuses to start instead of serving the upstream server.
func TestRefusesToStartWithoutConfiguration(t *testing.T) {
	err := run(context.Background(), envOf(nil), nil, func(http.Handler) { t.Fatal("started") })
	if err == nil || !strings.Contains(err.Error(), "LEM_CONFIG") {
		t.Fatalf("%v", err)
	}
	if err := run(context.Background(), envOf(map[string]string{"LEM_PUBLIC_ORIGIN": "https://app.example.org"}), nil,
		func(http.Handler) { t.Fatal("started") }); err == nil {
		t.Fatal("started with partial settings")
	}
}

// R-2 (ADR-0006 §7.2): a configuration without signup refuses startup.
func TestRefusesToStartWithoutSignUp(t *testing.T) {
	dir := t.TempDir()
	cfg := filepath.Join(dir, "cp.json")
	if err := os.WriteFile(cfg, []byte(`{"issuers":[{"slug":"corp","issuer":"https://idp.example.org","client_id":"lem","client_secret":"x"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	env := envOf(map[string]string{
		"LEM_CONFIG": cfg, "LEM_PUBLIC_ORIGIN": "https://app.example.org", "LEM_ORIGIN_SUFFIX": "u.example.org",
		"LEM_DATABASE_PATH": filepath.Join(dir, "cp.db"), "LEM_PERMIT_KEY_FILE": filepath.Join(dir, "permit.key"),
	})
	err := run(context.Background(), env, nil, func(http.Handler) { t.Fatal("SECURE: started without signup") })
	if err == nil || !strings.Contains(err.Error(), "signup") {
		t.Fatalf("SECURE: %v", err)
	}
}

// With a configuration it serves the core, and nothing of the retired
// upstream surface (ADR-0001 defect 2: no unauthenticated device
// registration; no /status, /install, /setup, /firmware, pairing, plugins
// or single-page app).
func TestServesTheCoreOnly(t *testing.T) {
	dir := t.TempDir()
	cfg := filepath.Join(dir, "cp.json")
	if err := os.WriteFile(cfg, []byte(`{"signup":"allowlist","issuers":[{"slug":"corp","issuer":"https://idp.example.org","client_id":"lem","client_secret":"x"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	env := envOf(map[string]string{
		"LEM_CONFIG": cfg, "LEM_PUBLIC_ORIGIN": "https://app.example.org", "LEM_ORIGIN_SUFFIX": "u.example.org",
		"LEM_DATABASE_PATH": filepath.Join(dir, "cp.db"), "LEM_PERMIT_KEY_FILE": filepath.Join(dir, "permit.key"),
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ready := make(chan http.Handler, 1)
	done := make(chan error, 1)
	go func() { done <- run(ctx, env, []string{"LEM_PUBLIC_ORGIN=x"}, func(h http.Handler) { ready <- h }) }()
	var h http.Handler
	select {
	case h = <-ready:
	case err := <-done:
		t.Fatal(err)
	}
	do := func(path string, hdr http.Header) int {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Host = "app.example.org"
		for k, v := range hdr {
			req.Header[k] = v
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Code
	}
	if c := do("/healthz", nil); c != http.StatusOK {
		t.Fatalf("health %d", c)
	}
	if c := do("/v1/me", nil); c != http.StatusUnauthorized {
		t.Fatalf("/v1/me %d", c)
	}
	upgrade := http.Header{"Connection": {"Upgrade"}, "Upgrade": {"websocket"}, "Sec-Websocket-Version": {"13"},
		"Sec-Websocket-Key": {"dGhlIHNhbXBsZSBub25jZQ=="}}
	for _, p := range []string{"/ws/device/AAAAAAAAAAAAAAAAAAAAAA", "/ws/client/AAAAAAAAAAAAAAAAAAAAAA", "/ws/pair",
		"/status", "/install", "/setup/", "/firmware/image.bin", "/bootstrap.js", "/sw.js", "/plugins/x"} {
		if c := do(p, upgrade); c == http.StatusSwitchingProtocols || c == http.StatusOK {
			t.Errorf("%s answered %d", p, c)
		}
	}
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}
