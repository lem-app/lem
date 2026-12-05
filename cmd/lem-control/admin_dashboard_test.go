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
	"bytes"
	"context"
	"database/sql"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
)

// adminRun runs lem-control with the admin dashboard's socket at sock,
// capturing what it logs, until stop is called; it returns the public
// handler and the log so far.
func adminRun(t *testing.T, sock string) (h http.Handler, logs func() string, dbPath string, stop func()) {
	t.Helper()
	dir := t.TempDir()
	cfg := filepath.Join(dir, "cp.json")
	conf := fmt.Sprintf(`{"signup":"allowlist","issuers":[{"slug":"corp","issuer":"https://idp.example.org","client_id":"lem",`+
		`"client_secret":"x"}],"admin":{"socket":%q}}`, sock)
	if err := os.WriteFile(cfg, []byte(conf), 0o600); err != nil {
		t.Fatal(err)
	}
	dbPath = filepath.Join(dir, "cp.db")
	env := envOf(map[string]string{
		"LEM_CONFIG": cfg, "LEM_PUBLIC_ORIGIN": "https://app.example.org", "LEM_ORIGIN_SUFFIX": "u.example.org",
		"LEM_DATABASE_PATH": dbPath, "LEM_PERMIT_KEY_FILE": filepath.Join(dir, "permit.key"),
	})
	// run logs to os.Stderr: read it through a pipe.
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	old := os.Stderr
	os.Stderr = w
	var mu sync.Mutex
	var buf bytes.Buffer
	drained := make(chan struct{})
	go func() {
		b := make([]byte, 4096)
		for {
			n, err := r.Read(b)
			mu.Lock()
			buf.Write(b[:n])
			mu.Unlock()
			if err != nil {
				close(drained)
				return
			}
		}
	}()
	ctx, cancel := context.WithCancel(context.Background())
	ready := make(chan http.Handler, 1)
	done := make(chan error, 1)
	go func() { done <- run(ctx, env, nil, func(h http.Handler) { ready <- h }) }()
	select {
	case h = <-ready:
	case err := <-done:
		os.Stderr = old
		t.Fatalf("lem-control exited: %v", err)
	}
	logs = func() string { mu.Lock(); defer mu.Unlock(); return buf.String() }
	var once sync.Once
	stop = func() {
		once.Do(func() {
			cancel()
			if err := <-done; err != nil {
				t.Errorf("run: %v", err)
			}
			os.Stderr = old
			w.Close()
			<-drained
		})
	}
	t.Cleanup(stop)
	return h, logs, dbPath, stop
}

func healthz(t *testing.T, h http.Handler) int {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/healthz", nil)
	req.Host = "app.example.org"
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec.Code
}

func adminDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "lemadm") // short: a socket path fits sun_path
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	return dir
}

// SECURE: lem-control writes a new access token beside the socket at each
// start (0640, 43 base64url characters), never logs it; the API admits
// that token only; each view records the uid at the socket's other end.
func TestAdminTokenAndPeer(t *testing.T) {
	dir := adminDir(t)
	sock := filepath.Join(dir, "admin.sock")
	if err := os.WriteFile(filepath.Join(dir, "admin.token"), []byte("an-earlier-start-token\n"), 0o640); err != nil {
		t.Fatal(err)
	}
	h, logs, dbPath, stop := adminRun(t, sock)
	if c := healthz(t, h); c != http.StatusOK {
		t.Fatalf("health %d", c)
	}
	b, err := os.ReadFile(filepath.Join(dir, "admin.token"))
	if err != nil {
		t.Fatal(err)
	}
	token := strings.TrimSpace(string(b))
	if !regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`).MatchString(token) {
		t.Fatalf("SECURE: token %q", token)
	}
	if st, _ := os.Stat(filepath.Join(dir, "admin.token")); st.Mode().Perm() != 0o640 {
		t.Errorf("SECURE: token file mode %v", st.Mode())
	}
	c := http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", sock)
	}}}
	get := func(tok string) (int, string) {
		req, _ := http.NewRequest(http.MethodGet, "http://127.0.0.1:8445/admin/api/v1/overview", nil)
		if tok != "" {
			req.Header.Set("Lem-Admin", tok)
		}
		resp, err := c.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(body)
	}
	for _, bad := range []string{"", "1", "an-earlier-start-token", token[:42] + "x"} {
		if code, _ := get(bad); code != http.StatusUnauthorized {
			t.Errorf("SECURE: token %q: %d", bad, code)
		}
	}
	code, body := get(token)
	if code != http.StatusOK || strings.Contains(body, token) {
		t.Fatalf("with the token: %d", code)
	}
	stop()
	if strings.Contains(logs(), token) {
		t.Error("SECURE: the token is in lem-control's log")
	}
	if !strings.Contains(logs(), "admin dashboard listening") {
		t.Errorf("no start line in the log:\n%s", logs())
	}
	db, err := sql.Open("sqlite", "file:"+dbPath+"?mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var reasons []string
	rows, err := db.Query(`SELECT coalesce(reason,'') FROM audit_events WHERE type = 'admin.viewed'`)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var s string
		_ = rows.Scan(&s)
		reasons = append(reasons, s)
	}
	rows.Close()
	if want := "overview.uid" + strconv.Itoa(os.Getuid()); len(reasons) != 1 || reasons[0] != want {
		t.Errorf("SECURE: views %q, want one %q (refused requests unrecorded)", reasons, want)
	}
	var leak int
	_ = db.QueryRow(`SELECT count(*) FROM audit_events WHERE instr(coalesce(reason,''), ?) > 0`, token).Scan(&leak)
	if leak != 0 {
		t.Error("SECURE: the token is in the audit table")
	}
}

// A dashboard that cannot start never takes the public service with it
// (review M1): lem-control logs it loudly and serves without it.
func TestAdminFailureLeavesTheServiceUp(t *testing.T) {
	cases := map[string]func(t *testing.T) string{
		"a file at the socket's path": func(t *testing.T) string {
			dir := adminDir(t)
			p := filepath.Join(dir, "admin.sock")
			if err := os.WriteFile(p, []byte("keep"), 0o600); err != nil {
				t.Fatal(err)
			}
			return p
		},
		"no directory": func(t *testing.T) string { return filepath.Join(adminDir(t), "gone", "admin.sock") },
		"a directory it cannot write": func(t *testing.T) string {
			if os.Geteuid() == 0 {
				t.Skip("root writes any directory")
			}
			dir := adminDir(t)
			if err := os.Chmod(dir, 0o555); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { os.Chmod(dir, 0o755) })
			return filepath.Join(dir, "admin.sock")
		},
	}
	for name, mk := range cases {
		t.Run(name, func(t *testing.T) {
			sock := mk(t)
			h, logs, _, stop := adminRun(t, sock)
			if c := healthz(t, h); c != http.StatusOK {
				t.Fatalf("the public service: %d", c)
			}
			stop()
			if !strings.Contains(logs(), "the admin dashboard is OFF") {
				t.Errorf("no error logged:\n%s", logs())
			}
			if st, err := os.Lstat(sock); err == nil && st.Mode().Type() == fs.ModeSocket {
				t.Error("a socket was made")
			}
		})
	}
}
