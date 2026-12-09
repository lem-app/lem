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

package adminweb_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/adminweb"
	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/store"
)

const (
	clientSecret = "seed-oidc-client-secret-0001"
	turnSecret   = "seed-turn-shared-secret-0001"
	// testToken stands in for the token WriteToken makes at a start.
	testToken = "seedAdminAccessToken0123456789abcdefghijkl"
)

type fakeLive struct{ online []string }

func (f fakeLive) Counts() adminweb.LiveCounts {
	return adminweb.LiveCounts{Engines: len(f.online), Browsers: 2, Connections: 3, RelayOnly: 1, Operations: 0}
}
func (f fakeLive) OnlineMachines() []string             { return f.online }
func (f fakeLive) MachineConnections(string) (int, int) { return 2, 1 }
func (f fakeLive) Relay() adminweb.RelayState {
	return adminweb.RelayState{Enabled: true, Allowance: 7_000_000_000, Alert: "meter_silent", LastReport: time.Unix(1, 0)}
}

type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) Now() time.Time      { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *clock) Add(d time.Duration) { c.mu.Lock(); c.t = c.t.Add(d); c.mu.Unlock() }

type env struct {
	db    *store.DB
	seed  cptest.AdminSeed
	h     *adminweb.Handler
	door  http.Handler
	clock *clock
	cfg   *config.Config
}

func newEnv(t *testing.T, views func(*store.DB) adminweb.ViewRecorder, uiDir string) *env {
	t.Helper()
	path := filepath.Join(t.TempDir(), "cp.db")
	ctx := context.Background()
	db, err := store.Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	now := time.Date(2026, 12, 4, 14, 0, 0, 0, time.UTC)
	seed := cptest.SeedAdmin(t, db.SQL(), now)
	r, err := store.OpenReader(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.Close() })
	cfg := &config.Config{
		PublicOrigin: "https://app.lem.test", OriginSuffix: "lem.test", SignUp: config.SignUpAllowlist,
		SessionIdle: 7 * 24 * time.Hour, SessionAbsolute: 30 * 24 * time.Hour, ReauthWindow: 10 * time.Minute,
		Issuers: []config.Issuer{
			{Slug: "idp", URL: "https://idp.lem.test", ClientID: "cid", ClientSecret: clientSecret, EmailVerifiedTrusted: true},
			{Slug: "gh", URL: "https://github.lem.test", ClientID: "cid2", ClientSecret: clientSecret, Kind: config.KindGitHub},
		},
		TURN:  config.TURN{URLs: []string{"turns:turn.lem.test:443"}, Secret: turnSecret, TTL: 10 * time.Minute, Allowance: 7_000_000_000},
		Admin: config.Admin{Socket: "/run/lem-admin/admin.sock", RelayBudget: 1_000_000_000},
	}
	c := &clock{t: now}
	v := adminweb.AuditViews(db)
	if views != nil {
		v = views(db)
	}
	h, err := adminweb.New(adminweb.Options{Source: r, Views: v, Live: fakeLive{online: []string{seed.Machines[0]}}, Config: cfg,
		Version: "0.1.4", Commit: "abc1234", LatestEngineVersion: "v0.1.4", Started: now.Add(-time.Hour), UIDir: uiDir, Now: c.Now})
	if err != nil {
		t.Fatal(err)
	}
	return &env{db: db, seed: seed, h: h, door: adminweb.LoopbackDoor(h, testToken), clock: c, cfg: cfg}
}

type resp struct {
	status int
	header http.Header
	body   string
}

func (e *env) do(method, path string, hdr http.Header) resp {
	req := httptest.NewRequest(method, "http://127.0.0.1:8445"+path, nil)
	req.Host = "127.0.0.1:8445"
	req.Header.Set("Lem-Admin", testToken)
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	for k, vs := range hdr {
		req.Header.Del(k)
		for _, v := range vs {
			if v != "" {
				req.Header.Add(k, v)
			}
		}
	}
	if h := hdr.Get("Host"); h != "" {
		req.Host = h
	}
	w := httptest.NewRecorder()
	e.door.ServeHTTP(w, req)
	return resp{w.Code, w.Header(), w.Body.String()}
}

func (e *env) get(t *testing.T, path string) map[string]any {
	t.Helper()
	r := e.do(http.MethodGet, path, nil)
	if r.status != http.StatusOK {
		t.Fatalf("GET %s: %d %s", path, r.status, r.body)
	}
	var v map[string]any
	if err := json.Unmarshal([]byte(r.body), &v); err != nil {
		t.Fatalf("GET %s: %v", path, err)
	}
	return v
}

