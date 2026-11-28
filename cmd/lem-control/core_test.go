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
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestControlCoreOffWithoutSettings(t *testing.T) {
	for _, k := range []string{"LEM_CONFIG", "LEM_PUBLIC_ORIGIN", "LEM_DATABASE_PATH"} {
		if _, ok := os.LookupEnv(k); ok {
			t.Skipf("%s is set in this environment", k)
		}
	}
	mux := http.NewServeMux()
	closeCore, err := mountControlCore(mux, slog.Default())
	if err != nil {
		t.Fatal(err)
	}
	defer closeCore()
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/me", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("/v1/me without the core: %d", rec.Code)
	}
}

func TestControlCoreRefusesPartialSettings(t *testing.T) {
	t.Setenv("LEM_PUBLIC_ORIGIN", "https://app.example.org")
	if _, err := mountControlCore(http.NewServeMux(), slog.Default()); err == nil {
		t.Fatal("started with only LEM_PUBLIC_ORIGIN")
	}
}

func TestControlCoreMounted(t *testing.T) {
	dir := t.TempDir()
	cfg := filepath.Join(dir, "cp.json")
	if err := os.WriteFile(cfg, []byte(`{"issuers":[{"slug":"corp","issuer":"https://idp.example.org","client_id":"lem","client_secret":"x"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("LEM_CONFIG", cfg)
	t.Setenv("LEM_PUBLIC_ORIGIN", "https://app.example.org")
	t.Setenv("LEM_ORIGIN_SUFFIX", "u.example.org")
	t.Setenv("LEM_DATABASE_PATH", filepath.Join(dir, "cp.db"))
	t.Setenv("LEM_PERMIT_KEY_FILE", filepath.Join(dir, "permit.key"))
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })
	closeCore, err := mountControlCore(mux, slog.Default())
	if err != nil {
		t.Fatal(err)
	}
	defer closeCore()
	for path, want := range map[string]int{"/v1/me": http.StatusUnauthorized, "/status-like": http.StatusTeapot} {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Host = "app.example.org"
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != want {
			t.Errorf("%s: %d, want %d", path, rec.Code, want)
		}
	}
}
