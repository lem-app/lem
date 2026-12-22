// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"bytes"
	"context"
	"log/slog"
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

// An app's address opened at top level is in the request line; the log of requests keeps none of it,
// at any level, by whatever name the app's host was asked for.
func TestTheRequestLogNamesNoPathOfAnAppsHost(t *testing.T) {
	const canary = "LEMCANARY"
	var logged bytes.Buffer
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logged, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(old) })
	h := logRequests(http.NotFoundHandler(), "app.example.org")
	ask := func(host, path string) {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Host = host
		h.ServeHTTP(httptest.NewRecorder(), req)
	}
	label := "a" + strings.Repeat("a", 20) + ".u.example.org"
	for _, host := range []string{label, strings.ToUpper(label), label + ":443", label + ".", "x.u.example.org"} {
		ask(host, "/"+canary+"?token="+canary)
	}
	if n := strings.Count(logged.String(), "msg=http"); n != 5 || strings.Contains(logged.String(), canary) {
		t.Errorf("%d requests logged, want 5, none with its path:\n%s", n, logged.String())
	}
	logged.Reset()
	ask("app.example.org", "/v1/machines?token="+canary)
	if s := logged.String(); !strings.Contains(s, "path=/v1/machines") || strings.Contains(s, canary) {
		t.Errorf("the dashboard's own request: %s", s)
	}
}