func (e *env) views(t *testing.T) int {
	t.Helper()
	var n int
	if err := e.db.SQL().QueryRow(`SELECT count(*) FROM audit_events WHERE type = 'admin.viewed'`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// SECURE: the loopback door (ADR-0012 §2.3), each rule alone: a request
// that is right in every way but one is refused, before anything is read
// or audited.
func TestDoor(t *testing.T) {
	e := newEnv(t, nil, "")
	api := "/admin/api/v1/overview"
	if r := e.do(http.MethodGet, api, nil); r.status != http.StatusOK {
		t.Fatalf("the right request: %d %s", r.status, r.body)
	}
	before := e.views(t)
	for _, c := range []struct {
		name   string
		method string
		path   string
		hdr    http.Header
		want   int
	}{
		{"DNS rebinding: a name", http.MethodGet, api, http.Header{"Host": {"evil.test:8445"}}, 421},
		{"a name resolving to loopback", http.MethodGet, api, http.Header{"Host": {"localtest.me:8445"}}, 421},
		{"a loopback-looking name", http.MethodGet, api, http.Header{"Host": {"127.0.0.1.evil.test"}}, 421},
		{"the public host", http.MethodGet, api, http.Header{"Host": {"app.lem.test"}}, 421},
		{"another loopback address", http.MethodGet, api, http.Header{"Host": {"127.0.0.2:8445"}}, 421},
		{"a page too", http.MethodGet, "/admin/", http.Header{"Host": {"evil.test"}}, 421},
		{"cross-site", http.MethodGet, api, http.Header{"Sec-Fetch-Site": {"cross-site"}}, 403},
		{"same-site (another localhost port)", http.MethodGet, api, http.Header{"Sec-Fetch-Site": {"same-site"}}, 403},
		{"two Sec-Fetch-Site", http.MethodGet, api, http.Header{"Sec-Fetch-Site": {"same-origin", "cross-site"}}, 403},
		{"another origin", http.MethodGet, api, http.Header{"Origin": {"http://127.0.0.1:9999"}}, 403},
		{"the public origin", http.MethodGet, api, http.Header{"Origin": {"https://app.lem.test"}}, 403},
		{"Origin null", http.MethodGet, api, http.Header{"Origin": {"null"}}, 403},
		{"no token", http.MethodGet, api, http.Header{"Lem-Admin": {""}}, 401},
		{"the old fixed header", http.MethodGet, api, http.Header{"Lem-Admin": {"1"}}, 401},
		{"a wrong token", http.MethodGet, api, http.Header{"Lem-Admin": {"seedAdminAccessToken0123456789abcdefghijkX"}}, 401},
		{"the token's prefix", http.MethodGet, api, http.Header{"Lem-Admin": {testToken[:20]}}, 401},
		{"the token and more", http.MethodGet, api, http.Header{"Lem-Admin": {testToken + "x"}}, 401},
		{"the token twice", http.MethodGet, api, http.Header{"Lem-Admin": {testToken, testToken}}, 401},
		{"the token as a query", http.MethodGet, api + "?token=" + testToken, http.Header{"Lem-Admin": {""}}, 401},
		{"POST", http.MethodPost, api, nil, 405},
		{"PUT", http.MethodPut, api, nil, 405},
		{"DELETE", http.MethodDelete, "/admin/api/v1/users/" + e.seed.Users[0], nil, 405},
		{"PATCH", http.MethodPatch, api, nil, 405},
		{"OPTIONS (a preflight)", http.MethodOptions, api, http.Header{"Origin": {"http://127.0.0.1:8445"},
			"Access-Control-Request-Method": {"GET"}, "Access-Control-Request-Headers": {"lem-admin"}}, 405},
	} {
		r := e.do(c.method, c.path, c.hdr)
		if r.status != c.want {
			t.Errorf("SECURE: %s: %d, want %d", c.name, r.status, c.want)
		}
		for k := range r.header {
			if strings.HasPrefix(strings.ToLower(k), "access-control-") {
				t.Errorf("SECURE: %s: a CORS header %s", c.name, k)
			}
		}
		if strings.Contains(r.body, e.seed.Users[0]) {
			t.Errorf("SECURE: %s: data in a refusal", c.name)
		}
	}
	if n := e.views(t); n != before {
		t.Errorf("SECURE: refused requests were audited: %d views, were %d", n, before)
	}
	// What a browser sends through the tunnel passes: no Sec-Fetch-Site
	// (curl), none (typed), the matching Origin; localhost and [::1].
	for _, hdr := range []http.Header{
		{"Sec-Fetch-Site": {""}},
		{"Sec-Fetch-Site": {"none"}},
		{"Origin": {"http://127.0.0.1:8445"}},
		{"Host": {"localhost:8445"}, "Origin": {"http://localhost:8445"}},
		{"Host": {"[::1]:8445"}},
		{"Host": {"127.0.0.1"}},
	} {
		if r := e.do(http.MethodGet, api, hdr); r.status != http.StatusOK {
			t.Errorf("%v: %d %s", hdr, r.status, r.body)
		}
	}
	// A page needs no Lem-Admin (a navigation cannot send it).
	if r := e.do(http.MethodGet, "/admin/users", http.Header{"Lem-Admin": {""}}); r.status != http.StatusOK {
		t.Errorf("a page: %d", r.status)
	}
}

// SECURE: the door alone, around a handler that would answer anything:
// each of its rules refuses by itself (the handler's own GET-only routes
// are tested in TestHandlerIsReadOnly).
func TestDoorAlone(t *testing.T) {
	answer := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(299) })
	open := adminweb.LoopbackDoor(answer, testToken)
	good := func(method string) *http.Request {
		r := httptest.NewRequest(method, "http://127.0.0.1:8445/admin/api/v1/overview", nil)
		r.Host = "127.0.0.1:8445"
		r.Header.Set("Lem-Admin", testToken)
		r.Header.Set("Sec-Fetch-Site", "same-origin")
		r.Header.Set("Origin", "http://127.0.0.1:8445")
		return r
	}
	code := func(r *http.Request) int {
		w := httptest.NewRecorder()
		open.ServeHTTP(w, r)
		return w.Code
	}
	if c := code(good(http.MethodGet)); c != 299 {
		t.Fatalf("the right request: %d", c)
	}
	if c := code(good(http.MethodHead)); c != 299 {
		t.Fatalf("HEAD: %d", c)
	}
	for _, c := range []struct {
		name string
		mod  func(*http.Request)
		want int
	}{
		{"Host", func(r *http.Request) { r.Host = "rebind.evil.test:8445" }, 421},
		{"Sec-Fetch-Site", func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") }, 403},
		{"Origin", func(r *http.Request) { r.Header.Set("Origin", "http://evil.test") }, 403},
		{"Origin of another port", func(r *http.Request) { r.Header.Set("Origin", "http://127.0.0.1:1234") }, 403},
		{"no token", func(r *http.Request) { r.Header.Del("Lem-Admin") }, 401},
		{"a wrong token", func(r *http.Request) { r.Header.Set("Lem-Admin", "1") }, 401},
		{"POST", func(r *http.Request) { r.Method = http.MethodPost }, 405},
		{"OPTIONS", func(r *http.Request) { r.Method = http.MethodOptions }, 405},
		{"DELETE", func(r *http.Request) { r.Method = http.MethodDelete }, 405},
	} {
		r := good(http.MethodGet)
		c.mod(r)
		if got := code(r); got != c.want {
			t.Errorf("SECURE: the door let %s through: %d, want %d", c.name, got, c.want)
		}
	}
	// Without a token (none written) no API request passes, whatever it
	// sends.
	for _, v := range []string{"", "1", "x", " "} {
		r := good(http.MethodGet)
		r.Header.Set("Lem-Admin", v)
		w := httptest.NewRecorder()
		adminweb.LoopbackDoor(answer, "").ServeHTTP(w, r)
		if w.Code != http.StatusUnauthorized {
			t.Errorf("SECURE: a door without a token let %q through: %d", v, w.Code)
		}
	}
}

// SECURE: every admin response, refusals included, forbids framing and
// other origins' scripts, styles and connections, and is not cached.
func TestSecurityHeaders(t *testing.T) {
	ui := t.TempDir()
	if err := os.WriteFile(filepath.Join(ui, "admin.html"), []byte("<!doctype html><title>admin</title>"), 0o644); err != nil {
		t.Fatal(err)
	}
	e := newEnv(t, nil, ui)
	for _, c := range []struct {
		path string
		hdr  http.Header
	}{
		{"/admin/", nil}, {"/admin/users", nil}, {"/admin/api/v1/overview", nil}, {"/admin/api/v1/nope", nil},
		{"/admin/api/v1/overview", http.Header{"Host": {"evil.test"}}},
		{"/admin/api/v1/overview", http.Header{"Sec-Fetch-Site": {"cross-site"}}},
	} {
		r := e.do(http.MethodGet, c.path, c.hdr)
		csp := r.header.Get("Content-Security-Policy")
		for _, want := range []string{"frame-ancestors 'none'", "default-src 'none'", "script-src 'self'", "connect-src 'self'",
			"base-uri 'none'", "form-action 'none'"} {
			if !strings.Contains(csp, want) {
				t.Errorf("SECURE: %s: CSP %q lacks %q", c.path, csp, want)
			}
		}
		if strings.Contains(csp, "unsafe") || strings.Contains(csp, "http") {
			t.Errorf("SECURE: %s: CSP allows %q", c.path, csp)
		}
		for k, v := range map[string]string{"X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff",
			"Referrer-Policy": "no-referrer", "Cache-Control": "no-store", "Cross-Origin-Resource-Policy": "same-origin"} {
			if got := r.header.Get(k); got != v {
				t.Errorf("SECURE: %s: %s = %q, want %q", c.path, k, got, v)
			}
		}
	}
}

// crawl requests every endpoint, with every seeded id, as the pages do.
func (e *env) crawl(t *testing.T) map[string]string {
	t.Helper()
	paths := []string{"service", "overview", "overview?window=7d", "overview?window=30d", "users", "users?sort=relay&order=desc",
		"users?status=disabled", "users?sort=email&order=asc", "machines", "machines?online=1", "machines?status=revoked",
		"machines?search=seed", "machines?sort=name&order=asc", "machines?sort=owner", "enrollments",
		"enrollments?status=pending", "signups", "relay", "relay?month=" + e.seed.Month, "audit", "audit?group=all",
		"audit?group=security", "audit?user=" + e.seed.Users[0], "system", "reports", "reports?offset=1&limit=1"}
	for _, u := range e.seed.Users {
		paths = append(paths, "users/"+u, "audit?user="+u)
	}
	for _, m := range e.seed.Machines {
		paths = append(paths, "machines/"+m, "machines?owner="+e.seed.Users[0], "audit?machine="+m)
	}
	for _, en := range e.seed.Enrollments {
		paths = append(paths, "enrollments?id="+en, "audit?enrollment="+en)
	}
	for _, en := range e.seed.Entries {
		paths = append(paths, "signups/entries/"+en+"/email")
	}
	for _, rp := range e.seed.Reports {
		paths = append(paths, "reports/"+rp+"/text")
	}
	out := map[string]string{}
	for _, p := range paths {
		r := e.do(http.MethodGet, "/admin/api/v1/"+p, nil)
		if r.status != http.StatusOK {
			t.Fatalf("GET %s: %d %s", p, r.status, r.body)
		}
		if !json.Valid([]byte(r.body)) || r.header.Get("Content-Type") != "application/json" {
			t.Fatalf("GET %s: not JSON", p)
		}
		out[p] = r.body
	}
	return out
}

// SECURE: no response carries a secret, in any encoding (docs/design/
// admin.md §8): session, enrollment and continuity hashes, codes,
// challenges, keys, the PKCE verifier, relay handles, the TURN and client
// secrets, workspace tabs, resource names. No response carries a person's
// address. A user's email appears beside that user's id (the operator's
// decisions of 2026-12-06: the Users list, then every list and page that
// shows a user id), in the field named for it, and in one revealed allowlist
// row; an invited person's address only in its revealed row. A machine's
// name appears beside that machine's id, likewise; its names at an event
// only on the User and Machine pages. Names appear on the User page of
// their own user only.
func TestNoSecretsOrPersonalData(t *testing.T) {
	e := newEnv(t, nil, "")
	bodies := e.crawl(t)
	for _, v := range leaks(e, bodies) {
		t.Error(v)
	}
	var inAudit int
	if err := e.db.SQL().QueryRow(`SELECT count(*) FROM audit_events WHERE instr(coalesce(reason,'') || coalesce(tenant_id,'') ||
		coalesce(machine_id,'') || coalesce(enrollment_id,'') || coalesce(allowlist_id,''), ?) > 0`, testToken).Scan(&inAudit); err != nil ||
		inAudit != 0 {
		t.Errorf("SECURE: the token is in %d audit rows (%v)", inAudit, err)
	}
	if !strings.Contains(bodies["reports/"+e.seed.Reports[1]+"/text"], "fake login � page") {
		t.Errorf("the revealed text is not made printable: %s", bodies["reports/"+e.seed.Reports[1]+"/text"])
	}
	// And the pages that show them do: the control above is not vacuous.
	for p, want := range map[string][]string{
		"users/" + e.seed.Users[0]:       {e.seed.Emails[0], e.seed.Aliases[0], e.seed.OldName},
		"users":                          {e.seed.Emails[0], e.seed.Emails[1], e.seed.Emails[2]},
		"machines":                       {e.seed.Emails[0], e.seed.Emails[1], e.seed.Aliases[0], e.seed.Aliases[1]},
		"machines/" + e.seed.Machines[0]: {e.seed.Emails[0], e.seed.Aliases[0], e.seed.OldName},
		"enrollments":                    {e.seed.Emails[0], e.seed.Emails[1], e.seed.Aliases[0], e.seed.Aliases[1]},
		"signups":                        {e.seed.Emails[0], e.seed.Emails[1], e.seed.Emails[2]},
		"relay":                          {e.seed.Emails[0], e.seed.Emails[1], e.seed.Emails[2]},
		"reports":                        {e.seed.Emails[0], e.seed.Emails[1]},
		"audit":                          {e.seed.Emails[0], e.seed.Aliases[0]},
		"signups/entries/" + e.seed.Entries[1] + "/email": {e.seed.OldEntryEmail},
	} {
		for _, w := range want {
			if !strings.Contains(bodies[p], `"`+w+`"`) {
				t.Errorf("%s lacks %q", p, w)
			}
		}
	}
}

// emailBeside is, for each field that may carry a user's email, the field
// beside it that holds that user's id; nameBeside likewise for a machine's
// name. Any other place an email or a machine name appears is a leak.
var (
	emailBeside = map[string]string{"email": "id", "owner_email": "owner_user_id", "actor_email": "actor_user_id",
		"approver_email": "approver_user_id", "user_email": "user_id", "reporter_email": "reporter_user_id",
		"subject_email": "subject_user_id"}
	nameBeside = map[string]string{"name": "id", "alias": "id", "machine_name": "machine_id",
		"replaces_machine_name": "replaces_machine_id"}
	// named lists the endpoints that show user or machine ids, and so may
	// carry an email or a machine name beside one. Every other response
	// (service and system, the overview, a report's revealed text, an
	// endpoint added later) carries none, however placed; an allowlist
	// entry's revealed row its own address only.
	named = map[string]bool{"users": true, "users/{id}": true, "machines": true, "machines/{id}": true,
		"enrollments": true, "signups": true, "relay": true, "reports": true, "audit": true}
)

// endpoint is p without its query, an id in place of its second part:
// users/u_1?x=y is users/{id}.
func endpoint(p string) string {
	p, _, _ = strings.Cut(p, "?")
	if a, _, ok := strings.Cut(p, "/"); ok && strings.Count(p, "/") == 1 {
		return a + "/{id}"
	}
	return p
}

// placed lists each seeded email and machine name in body that is not where
// it may be: on an endpoint of named, as the whole value of a field of
// emailBeside (nameBeside) whose neighbour is its own user's (machine's) id
// now. A machine's names at an event (alias, previous_alias beside
// machine_id), an old name among them, are allowed on a detail page only;
// an allowlist entry's own address, never a user's now or an invited
// person's, in its revealed row only. A body that is not JSON is a leak
// wherever it carries one.
func placed(e *env, p, body string) []string {
	var out []string
	detail := endpoint(p) == "users/{id}" || endpoint(p) == "machines/{id}"
	type mark struct {
		kind, text, id string // id: the user's or machine's whose it is now; "" if none's
		beside         map[string]string
	}
	var marks []mark
	emails := append(slices.Clone(e.seed.Emails), e.seed.EntryEmails...)
	for i, em := range emails {
		if slices.Index(emails, em) < i || slices.ContainsFunc(e.seed.Entries, func(en string) bool {
			return p == "signups/entries/"+en+"/email" && e.seed.EntryEmails[slices.Index(e.seed.Entries, en)] == em
		}) {
			continue
		}
		id := ""
		if i < len(e.seed.Users) {
			id = e.seed.Users[i]
		}
		marks = append(marks, mark{"email", em, id, emailBeside})
	}
	for i, a := range e.seed.Aliases {
		marks = append(marks, mark{"machine name", a, e.seed.Machines[i], nameBeside})
	}
	marks = append(marks, mark{"machine name", e.seed.OldName, e.seed.Machines[0], nil})
	var v any
	if err := json.Unmarshal([]byte(body), &v); err != nil {
		for _, m := range marks {
			if strings.Contains(strings.ToLower(body), strings.ToLower(m.text)) {
				out = append(out, fmt.Sprintf("SECURE: %s (not JSON) carries the %s %s", p, m.kind, m.text))
			}
		}
		return out
	}
	check := func(s string, obj map[string]any, key string) {
		for _, m := range marks {
			if !strings.Contains(strings.ToLower(s), strings.ToLower(m.text)) {
				continue
			}
			ok := obj != nil && s == m.text && m.id != "" && named[endpoint(p)] &&
				(m.beside[key] != "" && obj[m.beside[key]] == m.id ||
					m.kind == "machine name" && detail && (key == "alias" || key == "previous_alias") && obj["machine_id"] == m.id)
			if !ok {
				out = append(out, fmt.Sprintf("SECURE: %s carries the %s %s in %q", p, m.kind, m.text, key))
			}
		}
	}
	var walk func(v any)
	walk = func(v any) {
		switch v := v.(type) {
		case map[string]any:
			for k, c := range v {
				check(k, nil, k)
				if s, ok := c.(string); ok {
					check(s, v, k)
				} else {
					walk(c)
				}
			}
		case []any:
			for _, c := range v {
				if s, ok := c.(string); ok {
					check(s, nil, "")
				} else {
					walk(c)
				}
			}
		case string:
			check(v, nil, "")
		}
	}
	walk(v)
	return out
}

// leaks lists what the responses carry that they may not: a secret, an
// address, an email or a machine name anywhere but beside its own id on a
// page that shows ids (and an entry's own address in its revealed row), a
// name outside its own User page, a report's text outside its reveal.
func leaks(e *env, bodies map[string]string) []string {
	var out []string
	secrets := append(append([]string{}, e.seed.Secrets...), clientSecret, turnSecret, testToken)
	for p, b := range bodies {
		for _, s := range secrets {
			if strings.Contains(b, s) {
				out = append(out, fmt.Sprintf("SECURE: %s carries the secret %q", p, s))
			}
		}
		for _, a := range e.seed.Addresses {
			if strings.Contains(b, `"`+a+`"`) || strings.Contains(b, a+`/`) && !strings.Contains(b, a+`/24`) {
				out = append(out, fmt.Sprintf("SECURE: %s carries the address %s", p, a))
			}
		}
		out = append(out, placed(e, p, b)...)
		for i, n := range e.seed.Names {
			if strings.Contains(b, n) && p != "users/"+e.seed.Users[i] {
				out = append(out, fmt.Sprintf("SECURE: %s carries the name %q", p, n))
			}
		}
		for i, w := range e.seed.ReportTexts {
			if strings.Contains(b, w[:16]) && p != "reports/"+e.seed.Reports[i]+"/text" {
				out = append(out, fmt.Sprintf("SECURE: %s carries report %d's text", p, i))
			}
		}
		if strings.ContainsRune(b, '‮') || strings.Contains(strings.ToLower(b), `‮`) {
			out = append(out, fmt.Sprintf("SECURE: %s carries a bidirectional override", p))
		}
	}
	return out
}

// The Users list shows each user's email beside the id (the operator's
// decision of 2026-12-06), and its email search matches a part of an
// address, case-insensitively.
func TestUsersListShowsEmails(t *testing.T) {
	e := newEnv(t, nil, "")
	l := e.get(t, "/admin/api/v1/users?limit=100")
	got := map[string]string{}
	for _, it := range l["items"].([]any) {
		row := it.(map[string]any)
		got[row["id"].(string)], _ = row["email"].(string)
		if _, ok := row["display_name"]; ok {
			t.Errorf("a Users row carries a name: %v", row)
		}
	}
	for i, u := range e.seed.Users {
		if got[u] != e.seed.Emails[i] {
			t.Errorf("user %s: email %q, want %q", u, got[u], e.seed.Emails[i])
		}
	}
	for q, want := range map[string]int{"seed-person-1@lem.test": 1, "SEED-PERSON-1": 1, "@lem.test": len(e.seed.Users),
		"seed-invited": 0, "nobody": 0} {
		r := e.get(t, "/admin/api/v1/users?email="+url.QueryEscape(q))
		items := r["items"].([]any)
		if len(items) != want || r["total"].(float64) != float64(want) {
			t.Errorf("email search %q: %d users, want %d", q, len(items), want)
		}
		if want == 1 && items[0].(map[string]any)["id"] != e.seed.Users[1] {
			t.Errorf("email search %q found %v", q, items[0])
		}
	}
}

// SECURE: the narrowed control is not vacuous: with emails and machine
// names allowed beside their own ids, each planted anywhere else is still
// caught: in a response that shows no ids (service, the overview, the
// system page, a revealed row or text), even beside its own id; in another
// field (a key, a reason, the audit log's names at the event); as part of a
// value; beside another user's or machine's id; a machine's old name where
// its name now goes; a bound entry's own address, or an invited person's,
// in any list; a name in the Users list.
func TestPersonalDataCheckCatchesAPlant(t *testing.T) {
	e := newEnv(t, nil, "")
	bodies := e.crawl(t)
	if l := leaks(e, bodies); len(l) != 0 {
		t.Fatalf("leaks before planting: %v", l)
	}
	em, al, old := e.seed.Emails, e.seed.Aliases, e.seed.OldName
	invited := em[len(em)-1]
	q := func(s string) string { return `"` + s + `"` }
	// pair is an object's first field preceded by an id and its own email or
	// name: placed as on a page that shows ids.
	pair := func(id, key, v string) string { return `{"id":` + q(id) + `,` + q(key) + `:` + q(v) + `,"` }
	u, m := e.seed.Users, e.seed.Machines
	for _, plant := range []struct{ path, from, to string }{
		// Where no email or machine name belongs, even beside its own id.
		{"overview", `"`, `"` + em[0]},
		{"overview", `"`, `"` + al[0]},
		{"system", `"`, `"` + em[1]},
		{"service", `{"`, pair(u[0], "email", em[0])},
		{"overview", `{"`, pair(u[0], "email", em[0])},
		{"overview", `{"`, pair(m[0], "name", al[0])},
		{"system", `{"`, pair(u[1], "email", em[1])},
		{"reports/" + e.seed.Reports[0] + "/text", `{"`, pair(u[0], "email", em[0])},
		{"signups/entries/" + e.seed.Entries[0] + "/email", `{"`, `{"user_id":` + q(u[1]) + `,"user_email":` + q(em[1]) + `,"`},
		{"machines", `"`, `"` + em[0]},
		{"relay", `"`, `"` + strings.ToUpper(em[2])},
		{"reports", `"reason":"phishing"`, `"reason":` + q(em[2])},
		{"audit", `"reason":"seed"`, `"reason":` + q(al[0])},
		// The audit log, a list, shows no machine's name at the event; an
		// old name is never shown as a machine's name now.
		{"audit", `"alias":""`, `"alias":` + q(al[0])},
		{"audit?machine=" + e.seed.Machines[0], `"alias":""`, `"alias":` + q(al[0])},
		{"audit", `"previous_alias":""`, `"previous_alias":` + q(old)},
		{"audit?machine=" + e.seed.Machines[0], `"previous_alias":""`, `"previous_alias":` + q(old)},
		{"machines", `"name":` + q(al[0]), `"name":` + q(old)},
		{"machines/" + e.seed.Machines[0], `"name":` + q(al[0]), `"name":` + q(old)},
		{"enrollments", `"machine_name":` + q(al[0]), `"machine_name":` + q(old)},
		{"audit", `"machine_name":` + q(al[0]), `"machine_name":` + q(old)},
		// Beside another user's or machine's id.
		{"machines", q(em[0]), q(em[1])},
		{"machines/" + e.seed.Machines[0], q(em[0]), q(em[2])},
		{"machines", q(al[0]), q(al[1])},
		{"enrollments", q(em[0]), q(em[2])},
		{"enrollments", q(al[1]), q(al[0])},
		{"relay", q(em[1]), q(em[0])},
		{"reports", q(em[1]), q(em[0])},
		{"signups", q(em[2]), q(em[0])},
		{"audit", q(em[0]), q(em[1])},
		{"audit", q(al[0]), q(al[1])},
		{"users/" + e.seed.Users[0], q(al[0]), q(al[1])},
		// In the right field, but more than the value.
		{"machines", q(em[0]), q(em[0] + " " + em[1])},
		{"relay", q(em[2]), q(strings.ToUpper(em[2]))},
		// An email where a name goes, a name where an email goes.
		{"users", q(em[0]), q(al[0])},
		{"machines", q(al[0]), q(em[0])},
		// An invited person's address, never a user's, in any list; nor a
		// bound entry's own address, which is not its user's email now.
		{"signups", `"user_email":""`, `"user_email":` + q(invited)},
		{"users", q(em[0]), q(invited)},
		{"signups", q(em[1]), q(e.seed.OldEntryEmail)},
		{"users", q(em[1]), q(e.seed.OldEntryEmail)},
		{"users/" + u[1], q(em[1]), q(e.seed.OldEntryEmail)},
		{"users", `"`, `"` + e.seed.Names[0]},
	} {
		if !strings.Contains(bodies[plant.path], plant.from) {
			t.Fatalf("%s has no %s to plant in", plant.path, plant.from)
		}
		planted := maps.Clone(bodies)
		planted[plant.path] = strings.Replace(planted[plant.path], plant.from, plant.to, 1)
		if len(leaks(e, planted)) == 0 {
			t.Errorf("SECURE: %s replaced by %s in %s went unnoticed", plant.from, plant.to, plant.path)
		}
	}
}

// Wherever a list or page shows a user's or a machine's id, the user's
// email or the machine's name is beside it (the operator's decisions of
// 2026-12-06). The Machines list's search matches a part of a machine's
// name or of its owner's email, case-insensitively, and is audited as its
// own view, without what was searched for.
func TestEmailsAndNamesBesideIDs(t *testing.T) {
	e := newEnv(t, nil, "")
	row := func(items any, key, id string) map[string]any {
		t.Helper()
		for _, it := range items.([]any) {
			if r := it.(map[string]any); r[key] == id {
				return r
			}
		}
		t.Fatalf("no row with %s %s in %v", key, id, items)
		return nil
	}
	m := row(e.get(t, "/admin/api/v1/machines")["items"], "id", e.seed.Machines[1])
	if m["name"] != e.seed.Aliases[1] || m["owner_email"] != e.seed.Emails[1] {
		t.Errorf("machine row %v", m)
	}
	md := e.get(t, "/admin/api/v1/machines/"+e.seed.Machines[0])
	if mm := md["machine"].(map[string]any); mm["name"] != e.seed.Aliases[0] || mm["owner_email"] != e.seed.Emails[0] {
		t.Errorf("machine page %v", mm)
	}
	if en := md["enrollment"].(map[string]any); en["approver_email"] != e.seed.Emails[0] || en["machine_name"] != e.seed.Aliases[0] {
		t.Errorf("machine page's enrollment %v", en)
	}
	en := row(e.get(t, "/admin/api/v1/enrollments")["items"], "id", e.seed.Enrollments[1])
	if en["approver_email"] != e.seed.Emails[1] || en["machine_name"] != e.seed.Aliases[1] {
		t.Errorf("enrollment row %v", en)
	}
	s := e.get(t, "/admin/api/v1/signups")
	// A bound entry shows its user's email now, not its own address (the
	// provider's address for the user changed after binding).
	if r := row(s["entries"], "id", e.seed.Entries[1]); r["user_email"] != e.seed.Emails[1] {
		t.Errorf("allowlist row %v", r)
	}
	if r := e.get(t, "/admin/api/v1/signups/entries/"+e.seed.Entries[1]+"/email"); r["email"] != e.seed.OldEntryEmail {
		t.Errorf("the entry's own address: %v", r)
	}
	if r := row(s["entries"], "id", e.seed.Entries[3]); r["user_email"] != "" || r["user_id"] != "" {
		t.Errorf("an invitation never bound shows a user: %v", r)
	}
	if r := row(e.get(t, "/admin/api/v1/relay")["users"], "user_id", e.seed.Users[2]); r["user_email"] != e.seed.Emails[2] {
		t.Errorf("relay row %v", r)
	}
	if r := row(e.get(t, "/admin/api/v1/reports")["items"], "id", e.seed.Reports[0]); r["reporter_email"] != e.seed.Emails[1] ||
		r["subject_email"] != e.seed.Emails[0] {
		t.Errorf("report row %v", r)
	}
	ev := row(e.get(t, "/admin/api/v1/audit?type=machine.enrolled")["items"], "machine_id", e.seed.Machines[0])
	if ev["actor_email"] != e.seed.Emails[0] || ev["machine_name"] != e.seed.Aliases[0] || ev["alias"] != "" {
		t.Errorf("audit row %v", ev)
	}
	// A rename: the log shows the machine's name now and neither name at
	// the event; the User and Machine pages show both.
	for _, p := range []string{"audit?type=machine.renamed", "audit?machine=" + e.seed.Machines[0], "audit?user=" + e.seed.Users[0]} {
		ev := row(e.get(t, "/admin/api/v1/"+p)["items"], "type", "machine.renamed")
		if ev["machine_name"] != e.seed.Aliases[0] || ev["alias"] != "" || ev["previous_alias"] != "" {
			t.Errorf("SECURE: %s shows a machine's names at the event: %v", p, ev)
		}
	}
	for _, p := range []string{"users/" + e.seed.Users[0], "machines/" + e.seed.Machines[0]} {
		ev := row(e.get(t, "/admin/api/v1/"+p)["events"], "type", "machine.renamed")
		if ev["machine_name"] != e.seed.Aliases[0] || ev["alias"] != e.seed.Aliases[0] || ev["previous_alias"] != e.seed.OldName {
			t.Errorf("%s's rename: %v", p, ev)
		}
	}

	// A machine's name with spaces.
	if _, err := e.db.SQL().Exec(`UPDATE machines SET alias = 'Studio Mac mini' WHERE id = ?`, e.seed.Machines[1]); err != nil {
		t.Fatal(err)
	}
	var lastID int64
	if err := e.db.SQL().QueryRow(`SELECT max(id) FROM audit_events`).Scan(&lastID); err != nil {
		t.Fatal(err)
	}
	before := e.views(t)
	searches := map[string][]string{
		"seed-alias-0": {e.seed.Machines[0]}, "SEED-ALIAS": {e.seed.Machines[0]}, "Seed-Person-0@": {e.seed.Machines[0]},
		"person-1": {e.seed.Machines[1]}, "seed-person": e.seed.Machines, "mac MINI": {e.seed.Machines[1]}, "studio mac": {e.seed.Machines[1]},
		"seed%": nil, "seed-alias-1": nil, "mac  mini": nil,
	}
	for q, want := range searches {
		l := e.get(t, "/admin/api/v1/machines?search="+url.QueryEscape(q))
		var got []string
		for _, it := range l["items"].([]any) {
			got = append(got, it.(map[string]any)["id"].(string))
		}
		slices.Sort(got)
		if !slices.Equal(got, want) || l["total"].(float64) != float64(len(want)) {
			t.Errorf("machines searched for %q: %v, want %v", q, got, want)
		}
	}
	// SECURE: the searches are one view, with no subject, and nothing
	// searched for is in any audit row they wrote.
	var n int
	if err := e.db.SQL().QueryRow(`SELECT count(*) FROM audit_events WHERE type = 'admin.viewed' AND reason = 'machine_search'
		AND actor_user_id IS NULL AND tenant_id IS NULL AND machine_id IS NULL AND enrollment_id IS NULL AND session_sid IS NULL
		AND kid IS NULL AND allowlist_id IS NULL AND client_ip IS NULL AND alias IS NULL AND previous_alias IS NULL`).
		Scan(&n); err != nil || n != 1 || e.views(t) != before+1 {
		t.Errorf("SECURE: machine searches recorded as %d machine_search views without a subject (%v), %d views in all", n, err,
			e.views(t)-before)
	}
	rows, err := e.db.SQL().Query(`SELECT * FROM audit_events WHERE id > ?`, lastID)
	if err != nil {
		t.Fatal(err)
	}
	cols, _ := rows.Columns()
	for rows.Next() {
		vals := make([]sql.RawBytes, len(cols))
		ptrs := make([]any, len(cols))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			t.Fatal(err)
		}
		for i, v := range vals {
			for q := range searches {
				if strings.Contains(strings.ToLower(string(v)), strings.ToLower(q)) {
					t.Errorf("SECURE: the search %q is in the audit row's %s: %q", q, cols[i], v)
				}
			}
		}
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		t.Fatal(err)
	}

	// Sorts, each to an order no other gives: by enrollment Machines[0]
	// first; Machines[0] renamed to come after Machines[1] by name, and
	// owned by the user whose email comes last. Users by email: Users[0],
	// [1], [2]; by creation Users[1] is the oldest.
	for _, q := range []string{`UPDATE machines SET alias = 'studio-box' WHERE id = ?1`,
		`UPDATE machines SET owner_user_id = CASE id WHEN ?1 THEN ?2 ELSE ?3 END`} {
		if _, err := e.db.SQL().Exec(q, e.seed.Machines[0], e.seed.Users[1], e.seed.Users[0]); err != nil {
			t.Fatal(err)
		}
	}
	m0, m1 := e.seed.Machines[0], e.seed.Machines[1]
	u0, u1, u2 := e.seed.Users[0], e.seed.Users[1], e.seed.Users[2]
	for _, c := range []struct {
		path string
		want []string
	}{
		{"machines?sort=enrolled&order=asc", []string{m0, m1}}, {"machines?sort=enrolled&order=desc", []string{m1, m0}},
		{"machines?sort=name&order=asc", []string{m1, m0}}, {"machines?sort=name&order=desc", []string{m0, m1}},
		{"machines?sort=owner&order=asc", []string{m1, m0}}, {"machines?sort=owner&order=desc", []string{m0, m1}},
		{"users?sort=created&order=asc", []string{u1, u0, u2}}, {"users?sort=created&order=desc", []string{u2, u0, u1}},
		{"users?sort=email&order=asc", []string{u0, u1, u2}}, {"users?sort=email&order=desc", []string{u2, u1, u0}},
	} {
		var got []string
		for _, it := range e.get(t, "/admin/api/v1/"+c.path)["items"].([]any) {
			got = append(got, it.(map[string]any)["id"].(string))
		}
		if !slices.Equal(got, c.want) {
			t.Errorf("%s: %v, want %v", c.path, got, c.want)
		}
	}

	// A user or machine no longer there: the id alone.
	if _, err := e.db.SQL().Exec(`INSERT INTO audit_events (at, type, actor_user_id, machine_id, reason)
		VALUES (?, 'machine.renamed', 'u_gone', 'm_gone', 'seed')`, e.clock.Now().Unix()); err != nil {
		t.Fatal(err)
	}
	if r := row(e.get(t, "/admin/api/v1/audit?type=machine.renamed")["items"], "actor_user_id", "u_gone"); r["actor_email"] != "" ||
		r["machine_id"] != "m_gone" || r["machine_name"] != "" {
		t.Errorf("an event of a user and a machine gone: %v", r)
	}
}

