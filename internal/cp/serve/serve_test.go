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

package serve_test

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/serve"
	"github.com/lem-app/lem/internal/engine/enroll"
	"github.com/lem-app/lem/internal/protocol"
)

func write(t *testing.T, dir string, files map[string]string) {
	t.Helper()
	for name, body := range files {
		p := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

// serving starts a harness that serves a fixture runtime and dashboard.
func serving(t *testing.T) *cptest.Harness {
	rt, dash := t.TempDir(), t.TempDir()
	write(t, rt, map[string]string{
		"label-start.html":                "<!-- start __BB_BUILD__ -->start",
		"term.html":                       "<!-- term __BB_BUILD__ -->term",
		"clear.html":                      "clear",
		"lem-config.js":                   "export const BUILD='__BB_BUILD__'; export const CP_ORIGIN='__LEM_PUBLIC_ORIGIN__'; export const ORIGIN_SUFFIX='__LEM_ORIGIN_SUFFIX__'; export const ORIGIN_PORT='__LEM_ORIGIN_PORT__';",
		"label-sw.js":                     "// worker",
		"app-frame.js":                    "// app frame",
		"term.js":                         "// terminal",
		"keybar.js":                       "// key bar",
		"clear.js":                        "// clear",
		"vendor/xterm-6.0.0/lib/xterm.js": "// xterm",
		"vendor/addon-webgl-0.19.0/lib/addon-webgl.js":                        "// webgl",
		"vendor/addon-search-0.16.0/lib/addon-search.js":                      "// search",
		"vendor/addon-web-links-0.12.0/lib/addon-web-links.js":                "// web links",
		"vendor/addon-unicode-graphemes-0.4.0/lib/addon-unicode-graphemes.js": "// graphemes",
		"connection.js":           "// connection",
		"lem-frame.js":            "// frame",
		"runtime-common.js":       "// common",
		"ws-shim.js":              "// ws shim",
		"device-shim.js":          "// device shim",
		"sw.js":                   "// a file on no list",
		"test/lem-frame.test.mjs": "// not served",
	})
	write(t, dash, map[string]string{"index.html": `<!doctype html><meta name="lem-origin-suffix" content="__LEM_ORIGIN_SUFFIX__">` +
		`<meta name="lem-origin-port" content="__LEM_ORIGIN_PORT__"><meta name="lem-build" content="__BB_BUILD__">` +
		`<meta name="lem-providers" content="__LEM_PROVIDERS__">dashboard`,
		"assets/app-1a2b3c.js": "// app __BB_BUILD__"})
	return cptest.New(t, func(s *cptest.Setup) { s.Config.RuntimeDir, s.Config.DashboardDir = rt, dash })
}

type got struct {
	status int
	body   string
	h      http.Header
}

func get(t *testing.T, h *cptest.Harness, host, path string, hdr http.Header) got {
	t.Helper()
	req, _ := http.NewRequest(http.MethodGet, h.CP.URL+path, nil)
	req.Host = host
	for k, v := range hdr {
		req.Header[k] = v
	}
	resp, err := http.DefaultTransport.RoundTrip(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return got{resp.StatusCode, string(b), resp.Header}
}

var (
	iframe   = http.Header{"Sec-Fetch-Dest": {"iframe"}, "Sec-Fetch-Site": {"cross-site"}}
	document = http.Header{"Sec-Fetch-Dest": {"document"}, "Sec-Fetch-Site": {"none"}}
)

func labelHosts(t *testing.T) (app, term string) {
	t.Helper()
	var err error
	app, err = protocol.OriginHost(cptest.Origin, "u_01JDX5Q0Z8K3M4N5P6R7S8T9AB", "m_01JDX5Q0Z8K3M4N5P6R7S8T9MC", "app_01JDX5Q0Z8K3M4N5P6R7S8T9A1", cptest.Suffix)
	if err != nil {
		t.Fatal(err)
	}
	term, err = protocol.OriginHost(cptest.Origin, "u_01JDX5Q0Z8K3M4N5P6R7S8T9AB", "m_01JDX5Q0Z8K3M4N5P6R7S8T9MC", "trm_01JDX5Q0Z8K3M4N5P6R7S8T9T1", cptest.Suffix)
	if err != nil {
		t.Fatal(err)
	}
	return app, term
}

// The sign-in choices are spliced into index.html, one per
// configured issuer, in order, with each display name escaped: a name is any
// printable ASCII, and must not end the attribute.
func TestProvidersSpliced(t *testing.T) {
	rt, dash := t.TempDir(), t.TempDir()
	write(t, rt, map[string]string{"lem-config.js": "//"})
	write(t, dash, map[string]string{"index.html": `<meta name="lem-providers" content="__LEM_PROVIDERS__">`})
	h := cptest.New(t, func(s *cptest.Setup) {
		s.Config.RuntimeDir, s.Config.DashboardDir = rt, dash
		s.Config.Issuers[1].DisplayName = `Evil" onload="x()<b>&`
	})
	g := get(t, h, cptest.Host, "/", document)
	want := `<meta name="lem-providers" content="[{&#34;slug&#34;:&#34;idp&#34;,&#34;name&#34;:&#34;IdP&#34;},` +
		`{&#34;slug&#34;:&#34;other&#34;,&#34;name&#34;:&#34;Evil\&#34; onload=\&#34;x()\u003cb\u003e\u0026&#34;},` +
		`{&#34;slug&#34;:&#34;gh&#34;,&#34;name&#34;:&#34;GitHub&#34;}]">`
	if g.status != http.StatusOK || g.body != want {
		t.Fatalf("index.html %d\n%s\nwant\n%s", g.status, g.body, want)
	}
}

// The command that adds a machine is spliced into index.html: the dashboard
// build names no origin but its own. A control plane other than the hosted
// one is named with --cp; the hosted one is the installer's default.
func TestInstallCommandSpliced(t *testing.T) {
	rt, dash := t.TempDir(), t.TempDir()
	write(t, rt, map[string]string{"lem-config.js": "//"})
	write(t, dash, map[string]string{"index.html": `<meta name="lem-install" content="__LEM_INSTALL__">`})
	h := cptest.New(t, func(s *cptest.Setup) { s.Config.RuntimeDir, s.Config.DashboardDir = rt, dash })
	g := get(t, h, cptest.Host, "/", document)
	want := `<meta name="lem-install" content="curl -fsSL https://lem.gg/install.sh | sh -s -- --cp ` + cptest.Origin + `">`
	if g.status != http.StatusOK || g.body != want {
		t.Fatalf("index.html %d\n%s\nwant\n%s", g.status, g.body, want)
	}
	if got := serve.InstallCommand(serve.HostedOrigin); got != "curl -fsSL https://lem.gg/install.sh | sh" {
		t.Fatalf("hosted: %q", got)
	}
	if serve.HostedOrigin != enroll.DefaultCPOrigin {
		t.Fatalf("HostedOrigin %q is not the installer's default %q", serve.HostedOrigin, enroll.DefaultCPOrigin)
	}
}

// The landing site is spliced into index.html on the hosted service only:
// a self-hosted control plane links to no lem.gg page (its terms do not
// apply there), and the dashboard build names no origin but its own.
func TestSiteSpliced(t *testing.T) {
	rt, dash := t.TempDir(), t.TempDir()
	write(t, rt, map[string]string{"lem-config.js": "//"})
	write(t, dash, map[string]string{"index.html": `<meta name="lem-site" content="__LEM_SITE__">`})
	h := cptest.New(t, func(s *cptest.Setup) { s.Config.RuntimeDir, s.Config.DashboardDir = rt, dash })
	g := get(t, h, cptest.Host, "/", document)
	if want := `<meta name="lem-site" content="">`; g.status != http.StatusOK || g.body != want {
		t.Fatalf("self-hosted: index.html %d\n%s\nwant\n%s", g.status, g.body, want)
	}

	s, err := serve.New(serve.Options{PublicOrigin: serve.HostedOrigin, Suffix: "u.lem.gg", DashboardDir: dash})
	if err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	s.Dashboard(w, httptest.NewRequest(http.MethodGet, serve.HostedOrigin+"/", nil))
	if want := `<meta name="lem-site" content="https://lem.gg">`; w.Code != http.StatusOK || w.Body.String() != want {
		t.Fatalf("hosted: index.html %d\n%s\nwant\n%s", w.Code, w.Body.String(), want)
	}
}

// Staging (docs/operations/staging.md): production's index.html names
// nothing; a staging deployment's names the commit and image it runs and
// when it started, which the dashboard shows as "Staging" and lem-promote
// reads.
func TestStagingSpliced(t *testing.T) {
	rt, dash := t.TempDir(), t.TempDir()
	write(t, rt, map[string]string{"lem-config.js": "//"})
	write(t, dash, map[string]string{"index.html": `<meta name="lem-staging" content="__LEM_STAGING__">`})
	h := cptest.New(t, func(s *cptest.Setup) { s.Config.RuntimeDir, s.Config.DashboardDir = rt, dash })
	g := get(t, h, cptest.Host, "/", document)
	if want := `<meta name="lem-staging" content="">`; g.status != http.StatusOK || g.body != want {
		t.Fatalf("production: index.html %d\n%s\nwant\n%s", g.status, g.body, want)
	}

	commit, image := strings.Repeat("a", 40), "sha256:"+strings.Repeat("b", 64)
	h = cptest.New(t, func(s *cptest.Setup) {
		s.Config.RuntimeDir, s.Config.DashboardDir = rt, dash
		s.Config.Staging = &config.Staging{Commit: commit, Image: image}
	})
	g = get(t, h, cptest.Host, "/", document)
	re := regexp.MustCompile(`^<meta name="lem-staging" content="` + commit + ` ` + image +
		` \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ">$`)
	if g.status != http.StatusOK || !re.MatchString(g.body) {
		t.Fatalf("staging: index.html %d\n%s", g.status, g.body)
	}

	started := time.Date(2026, 12, 9, 10, 0, 0, 0, time.FixedZone("x", 3600))
	if got := serve.StagingMeta("", "", started); got != "unknown unknown 2026-12-09T09:00:00Z" {
		t.Fatalf("StagingMeta, nothing known: %q", got)
	}
}

func TestHeadersPerRole(t *testing.T) {
	h := serving(t)
	app, term := labelHosts(t)
	d := get(t, h, cptest.Host, "/", nil)
	csp := d.h.Get("Content-Security-Policy")
	for _, want := range []string{"default-src 'self'", "script-src 'self'", "connect-src 'self' wss://app.lem.test",
		"frame-src https://*.u.lem.test", "worker-src 'none'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'"} {
		if !strings.Contains(csp, want) {
			t.Errorf("D CSP %q lacks %q", csp, want)
		}
	}
	for k, v := range map[string]string{"Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Resource-Policy": "same-origin",
		"X-Content-Type-Options": "nosniff", "Cache-Control": "no-cache"} {
		if d.h.Get(k) != v {
			t.Errorf("D %s = %q", k, d.h.Get(k))
		}
	}
	if pp := d.h.Get("Permissions-Policy"); !strings.Contains(pp, "camera=()") || !strings.Contains(pp, "payment=()") {
		t.Errorf("Permissions-Policy %q", pp)
	}
	if a := get(t, h, cptest.Host, "/assets/app-1a2b3c.js", nil); !strings.Contains(a.h.Get("Cache-Control"), "immutable") {
		t.Errorf("hashed asset cache %q", a.h.Get("Cache-Control"))
	}
	if r := get(t, h, cptest.Host, "/enroll", nil); r.status != 200 || !strings.Contains(r.body, "dashboard") {
		t.Errorf("client route: %d %q", r.status, r.body)
	}
	// The dashboard's entry document gets the same configuration and build
	// stamp as the frames; its assets are served as built.
	cfgD := get(t, h, cptest.Host, "/", nil)
	if strings.Contains(cfgD.body, "__") || !strings.Contains(cfgD.body, `content="u.lem.test"`) ||
		!strings.Contains(cfgD.body, `content="`+h.Core.Serve.Build()+`"`) {
		t.Errorf("dashboard placeholders not spliced: %q", cfgD.body)
	}
	if a := get(t, h, cptest.Host, "/assets/app-1a2b3c.js", nil); a.body != "// app __BB_BUILD__" {
		t.Errorf("hashed asset changed: %q", a.body)
	}

	start := get(t, h, app, "/__bb/start", iframe)
	if start.status != 200 || start.h.Get("Content-Security-Policy") != "script-src 'self'; frame-src 'self'; frame-ancestors "+cptest.Origin ||
		start.h.Get("Referrer-Policy") != "same-origin" || start.h.Get("Origin-Agent-Cluster") != "?1" {
		t.Errorf("start page: %d %v", start.status, start.h)
	}
	tm := get(t, h, term, "/__bb/term", iframe)
	if tm.status != 200 || tm.h.Get("Content-Security-Policy") != "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; frame-src 'none'; worker-src 'none'; frame-ancestors "+cptest.Origin {
		t.Errorf("term page: %d %v", tm.status, tm.h)
	}
	cl := get(t, h, app, "/__bb/clear", iframe)
	if cl.status != 200 || cl.h.Get("Content-Security-Policy") != "script-src 'self'; frame-ancestors "+cptest.Origin {
		t.Errorf("clear page: %d %v", cl.status, cl.h)
	}
	// Configuration is spliced, never derived from location.
	cfg := get(t, h, app, "/__bitbang__/lem-config.js", nil)
	if cfg.status != 200 || strings.Contains(cfg.body, "__") || !strings.Contains(cfg.body, cptest.Origin) ||
		!strings.Contains(cfg.body, "'u.lem.test'") || cfg.h.Get("X-Content-Type-Options") != "nosniff" {
		t.Errorf("lem-config.js: %d %q", cfg.status, cfg.body)
	}
	if strings.Contains(start.body, "__BB_BUILD__") {
		t.Error("build not stamped")
	}
}

// The dashboard's Permissions-Policy is exactly this list. A feature it
// turns off cannot be given to any frame the dashboard holds, whatever the
// frame's allow attribute says, so dropping one of these lets every
// resource frame ask for it.
func TestDashboardPermissionsPolicyIsExact(t *testing.T) {
	h := serving(t)
	want := []string{"camera=()", "microphone=()", "geolocation=()", "usb=()", "serial=()", "hid=()", "payment=()"}
	for _, path := range []string{"/", "/enroll", "/assets/app-1a2b3c.js"} {
		got := map[string]bool{}
		for _, d := range strings.Split(get(t, h, cptest.Host, path, document).h.Get("Permissions-Policy"), ",") {
			got[strings.TrimSpace(d)] = true
		}
		for _, d := range want {
			if !got[d] {
				t.Errorf("%s: Permissions-Policy lacks %q", path, d)
			}
			delete(got, d)
		}
		for d := range got {
			t.Errorf("%s: Permissions-Policy has %q, want only %q", path, d, want)
		}
	}
}

// Host and label confusion.
func TestLabelHostRules(t *testing.T) {
	h := serving(t)
	app, term := labelHosts(t)
	refused := func(name string, r got) {
		t.Helper()
		if r.status != http.StatusForbidden || !strings.Contains(r.h.Get("Content-Security-Policy"), "default-src 'none'") {
			t.Errorf("%s: %d %q", name, r.status, r.body)
		}
	}
	refused("top-level start page", get(t, h, app, "/__bb/start", document))
	refused("start page without Fetch Metadata", get(t, h, app, "/__bb/start", nil))
	// A worker's re-fetch is not a frame navigation: entry pages stay
	// iframe-only.
	for _, pg := range []struct{ host, path string }{{app, "/__bb/start"}, {app, "/__bb/clear"}, {term, "/__bb/term"}} {
		refused("entry page as an empty fetch "+pg.path, get(t, h, pg.host, pg.path, http.Header{"Sec-Fetch-Dest": {"empty"}}))
	}
	refused("top-level app path", get(t, h, app, "/inbox", document))
	refused("top-level term page", get(t, h, term, "/__bb/term", document))
	refused("worker on a terminal host", get(t, h, term, "/__bitbang__/label-sw.js", nil))
	refused("term page on an app host", get(t, h, app, "/__bb/term", iframe))
	refused("start page on a terminal host", get(t, h, term, "/__bb/start", iframe))
	refused("terminal code on an app host", get(t, h, app, "/__bitbang__/term.js", nil))
	refused("the key bar on an app host", get(t, h, app, "/__bitbang__/keybar.js", nil))
	refused("app code on a terminal host", get(t, h, term, "/__bitbang__/app-frame.js", nil))
	for _, f := range []string{"ws-shim.js", "device-shim.js", "runtime-common.js", "clear.js"} {
		refused("app runtime on a terminal host: "+f, get(t, h, term, "/__bitbang__/"+f, nil))
	}
	refused("xterm on an app host", get(t, h, app, "/__bitbang__/vendor/xterm-6.0.0/lib/xterm.js", nil))
	refused("xterm's WebGL addon on an app host", get(t, h, app, "/__bitbang__/vendor/addon-webgl-0.19.0/lib/addon-webgl.js", nil))
	for _, f := range []string{"addon-search-0.16.0/lib/addon-search.js", "addon-web-links-0.12.0/lib/addon-web-links.js",
		"addon-unicode-graphemes-0.4.0/lib/addon-unicode-graphemes.js"} {
		refused("an xterm addon on an app host: "+f, get(t, h, app, "/__bitbang__/vendor/"+f, nil))
	}
	refused("a runtime file on no role's list", get(t, h, app, "/__bitbang__/sw.js", nil))
	refused("another runtime file as a worker", get(t, h, app, "/__bitbang__/connection.js", http.Header{"Service-Worker": {"script"}}))
	for host, files := range map[string][]string{
		term: {"term.js", "keybar.js", "connection.js", "lem-frame.js", "vendor/xterm-6.0.0/lib/xterm.js", "vendor/addon-webgl-0.19.0/lib/addon-webgl.js",
			"vendor/addon-search-0.16.0/lib/addon-search.js", "vendor/addon-web-links-0.12.0/lib/addon-web-links.js",
			"vendor/addon-unicode-graphemes-0.4.0/lib/addon-unicode-graphemes.js"},
		app: {"app-frame.js", "connection.js", "ws-shim.js", "device-shim.js", "runtime-common.js"},
	} {
		for _, f := range files {
			if r := get(t, h, host, "/__bitbang__/"+f, nil); r.status != http.StatusOK {
				t.Errorf("%s on %s: %d", f, host[:1], r.status)
			}
		}
	}
	refused("worker with a query", get(t, h, app, "/__bitbang__/label-sw.js?x=1", http.Header{"Service-Worker": {"script"}}))
	refused("another worker script", get(t, h, app, "/evil-sw.js", http.Header{"Service-Worker": {"script"}}))
	refused("a runtime page through the file path", get(t, h, app, "/__bitbang__/label-start.html", nil))
	refused("tests are not served", get(t, h, app, "/__bitbang__/test/lem-frame.test.mjs", nil))
	refused("a lookalike host", get(t, h, app+".evil.test", "/__bb/start", iframe))
	refused("a label under another suffix", get(t, h, strings.Replace(app, ".u.lem.test", ".x.lem.test", 1), "/__bb/start", iframe))
	refused("a label with a port", get(t, h, app+":8443", "/__bb/start", iframe))
	refused("an unknown host", get(t, h, "evil.test", "/", nil))
	refused("the API on a label host", get(t, h, app, "/v1/me", nil))
	// Lem's worker, allowed to control the whole label origin from its path.
	if w := get(t, h, app, "/__bitbang__/label-sw.js", http.Header{"Service-Worker": {"script"}}); w.status != 200 ||
		w.h.Get("Service-Worker-Allowed") != "/" {
		t.Errorf("Lem's worker: %d %v", w.status, w.h)
	}
	if r := get(t, h, app, "/__bitbang__/connection.js", nil); r.h.Get("Service-Worker-Allowed") != "" {
		t.Errorf("another runtime file carries Service-Worker-Allowed")
	}
	// An app frame reaching the network before the worker gets the start
	// page, framed only.
	if r := get(t, h, app, "/inbox", iframe); r.status != 200 || !strings.Contains(r.body, "start") {
		t.Errorf("app path in a frame: %d", r.status)
	}
	// The label regex is exact, and upper case is folded.
	if r := get(t, h, strings.ToUpper(app[:1])+app[1:], "/__bb/start", iframe); r.status != 200 {
		t.Errorf("upper-case host: %d", r.status)
	}
	if r := get(t, h, cptest.Host, "/healthz", nil); r.status != 200 || r.body != "ok\n" {
		t.Errorf("health: %d %q", r.status, r.body)
	}
}

// The cookie-recovery page clears only on its own POST.
func TestClearCookies(t *testing.T) {
	h := serving(t)
	if r := get(t, h, cptest.Host, "/__lem/clear-cookies", nil); r.status != 200 || r.h.Get("Clear-Site-Data") != "" {
		t.Fatalf("GET: %d %v", r.status, r.h)
	}
	b := h.NewBrowser()
	if r := b.Do(http.MethodPost, "/__lem/clear-cookies", nil); r.Status != http.StatusNoContent || r.Header.Get("Clear-Site-Data") != `"cookies"` {
		t.Fatalf("POST: %d %v", r.Status, r.Header)
	}
	b.Origin = cptest.AppOrigin
	if r := b.Do(http.MethodPost, "/__lem/clear-cookies", nil); r.Status != http.StatusForbidden || r.Header.Get("Clear-Site-Data") != "" {
		t.Fatalf("cross-origin POST: %d", r.Status)
	}
}

// With own tabs on, the entry pages a frame lives in name
// exactly one more ancestor, the frame's own tab shell (its host with the
// prefix swapped to t, at the configured port), and the runtime is told
// (__LEM_OWN_TAB__). Off, the headers are exactly as before own tabs.
func TestOwnTabFrameAncestors(t *testing.T) {
	app, term := labelHosts(t)
	rt := t.TempDir()
	write(t, rt, map[string]string{
		"label-start.html": "start",
		"term.html":        "term",
		"clear.html":       "clear",
		"lem-config.js":    "export const OWN_TAB='__LEM_OWN_TAB__';",
	})
	pages := []struct{ prefix, host, path, csp string }{
		{"a", app, "/__bb/start", "script-src 'self'; frame-src 'self'; frame-ancestors "},
		{"a", app, "/inbox", "script-src 'self'; frame-src 'self'; frame-ancestors "},
		{"a", app, "/__bb/clear", "script-src 'self'; frame-ancestors "},
		{"r", term, "/__bb/term", "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; frame-src 'none'; worker-src 'none'; frame-ancestors "},
	}
	serveAt := func(ownTab bool, port int) *serve.Server {
		s, err := serve.New(serve.Options{PublicOrigin: cptest.Origin, Suffix: cptest.Suffix, Port: port, RuntimeDir: rt, OwnTab: ownTab})
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	label := func(s *serve.Server, prefix, host, path string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, "https://"+host+path, nil)
		r.Host = host
		r.Header.Set("Sec-Fetch-Dest", "iframe")
		w := httptest.NewRecorder()
		s.Label(w, r, prefix)
		return w
	}
	config := func(s *serve.Server) string {
		r := httptest.NewRequest(http.MethodGet, "https://"+app+"/__bitbang__/lem-config.js", nil)
		w := httptest.NewRecorder()
		s.Label(w, r, "a")
		return w.Body.String()
	}

	off := serveAt(false, 0)
	for _, p := range pages {
		if got := label(off, p.prefix, p.host, p.path).Header().Get("Content-Security-Policy"); got != p.csp+cptest.Origin {
			t.Errorf("own tabs off, %s: CSP %q, want it as before own tabs", p.path, got)
		}
	}
	if got := config(off); got != "export const OWN_TAB='';" {
		t.Errorf("own tabs off, lem-config.js %q", got)
	}

	on := serveAt(true, 0)
	for _, p := range pages {
		want := p.csp + cptest.Origin + " https://t" + p.host[1:]
		if got := label(on, p.prefix, p.host, p.path).Header().Get("Content-Security-Policy"); got != want {
			t.Errorf("own tabs on, %s: CSP %q, want %q", p.path, got, want)
		}
		// The host's own core only: an upper-case Host is the same host.
		if got := label(on, p.prefix, strings.ToUpper(p.host), p.path).Header().Get("Content-Security-Policy"); got != want {
			t.Errorf("own tabs on, %s upper-case host: CSP %q, want %q", p.path, got, want)
		}
	}
	if got := config(on); got != "export const OWN_TAB='on';" {
		t.Errorf("own tabs on, lem-config.js %q", got)
	}
	// The switch's files have their own validator: a browser that cached
	// one setting's never revalidates them as the other's.
	etag := func(s *serve.Server) string {
		r := httptest.NewRequest(http.MethodGet, "https://"+app+"/__bitbang__/lem-config.js", nil)
		w := httptest.NewRecorder()
		s.Label(w, r, "a")
		return w.Header().Get("ETag")
	}
	if a, b := etag(off), etag(on); a == b || a == "" || b == "" {
		t.Errorf("own tabs off and on share an ETag: %q %q", a, b)
	}
	stale := httptest.NewRequest(http.MethodGet, "https://"+app+"/__bitbang__/lem-config.js", nil)
	stale.Header.Set("If-None-Match", etag(off))
	sw := httptest.NewRecorder()
	on.Label(sw, stale, "a")
	if sw.Code != http.StatusOK {
		t.Errorf("own tabs on revalidated the off files: %d", sw.Code)
	}
	// A host that is not an a or r label under the suffix names no shell.
	for _, host := range []string{"t" + app[1:], "evil.test", app + ".evil.test", strings.Replace(app, ".u.lem.test", ".x.lem.test", 1)} {
		if got := label(on, "a", host, "/__bb/start").Header().Get("Content-Security-Policy"); strings.Contains(got, "https://t") {
			t.Errorf("%s named a tab shell: %q", host, got)
		}
	}
	// The configured port is the shell's port too.
	withPort := serveAt(true, 8443)
	want := "script-src 'self'; frame-ancestors " + cptest.Origin + " https://t" + app[1:] + ":8443"
	if got := label(withPort, "a", app+":8443", "/__bb/clear").Header().Get("Content-Security-Policy"); got != want {
		t.Errorf("own tabs on, port 8443: CSP %q, want %q", got, want)
	}
}
