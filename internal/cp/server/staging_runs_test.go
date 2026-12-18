// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package server_test

import (
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/cptest"
)

func TestStagingRuns(t *testing.T) {
	get := func(h *cptest.Harness) *cptest.Response {
		return h.Do(cptest.Request{Method: http.MethodGet, Path: "/staging-runs"})
	}
	// Production: not found, never the dashboard's page in its place.
	if r := get(cptest.New(t)); r.Status != http.StatusNotFound || r.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("production: %d %q", r.Status, r.Body)
	}

	runs := filepath.Join(t.TempDir(), "staging-runs")
	h := cptest.New(t, func(s *cptest.Setup) { s.Config.Staging = &config.Staging{Runs: runs} })
	if r := get(h); r.Status != http.StatusNotFound {
		t.Fatalf("staging, no record yet: %d %q", r.Status, r.Body)
	}
	want := "0123456789abcdef0123456789abcdef01234567 sha256:" + "ab" + "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd" +
		" 1796800000 1796801800 ended\n"
	if err := os.WriteFile(runs, []byte(want), 0o644); err != nil {
		t.Fatal(err)
	}
	r := get(h)
	if r.Status != http.StatusOK || string(r.Body) != want || r.Header.Get("Content-Type") != "text/plain; charset=utf-8" ||
		r.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("staging: %d %v %q", r.Status, r.Header, r.Body)
	}
	// Read at each request: the deploy script rewrites it while lem-control runs.
	if err := os.WriteFile(runs, []byte("x\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if r := get(h); string(r.Body) != "x\n" {
		t.Fatalf("staging, rewritten: %q", r.Body)
	}
	// Only on the dashboard's host.
	if r := h.Do(cptest.Request{Method: http.MethodGet, Path: "/staging-runs", Host: "x.frames.lem.test"}); r.Status == http.StatusOK && string(r.Body) == "x\n" {
		t.Fatal("served on another host")
	}
}