// SECURE: a machine's name is its owner's words and an email the
// provider's: a name made of markup reaches the pages as JSON text, its
// angle brackets escaped, never as markup (the pages render it as text:
// web/dashboard/src/admin/pages/Machines.test.tsx).
func TestHostileNameIsText(t *testing.T) {
	e := newEnv(t, nil, "")
	hostile := `<img src=x onerror=alert(1)>`
	if _, err := e.db.SQL().Exec(`UPDATE machines SET alias = ? WHERE id = ?`, hostile, e.seed.Machines[0]); err != nil {
		t.Fatal(err)
	}
	if _, err := e.db.SQL().Exec(`UPDATE users SET email = ? WHERE id = ?`, `"><script>x</script>@example.com`, e.seed.Users[0]); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{"machines", "machines/" + e.seed.Machines[0], "enrollments", "audit", "relay", "users",
		"machines?search=" + url.QueryEscape("<img")} {
		r := e.do(http.MethodGet, "/admin/api/v1/"+p, nil)
		if r.status != http.StatusOK || r.header.Get("Content-Type") != "application/json" ||
			r.header.Get("X-Content-Type-Options") != "nosniff" {
			t.Fatalf("%s: %d %q", p, r.status, r.header.Get("Content-Type"))
		}
		if strings.Contains(r.body, "<") || strings.Contains(r.body, ">") {
			t.Errorf("SECURE: %s carries markup unescaped: %s", p, r.body)
		}
		if !strings.Contains(r.body, `\u003cimg src=x onerror=alert(1)\u003e`) && !strings.Contains(r.body, `\u003cscript\u003e`) {
			t.Errorf("%s lacks the escaped name or email", p)
		}
	}
}

// SECURE: a machine's name may predate today's label grammar (audit.go):
// each page shows it, now and at an event, with every character the
// display-text rule refuses (a right-to-left override, an isolate, a
// control, a newline) as U+FFFD, as a report's text is shown.
func TestNamesShownPrintable(t *testing.T) {
	e := newEnv(t, nil, "")
	now, then := "invoice\u202Egpj.exe\n", "old\u2066name\u0007"
	if _, err := e.db.SQL().Exec(`UPDATE machines SET alias = ? WHERE id = ?`, now, e.seed.Machines[0]); err != nil {
		t.Fatal(err)
	}
	if _, err := e.db.SQL().Exec(`UPDATE audit_events SET alias = ?, previous_alias = ? WHERE type = 'machine.renamed'`, now, then); err != nil {
		t.Fatal(err)
	}
	if _, err := e.db.SQL().Exec(`UPDATE enrollments SET replaces_machine_id = ? WHERE id = ?`, e.seed.Machines[0], e.seed.Enrollments[2]); err != nil {
		t.Fatal(err)
	}
	shownNow, shownThen := "\"invoice\uFFFDgpj.exe\uFFFD\"", "\"old\uFFFDname\uFFFD\""
	for p, want := range map[string][]string{
		"machines":                            {shownNow},
		"machines?search=invoice":             {shownNow},
		"machines/" + e.seed.Machines[0]:      {shownNow, shownThen},
		"users/" + e.seed.Users[0]:            {shownNow, shownThen},
		"enrollments":                         {shownNow},
		"audit":                               {shownNow},
		"audit?machine=" + e.seed.Machines[0]: {shownNow},
	} {
		r := e.do(http.MethodGet, "/admin/api/v1/"+p, nil)
		if r.status != http.StatusOK {
			t.Fatalf("%s: %d", p, r.status)
		}
		if strings.ContainsAny(r.body, "\u202E\u2066\u0007") || strings.Contains(r.body, `gpj.exe\n`) ||
			strings.Contains(r.body, `name\u0007`) {
			t.Errorf("SECURE: %s carries a machine's name as stored: %s", p, r.body)
		}
		for _, w := range want {
			if !strings.Contains(r.body, w) {
				t.Errorf("%s lacks the name shown as %s: %s", p, w, r.body)
			}
		}
	}
}

// SECURE: every read of account data is audited as admin.viewed, with its
// subject and without an actor or address (ADR-0012 §6); the same view of
// the same subject once per ViewWindow; the audit log hides these by
// default, so reading it does not fill it.
func TestViewsAudited(t *testing.T) {
	e := newEnv(t, nil, "")
	e.get(t, "/admin/api/v1/users/"+e.seed.Users[1])
	var reason, tenant string
	var actor, client *string
	if err := e.db.SQL().QueryRow(`SELECT reason, tenant_id, actor_user_id, client_ip FROM audit_events WHERE type = 'admin.viewed'`).
		Scan(&reason, &tenant, &actor, &client); err != nil {
		t.Fatalf("SECURE: no admin.viewed for a user page: %v", err)
	}
	if reason != "user" || tenant != e.seed.Tenants[1] || actor != nil || client != nil {
		t.Errorf("view row: %s %s %v %v", reason, tenant, actor, client)
	}
	e.get(t, "/admin/api/v1/users/"+e.seed.Users[1])
	if n := e.views(t); n != 1 {
		t.Errorf("the same view twice: %d rows", n)
	}
	e.get(t, "/admin/api/v1/users/"+e.seed.Users[0])
	if n := e.views(t); n != 2 {
		t.Errorf("another user: %d rows", n)
	}
	e.clock.Add(adminweb.ViewWindow)
	e.get(t, "/admin/api/v1/users/"+e.seed.Users[1])
	if n := e.views(t); n != 3 {
		t.Errorf("after the window: %d rows", n)
	}
	for _, c := range []struct{ path, reason, col, val string }{
		{"machines/" + e.seed.Machines[0], "machine", "machine_id", e.seed.Machines[0]},
		{"signups/entries/" + e.seed.Entries[3] + "/email", "signup_email", "allowlist_id", e.seed.Entries[3]},
		{"enrollments?id=" + e.seed.Enrollments[2], "enrollments", "enrollment_id", e.seed.Enrollments[2]},
		{"users?email=seed-person-0@lem.test", "user_search", "", ""},
		{"machines?search=seed-person-0@lem.test", "machine_search", "", ""},
		{"overview", "overview", "", ""}, {"users", "users", "", ""}, {"machines", "machines", "", ""},
		{"signups", "signups", "", ""}, {"relay", "relay", "", ""}, {"audit", "audit", "", ""}, {"system", "system", "", ""},
		{"reports", "reports", "", ""},
		{"reports/" + e.seed.Reports[0] + "/text", "report=" + e.seed.Reports[0], "tenant_id", e.seed.Tenants[0]},
		{"reports/" + e.seed.Reports[1] + "/text", "report", "", ""},
	} {
		e.get(t, "/admin/api/v1/"+c.path)
		q := `SELECT count(*) FROM audit_events WHERE type = 'admin.viewed' AND reason = ?`
		args := []any{c.reason}
		if c.col != "" {
			q += ` AND ` + c.col + ` = ?`
			args = append(args, c.val)
		}
		var n int
		if err := e.db.SQL().QueryRow(q, args...).Scan(&n); err != nil || n != 1 {
			t.Errorf("SECURE: %s: %d admin.viewed rows (%v)", c.path, n, err)
		}
	}
	// Each report revealed is its own record, even of the same user's
	// reports within the window (review L1).
	if _, err := e.db.SQL().Exec(`INSERT INTO reports (id, created_at, subject_user_id, reason, text) VALUES
		('02SEEDREPORT00000000000000', 1, ?, 'other', 'seed-report-second')`, e.seed.Users[0]); err != nil {
		t.Fatal(err)
	}
	e.get(t, "/admin/api/v1/reports/02SEEDREPORT00000000000000/text")
	e.get(t, "/admin/api/v1/reports/"+e.seed.Reports[0]+"/text")
	var reveals int
	if err := e.db.SQL().QueryRow(`SELECT count(*) FROM audit_events WHERE type = 'admin.viewed' AND reason LIKE 'report=%'
		AND tenant_id = ?`, e.seed.Tenants[0]).Scan(&reveals); err != nil || reveals != 2 {
		t.Errorf("SECURE: two reports of one user revealed: %d records (%v), want 2", reveals, err)
	}
	// Neither the emails searched for nor those the lists showed are in an
	// audit row.
	var leak int
	_ = e.db.SQL().QueryRow(`SELECT count(*) FROM audit_events WHERE instr(coalesce(reason,'') || coalesce(tenant_id,'') ||
		coalesce(machine_id,'') || coalesce(enrollment_id,'') || coalesce(allowlist_id,''), '@') > 0`).Scan(&leak)
	if leak != 0 {
		t.Error("SECURE: an email was audited")
	}

	log := e.get(t, "/admin/api/v1/audit?limit=100")
	for _, it := range log["items"].([]any) {
		if it.(map[string]any)["type"] == "admin.viewed" {
			t.Fatal("the default audit log lists admin views")
		}
	}
	admin := e.get(t, "/admin/api/v1/audit?group=admin&limit=100")
	if len(admin["items"].([]any)) < 10 {
		t.Errorf("the admin group lists %d views", len(admin["items"].([]any)))
	}
}

type failingViews struct{}

func (failingViews) RecordView(context.Context, adminweb.View) error { return errors.New("disk full") }

// SECURE: a view that cannot be recorded is not served.
func TestUnrecordedViewIsNotServed(t *testing.T) {
	e := newEnv(t, func(*store.DB) adminweb.ViewRecorder { return failingViews{} }, "")
	for _, p := range []string{"users/" + e.seed.Users[0], "users", "machines/" + e.seed.Machines[0], "signups/entries/" + e.seed.Entries[0] + "/email", "audit"} {
		r := e.do(http.MethodGet, "/admin/api/v1/"+p, nil)
		if r.status != http.StatusInternalServerError || strings.Contains(r.body, e.seed.Users[0]) || strings.Contains(r.body, "@") {
			t.Errorf("SECURE: %s served without its audit row: %d %s", p, r.status, r.body)
		}
	}
}

// SECURE: an OIDC subject or issuer is the provider's text: one a shell
// could read as code (a newline, `;`, `$(…)`, a quote, a space) gives no
// copyable command on any page, and the others' commands quote each
// argument.
func TestHostileIdentifiersGiveNoCommand(t *testing.T) {
	e := newEnv(t, nil, "")
	hostile := "alice\n$(touch /tmp/pwned); echo 'x'"
	// The allowlist entry bound to Users[1] first, while it still matches.
	for _, q := range []string{`UPDATE allowlist SET subject = ? WHERE subject = (SELECT subject FROM users WHERE id = ?)`,
		`UPDATE users SET subject = ? WHERE id = ?`} {
		if _, err := e.db.SQL().Exec(q, hostile, e.seed.Users[1]); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := e.db.SQL().Exec(`UPDATE users SET issuer = ? WHERE id = ?`, "https://idp.lem.test/\n;id", e.seed.Users[0]); err != nil {
		t.Fatal(err)
	}
	for _, u := range e.seed.Users[:2] {
		d := e.get(t, "/admin/api/v1/users/"+u)
		if d["disallow_command"] != "" {
			t.Errorf("SECURE: user %s: a command with a hostile identifier: %q", u, d["disallow_command"])
		}
		if d["entitle_command"] != adminweb.CommandPrefix+" entitle '"+u+"'" {
			t.Errorf("entitle command %q", d["entitle_command"])
		}
	}
	s := e.get(t, "/admin/api/v1/signups")
	for _, it := range s["entries"].([]any) {
		c, _ := it.(map[string]any)["remove_command"].(string)
		if strings.Contains(c, "touch") || strings.Contains(c, "\n") || strings.Contains(c, ";id") {
			t.Errorf("SECURE: a sign-up entry's command carries the hostile subject: %q", c)
		}
	}
	d := e.get(t, "/admin/api/v1/users/"+e.seed.Users[2])
	if c, _ := d["disallow_command"].(string); !strings.HasPrefix(c, adminweb.CommandPrefix+" disallow '") || !strings.HasSuffix(c, "'") {
		t.Errorf("an ordinary user's command is not quoted: %q", c)
	}
}

// SECURE: the handler serves GET and HEAD only, whatever the door lets
// through: it is read-only by its routes too (ADR-0012 §3).
func TestHandlerIsReadOnly(t *testing.T) {
	e := newEnv(t, nil, "")
	before := e.views(t)
	for _, p := range []string{"/admin/api/v1/overview", "/admin/api/v1/users/" + e.seed.Users[0], "/admin/api/v1/machines/" + e.seed.Machines[0],
		"/admin/", "/admin/api/v1/signups"} {
		for _, m := range []string{http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete, http.MethodOptions, "TRACE", "PROPFIND"} {
			req := httptest.NewRequest(m, "http://127.0.0.1"+p, strings.NewReader(`{}`))
			req.Host = "127.0.0.1"
			req.Header.Set("Lem-Admin", "1")
			w := httptest.NewRecorder()
			e.h.ServeHTTP(w, req)
			if w.Code != http.StatusMethodNotAllowed {
				t.Errorf("SECURE: %s %s on the handler: %d", m, p, w.Code)
			}
		}
	}
	if n := e.views(t); n != before {
		t.Errorf("refused methods were audited")
	}
}

// Every list is bounded (ADR-0012 §5) and every parameter checked.
func TestBoundsAndParameters(t *testing.T) {
	e := newEnv(t, nil, "")
	u := e.get(t, "/admin/api/v1/users?limit=100000&offset=999999999")
	if u["limit"].(float64) != store.MaxPage || u["offset"].(float64) != store.MaxOffset {
		t.Errorf("caps: limit %v offset %v", u["limit"], u["offset"])
	}
	a := e.get(t, "/admin/api/v1/audit?limit=100000")
	if n := len(a["items"].([]any)); n > store.MaxPage {
		t.Errorf("audit %d items", n)
	}
	for _, p := range []string{"users?limit=x", "users?limit=0", "users?offset=-1", "users?status=gone", "users?sort=name",
		"machines?sort=alias", "machines?sort=email", "machines?search=a%E2%80%AEb", "machines?search=a%09b",
		"machines?search=a%0Ab", "machines?search=a%C2%A0b", "machines?search=a%E2%80%A8b", "machines?search=a%FFb",
		"machines?search=a%E2%80%8Bb", "machines?search=" + strings.Repeat("a", 321), "machines?search=" + strings.Repeat("%C3%A9", 161),
		"users?email=" + strings.Repeat("%C3%A9", 161),
		"users?order=sideways", "users?email=a%20b", "users?email=a%E2%80%AEb", "users?email=" + strings.Repeat("a", 321), "users?q=a%20b", "machines?online=maybe", "machines?status=x",
		"enrollments?status=x", "relay?month=2026-13", "relay?month=26-01", "audit?type=no.such", "audit?group=x",
		"audit?before=0", "audit?since_ms=x", "overview?window=1y"} {
		if r := e.do(http.MethodGet, "/admin/api/v1/"+p, nil); r.status != http.StatusBadRequest {
			t.Errorf("%s: %d", p, r.status)
		}
	}
	// A machine's name has spaces; 320 bytes is the most a search takes.
	for _, p := range []string{"machines?search=My%20Mac%20mini", "machines?search=" + strings.Repeat("%C3%A9", 160),
		"machines?search=" + strings.Repeat("a", 320), "users?email=" + strings.Repeat("a", 320)} {
		if r := e.do(http.MethodGet, "/admin/api/v1/"+p, nil); r.status != http.StatusOK {
			t.Errorf("%s: %d", p, r.status)
		}
	}
	for _, p := range []string{"users/u_nope", "machines/m_nope", "signups/entries/al_nope/email", "reports/rp_nope/text", "nope",
		"v2/overview"} {
		if r := e.do(http.MethodGet, "/admin/api/v1/"+p, nil); r.status != http.StatusNotFound {
			t.Errorf("%s: %d", p, r.status)
		}
	}
}

func TestPages(t *testing.T) {
	e := newEnv(t, nil, "")
	o := e.get(t, "/admin/api/v1/overview")
	att := o["attention"].([]any)
	codes := map[string]string{}
	for _, a := range att {
		m := a.(map[string]any)
		codes[m["code"].(string)] = m["level"].(string)
	}
	for code, level := range map[string]string{"relay_alert": "warning", "users_over_allowance": "warning",
		"security_events": "warning", "machine_auth_failed": "info", "sign_in_failed": "info", "signups_refused": "info",
		"invited_not_signed_in": "info", "machines_behind": "info", "relay_over_budget": "warning",
		"reports_received": "warning"} {
		if codes[code] != level {
			t.Errorf("attention %s: %q (all: %v)", code, codes[code], codes)
		}
	}
	if att[0].(map[string]any)["level"] != "warning" {
		t.Errorf("attention not ordered: %v", att)
	}
	m := e.get(t, "/admin/api/v1/machines")
	for _, it := range m["items"].([]any) {
		row := it.(map[string]any)
		if row["id"] == e.seed.Machines[0] && (row["online"] != true || row["behind"] != true) {
			t.Errorf("machine row %v", row)
		}
		if row["id"] == e.seed.Revoked && (row["online"] != false || row["behind"] != false) {
			t.Errorf("a removed machine is online or behind: %v", row)
		}
	}
	d := e.get(t, "/admin/api/v1/machines/"+e.seed.Machines[0])
	if !strings.HasPrefix(d["revoke_command"].(string), adminweb.CommandPrefix+" revoke-machine ") {
		t.Errorf("revoke command %v", d["revoke_command"])
	}
	inv := d["inventory"].(map[string]any)
	if inv["terminals"].(map[string]any)["running"].(float64) != 1 {
		t.Errorf("inventory %v", inv)
	}
	s := e.get(t, "/admin/api/v1/signups")
	for _, p := range s["providers"].([]any) {
		if _, ok := p.(map[string]any)["client_secret"]; ok {
			t.Error("a provider's secret field")
		}
	}
	// Entitlements: Users[0]'s 1 GB override puts their 3 GB over, beside
	// Users[2]'s 9 GB over the plan's 7 GB.
	for _, a := range att {
		if a := a.(map[string]any); a["code"] == "users_over_allowance" && a["count"].(float64) != 2 {
			t.Errorf("over allowance: %v", a)
		}
	}
	if rep := o["reports"].(map[string]any); rep["total"].(float64) != 2 || rep["in_window"].(float64) != 2 {
		t.Errorf("overview reports %v", rep)
	}
	u := e.get(t, "/admin/api/v1/users/"+e.seed.Users[0])
	if u["user"].(map[string]any)["plan"] != "free" || u["entitle_command"] != adminweb.CommandPrefix+" entitle '"+e.seed.Users[0]+"'" {
		t.Errorf("user plan %v, command %v", u["user"], u["entitle_command"])
	}
	if u["relay"].(map[string]any)["allowance_bytes"].(float64) != 1_000_000_000 {
		t.Errorf("user relay %v", u["relay"])
	}
	lims := map[string]map[string]any{}
	for _, l := range u["limits"].([]any) {
		lims[l.(map[string]any)["key"].(string)] = l.(map[string]any)
	}
	if lims["relay"]["overridden"] != true || lims["relay"]["value"] != "1GB" || lims["relay"]["note"] != e.seed.OverrideNote ||
		lims["publications"]["value"] != "0" || lims["shares"]["overridden"] != false || lims["shares"]["set_ms"] != nil {
		t.Errorf("limits %v", lims)
	}
	rel := e.get(t, "/admin/api/v1/relay")
	for _, it := range rel["users"].([]any) {
		row := it.(map[string]any)
		switch row["user_id"] {
		case e.seed.Users[0]:
			if row["allowance_bytes"].(float64) != 1_000_000_000 || row["overridden"] != true || row["share"].(float64) != 3 {
				t.Errorf("relay row %v", row)
			}
		case e.seed.Users[1]:
			if row["allowance_bytes"].(float64) != 7_000_000_000 || row["overridden"] != false {
				t.Errorf("relay row %v", row)
			}
		}
	}
	rp := e.get(t, "/admin/api/v1/reports")
	items := rp["items"].([]any)
	if len(items) != 2 || items[0].(map[string]any)["id"] != e.seed.Reports[1] ||
		items[0].(map[string]any)["reporter_user_id"] != "" || items[1].(map[string]any)["subject_user_id"] != e.seed.Users[0] ||
		len(rp["reasons"].([]any)) == 0 {
		t.Errorf("reports %v", rp)
	}
	sys := e.get(t, "/admin/api/v1/system")
	dbv := sys["database"].(map[string]any)
	if len(sys["redacted"].([]any)) == 0 || dbv["schema_version"].(float64) != float64(len(dbv["migrations"].([]any))) {
		t.Errorf("system %v", sys["database"])
	}
}

func TestUI(t *testing.T) {
	ui := t.TempDir()
	for name, body := range map[string]string{"admin.html": "ADMIN-ENTRY", "assets/app-abc.js": "ADMIN-JS", ".env": "DOTFILE"} {
		p := filepath.Join(ui, filepath.FromSlash(name))
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	e := newEnv(t, nil, ui)
	for _, p := range []string{"/admin/", "/admin/users", "/admin/users/u_1", "/admin/machines/m_1"} {
		if r := e.do(http.MethodGet, p, nil); r.status != 200 || r.body != "ADMIN-ENTRY" {
			t.Errorf("%s: %d %q", p, r.status, r.body)
		}
	}
	r := e.do(http.MethodGet, "/admin/assets/app-abc.js", nil)
	if r.status != 200 || r.body != "ADMIN-JS" || !strings.Contains(r.header.Get("Cache-Control"), "immutable") {
		t.Errorf("asset: %d %q %q", r.status, r.body, r.header.Get("Cache-Control"))
	}
	for _, p := range []string{"/admin/.env", "/admin/assets/nope.js", "/admin/assets/"} {
		if r := e.do(http.MethodGet, p, nil); r.status == 200 && r.body != "ADMIN-ENTRY" {
			t.Errorf("%s served %q", p, r.body)
		}
	}
	if r := e.do(http.MethodGet, "/", nil); r.status != http.StatusFound || r.header.Get("Location") != "/admin/" {
		t.Errorf("/: %d %s", r.status, r.header.Get("Location"))
	}
	none := newEnv(t, nil, "")
	if r := none.do(http.MethodGet, "/admin/", nil); r.status != 200 || !strings.Contains(r.body, "not installed") {
		t.Errorf("no UI: %d %q", r.status, r.body)
	}
}

// SECURE: the socket is the listener (no TCP), mode 0660: its owner and
// group only (ADR-0012 §2.1). A stale socket is replaced; anything else
// at the path is an error, never removed.
func TestListen(t *testing.T) {
	dir, err := os.MkdirTemp("", "lemadm")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	sock := filepath.Join(dir, "admin.sock")
	l, err := adminweb.Listen(sock)
	if err != nil {
		t.Fatal(err)
	}
	if l.Addr().Network() != "unix" {
		t.Fatalf("SECURE: listener %s", l.Addr().Network())
	}
	st, err := os.Lstat(sock)
	if err != nil {
		t.Fatal(err)
	}
	if st.Mode().Type() != fs.ModeSocket || st.Mode().Perm() != adminweb.SocketMode {
		t.Fatalf("SECURE: socket mode %v", st.Mode())
	}
	e := newEnv(t, nil, "")
	srv := adminweb.Server(e.h, testToken)
	go srv.Serve(l)
	c := http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", sock)
	}}}
	req, _ := http.NewRequest(http.MethodGet, "http://127.0.0.1:8445/admin/api/v1/overview", nil)
	req.Header.Set("Lem-Admin", testToken)
	resp, err := c.Do(req)
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("over the socket: %v %v", err, resp)
	}
	resp.Body.Close()
	// SECURE: the view names the operator: the uid of the process at the
	// socket's other end (here, this test's).
	var reason string
	if err := e.db.SQL().QueryRow(`SELECT reason FROM audit_events WHERE type = 'admin.viewed' ORDER BY id DESC LIMIT 1`).
		Scan(&reason); err != nil || reason != "overview.uid"+strconv.Itoa(os.Getuid()) {
		t.Errorf("SECURE: the view's reason %q (%v), want overview.uid%d", reason, err, os.Getuid())
	}
	_ = srv.Close()
	// Stale (the server's Close removed it; plant one as a crash leaves it).
	if _, err := os.Lstat(sock); errors.Is(err, fs.ErrNotExist) {
		ul, err := net.ListenUnix("unix", &net.UnixAddr{Name: sock, Net: "unix"})
		if err != nil {
			t.Fatal(err)
		}
		ul.SetUnlinkOnClose(false)
		ul.Close()
	}
	l2, err := adminweb.Listen(sock)
	if err != nil {
		t.Fatalf("a stale socket: %v", err)
	}
	l2.Close()
	plain := filepath.Join(dir, "plain")
	if err := os.WriteFile(plain, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := adminweb.Listen(plain); err == nil {
		t.Fatal("SECURE: Listen replaced a regular file")
	}
	if b, _ := os.ReadFile(plain); string(b) != "keep" {
		t.Fatal("the file was changed")
	}
}

// The sign-up mode decides what the overview flags: with an allowlist, a
// refused sign-up and an allowed address never used are someone waiting;
// with sign-up open, nobody is refused and no entry is waited on, so
// neither is flagged. The Sign-ups page carries the newest users and the
// disabled ones in either mode, and the User page the mode.
func TestSignupModes(t *testing.T) {
	e := newEnv(t, nil, "")
	codes := func() map[string]string {
		out := map[string]string{}
		for _, a := range e.get(t, "/admin/api/v1/overview")["attention"].([]any) {
			m := a.(map[string]any)
			out[m["code"].(string)] = m["title"].(string)
		}
		return out
	}
	allow := codes()
	for _, c := range []string{"signups_refused", "invited_not_signed_in"} {
		if allow[c] == "" {
			t.Errorf("allowlist: no %s (all: %v)", c, allow)
		}
	}
	for c, title := range allow {
		if strings.Contains(strings.ToLower(title), "invite") {
			t.Errorf("allowlist: %s talks of invitations: %q", c, title)
		}
	}
	if u := e.get(t, "/admin/api/v1/users/"+e.seed.Users[0]); u["signup"] != config.SignUpAllowlist {
		t.Errorf("user page mode %v", u["signup"])
	}

	e.cfg.SignUp = config.SignUpOpen
	open := codes()
	for _, c := range []string{"signups_refused", "invited_not_signed_in"} {
		if _, ok := open[c]; ok {
			t.Errorf("open: %s flagged: %q", c, open[c])
		}
	}
	if u := e.get(t, "/admin/api/v1/users/"+e.seed.Users[0]); u["signup"] != config.SignUpOpen {
		t.Errorf("user page mode %v", u["signup"])
	}
	s := e.get(t, "/admin/api/v1/signups")
	if s["mode"] != config.SignUpOpen {
		t.Errorf("signups mode %v", s["mode"])
	}
	ids := func(k string) []string {
		var out []string
		for _, u := range s[k].([]any) {
			m := u.(map[string]any)
			if m["provider"] == "" || m["user_email"] == nil {
				t.Errorf("%s row %v", k, m)
			}
			out = append(out, m["user_id"].(string))
		}
		return out
	}
	if got := ids("recent_users"); len(got) != len(e.seed.Users) {
		t.Errorf("recent users %v, want every one of %v", got, e.seed.Users)
	}
	if got := ids("disabled_users"); len(got) != 1 || got[0] != e.seed.Disabled {
		t.Errorf("disabled users %v, want %s", got, e.seed.Disabled)
	}
}
