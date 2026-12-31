// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package serve_test

import (
	"bytes"
	"io"
	"log/slog"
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

func serving(t *testing.T) *cptest.Harness {
	rt, dash := t.TempDir(), t.TempDir()
	write(t, rt, map[string]string{
		"label-start.html":                "<!-- start __BB_BUILD__ -->start",
		"term.html":                       "<!-- term __BB_BUILD__ -->term",
		"clear.html":                      "clear",
		"machine.html":                    "machine",
		"lem-config.js":                   "export const BUILD='__BB_BUILD__'; export const CP_ORIGIN='__LEM_PUBLIC_ORIGIN__'; export const ORIGIN_SUFFIX='__LEM_ORIGIN_SUFFIX__'; export const ORIGIN_PORT='__LEM_ORIGIN_PORT__';",
		"label-sw.js":                     "// worker",
		"app-frame.js":                    "// app frame",
		"term.js":                         "// terminal",
		"composition.js":                  "// compositions",
		"dictation.js":                    "// dictation",
		"keybar.js":                       "// key bar",
		"viewer.js":                       "// file viewer",
		"agent-box.js":                    "// message box",
		"agent-diff.js":                   "// a change",
		"agent-panel.js":                  "// the panel of changes",
		"paths.js":                        "// a path in text",
		"agent-file.js":                   "// a file in the panel",
		"agent-files.js":                  "// the tree in the panel",
		"folder.js":                       "// a folder listed",
		"saved-screen.js":                 "// a screen kept",
		"edges.js":                        "// the space round a grid",
		"agent-decide.js":                 "// what the agent asks",
		"clear.js":                        "// clear",
		"machine.js":                      "// machine",
		"agent-sessions.js":               "// sessions",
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

		"fonts/InstrumentSans-Regular.woff2":  "wOF2 regular",
		"fonts/InstrumentSans-SemiBold.woff2": "wOF2 semibold",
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

// A display name is any printable ASCII and must not end the attribute.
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
	// A page of another site must not frame /add and click Add in it for the person.
	if a := get(t, h, cptest.Host, "/add", nil); a.status != http.StatusOK ||
		!strings.Contains(a.h.Get("Content-Security-Policy"), "frame-ancestors 'none'") {
		t.Errorf("/add %d, CSP %q", a.status, a.h.Get("Content-Security-Policy"))
	}
	if a := get(t, h, cptest.Host, "/assets/app-1a2b3c.js", nil); !strings.Contains(a.h.Get("Cache-Control"), "immutable") {
		t.Errorf("hashed asset cache %q", a.h.Get("Cache-Control"))
	}
	if r := get(t, h, cptest.Host, "/enroll", nil); r.status != 200 || !strings.Contains(r.body, "dashboard") {
		t.Errorf("client route: %d %q", r.status, r.body)
	}
	// A workspace's address, a malformed one, which the dashboard sends Home, and each page of Settings.
	for _, p := range []string{"/workspaces/work_0001/pane_0001", "/workspaces/a.b",
		"/settings/account", "/settings/security", "/settings/lock", "/settings/sharing", "/settings/appearance", "/settings/notifications"} {
		if r := get(t, h, cptest.Host, p, nil); r.status != 200 || !strings.Contains(r.body, "dashboard") {
			t.Errorf("%s: %d %q", p, r.status, r.body)
		}
	}
	if r := get(t, h, cptest.Host, "/a.b", nil); r.status != 404 {
		t.Errorf("a missing file: %d", r.status)
	}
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
	if tm.status != 200 || tm.h.Get("Content-Security-Policy") != "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src blob:; frame-src 'none'; worker-src 'none'; frame-ancestors "+cptest.Origin {
		t.Errorf("term page: %d %v", tm.status, tm.h)
	}
	mc := get(t, h, term, "/__bb/machine", iframe)
	if mc.status != 200 || mc.h.Get("Content-Security-Policy") != "default-src 'none'; script-src 'self'; frame-src 'none'; worker-src 'none'; frame-ancestors "+cptest.Origin ||
		mc.h.Get("Origin-Agent-Cluster") != "?1" {
		t.Errorf("machine page: %d %v", mc.status, mc.h)
	}
	// Pictures: only what the page makes itself. An address, or data:, would let what is in a file
	// or a terminal load one.
	var pictures []string
	for _, d := range strings.Split(tm.h.Get("Content-Security-Policy"), ";") {
		if f := strings.Fields(d); len(f) > 0 && f[0] == "img-src" {
			pictures = append(pictures, strings.Join(f[1:], " "))
		}
	}
	if len(pictures) != 1 || pictures[0] != "blob:" {
		t.Errorf("the terminal page's img-src is %q, not blob: alone", pictures)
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

// The Agent view's typeface comes from the terminal frame's own origin, as a font the browser
// may not sniff into anything else, and from no app frame.
func TestAgentFontsServedToTerminalsOnly(t *testing.T) {
	h := serving(t)
	app, term := labelHosts(t)
	for _, name := range []string{"InstrumentSans-Regular.woff2", "InstrumentSans-SemiBold.woff2"} {
		r := get(t, h, term, "/__bitbang__/fonts/"+name, nil)
		if r.status != 200 || r.h.Get("Content-Type") != "font/woff2" || r.h.Get("X-Content-Type-Options") != "nosniff" ||
			r.h.Get("Cross-Origin-Resource-Policy") != "same-origin" || !strings.HasPrefix(r.body, "wOF2") {
			t.Errorf("%s to a terminal: %d %v", name, r.status, r.h)
		}
		if r := get(t, h, app, "/__bitbang__/fonts/"+name, nil); r.status == 200 || strings.HasPrefix(r.body, "wOF2") {
			t.Errorf("%s to an app: %d", name, r.status)
		}
	}
}

// A feature the dashboard's policy turns off cannot be given to any frame
// it holds, so dropping one lets every resource frame ask for it.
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
	for _, pg := range []struct{ host, path string }{{app, "/__bb/start"}, {app, "/__bb/clear"}, {term, "/__bb/term"}, {term, "/__bb/machine"}} {
		refused("entry page as an empty fetch "+pg.path, get(t, h, pg.host, pg.path, http.Header{"Sec-Fetch-Dest": {"empty"}}))
	}
	refused("top-level app path", get(t, h, app, "/inbox", document))
	refused("top-level term page", get(t, h, term, "/__bb/term", document))
	refused("worker on a terminal host", get(t, h, term, "/__bitbang__/label-sw.js", nil))
	refused("term page on an app host", get(t, h, app, "/__bb/term", iframe))
	refused("top-level machine page", get(t, h, term, "/__bb/machine", document))
	refused("machine page on an app host", get(t, h, app, "/__bb/machine", iframe))
	refused("machine page's code on an app host", get(t, h, app, "/__bitbang__/machine.js", nil))
	refused("the sessions stream's code on an app host", get(t, h, app, "/__bitbang__/agent-sessions.js", nil))
	refused("start page on a terminal host", get(t, h, term, "/__bb/start", iframe))
	refused("terminal code on an app host", get(t, h, app, "/__bitbang__/term.js", nil))
	refused("the key bar on an app host", get(t, h, app, "/__bitbang__/keybar.js", nil))
	refused("the panel of changes on an app host", get(t, h, app, "/__bitbang__/agent-panel.js", nil))
	refused("the file viewer on an app host", get(t, h, app, "/__bitbang__/viewer.js", nil))
	refused("the message box on an app host", get(t, h, app, "/__bitbang__/agent-box.js", nil))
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
		term: {"term.js", "composition.js", "dictation.js", "keybar.js", "viewer.js", "agent-box.js", "agent-diff.js", "agent-panel.js", "agent-file.js", "agent-files.js", "folder.js", "saved-screen.js", "edges.js", "paths.js", "connection.js", "lem-frame.js", "vendor/xterm-6.0.0/lib/xterm.js", "vendor/addon-webgl-0.19.0/lib/addon-webgl.js",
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
	if w := get(t, h, app, "/__bitbang__/label-sw.js", http.Header{"Service-Worker": {"script"}}); w.status != 200 ||
		w.h.Get("Service-Worker-Allowed") != "/" {
		t.Errorf("Lem's worker: %d %v", w.status, w.h)
	}
	if r := get(t, h, app, "/__bitbang__/connection.js", nil); r.h.Get("Service-Worker-Allowed") != "" {
		t.Errorf("another runtime file carries Service-Worker-Allowed")
	}
	if r := get(t, h, app, "/inbox", iframe); r.status != 200 || !strings.Contains(r.body, "start") {
		t.Errorf("app path in a frame: %d", r.status)
	}
	if r := get(t, h, strings.ToUpper(app[:1])+app[1:], "/__bb/start", iframe); r.status != 200 {
		t.Errorf("upper-case host: %d", r.status)
	}
	if r := get(t, h, cptest.Host, "/healthz", nil); r.status != 200 || r.body != "ok\n" {
		t.Errorf("health: %d %q", r.status, r.body)
	}
}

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

func TestOwnTabFrameAncestors(t *testing.T) {
	app, term := labelHosts(t)
	rt := t.TempDir()
	write(t, rt, map[string]string{
		"label-start.html": "start",
		"term.html":        "term",
		"clear.html":       "clear",
		"machine.html":     "machine",
		"lem-config.js":    "export const OWN_TAB='__LEM_OWN_TAB__';",
	})
	pages := []struct{ prefix, host, path, csp string }{
		{"a", app, "/__bb/start", "script-src 'self'; frame-src 'self'; frame-ancestors "},
		{"a", app, "/inbox", "script-src 'self'; frame-src 'self'; frame-ancestors "},
		{"a", app, "/__bb/clear", "script-src 'self'; frame-ancestors "},
		{"r", term, "/__bb/term", "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src blob:; frame-src 'none'; worker-src 'none'; frame-ancestors "},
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
	// Planted: with own tabs on, a tab's shell frames this page, which would tell it of every
	// session on the machine.
	const machine = "default-src 'none'; script-src 'self'; frame-src 'none'; worker-src 'none'; frame-ancestors " + cptest.Origin
	for _, own := range []bool{false, true} {
		if got := label(serveAt(own, 0), "r", term, "/__bb/machine").Header().Get("Content-Security-Policy"); got != machine {
			t.Errorf("own tabs %v, the machine page: CSP %q", own, got)
		}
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
	// A browser that cached one setting's files must never revalidate them as
	// the other's.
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
	for _, host := range []string{"t" + app[1:], "evil.test", app + ".evil.test", strings.Replace(app, ".u.lem.test", ".x.lem.test", 1)} {
		if got := label(on, "a", host, "/__bb/start").Header().Get("Content-Security-Policy"); strings.Contains(got, "https://t") {
			t.Errorf("%s named a tab shell: %q", host, got)
		}
	}
	withPort := serveAt(true, 8443)
	want := "script-src 'self'; frame-ancestors " + cptest.Origin + " https://t" + app[1:] + ":8443"
	if got := label(withPort, "a", app+":8443", "/__bb/clear").Header().Get("Content-Security-Policy"); got != want {
		t.Errorf("own tabs on, port 8443: CSP %q, want %q", got, want)
	}
}

// The terminal frame's files are named under a path that carries a hash of them and are served
// immutable there, so a terminal opened again asks the server for none of them; the page itself
// is asked for every time. The planted failures: a page of another build, or of the other
// own-tab setting, asking for its files must be refused and nothing of the refusal kept, never
// given this build's; an app's host serves none of them.
func TestTerminalFilesAreImmutableUnderTheirHash(t *testing.T) {
	app, term := labelHosts(t)
	rt := t.TempDir()
	write(t, rt, map[string]string{
		"label-start.html": "<script src=\"/__bitbang__/app-frame.js\"></script>",
		"term.html":        "<!-- term __BB_BUILD__ --><script type=\"module\" src=\"/__bitbang__/b/__BB_FILES__/term.js\"></script>",
		"clear.html":       "clear",
		"machine.html":     "machine",
		"term.js":          "import './lem-config.js';",
		"lem-config.js":    "export const BUILD='__BB_BUILD__'; export const OWN_TAB='__LEM_OWN_TAB__';",
		"app-frame.js":     "// app frame",
	})
	serveAt := func(ownTab bool) *serve.Server {
		s, err := serve.New(serve.Options{PublicOrigin: cptest.Origin, Suffix: cptest.Suffix, RuntimeDir: rt, OwnTab: ownTab})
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
	files := regexp.MustCompile(`/__bitbang__/b/([0-9a-f]{12})/term\.js`)
	stampOf := func(s *serve.Server) string {
		page := label(s, "r", term, "/__bb/term")
		if cc := page.Header().Get("Cache-Control"); cc != "no-cache" {
			t.Errorf("the page is served %q: it must be asked for every time", cc)
		}
		m := files.FindStringSubmatch(page.Body.String())
		if m == nil {
			t.Fatalf("the page names no files' path: %q", page.Body.String())
		}
		return m[1]
	}
	off := serveAt(false)
	stamp := stampOf(off)
	for _, name := range []string{"term.js", "lem-config.js"} {
		w := label(off, "r", term, "/__bitbang__/b/"+stamp+"/"+name)
		h := w.Header()
		if w.Code != http.StatusOK || h.Get("Cache-Control") != "public, max-age=31536000, immutable" ||
			h.Get("Cross-Origin-Resource-Policy") != "same-origin" || h.Get("X-Content-Type-Options") != "nosniff" ||
			h.Get("Content-Type") != "text/javascript; charset=utf-8" {
			t.Errorf("%s at its hash: %d %v", name, w.Code, h)
		}
		if strings.Contains(w.Body.String(), "__") {
			t.Errorf("%s at its hash is not spliced: %q", name, w.Body.String())
		}
		// Where every other page finds them, as before.
		if cc := label(off, "r", term, "/__bitbang__/"+name).Header().Get("Cache-Control"); cc != "no-cache" {
			t.Errorf("%s at its old path: %q", name, cc)
		}
	}
	refused := func(what string, w *httptest.ResponseRecorder) {
		t.Helper()
		if w.Code != http.StatusForbidden || w.Header().Get("Cache-Control") != "no-store" || strings.Contains(w.Body.String(), "BUILD") {
			t.Errorf("%s: %d %v %q", what, w.Code, w.Header(), w.Body.String())
		}
	}
	refused("another build's file", label(off, "r", term, "/__bitbang__/b/0123456789ab/term.js"))
	refused("no hash", label(off, "r", term, "/__bitbang__/b//term.js"))
	refused("a file on no list at the hash", label(off, "r", term, "/__bitbang__/b/"+stamp+"/app-frame.js"))
	refused("a page at the hash", label(off, "r", term, "/__bitbang__/b/"+stamp+"/term.html"))
	refused("the files' path on an app's host", label(off, "a", app, "/__bitbang__/b/"+stamp+"/lem-config.js"))
	if strings.Contains(label(off, "a", app, "/__bb/start").Body.String(), "/__bitbang__/b/") {
		t.Error("an app's page was moved to the terminal's files")
	}
	// A setting spliced into the files is part of the hash: a browser that cached the files of
	// one setting never takes them for the other's.
	on := serveAt(true)
	if other := stampOf(on); other == stamp {
		t.Errorf("own tabs off and on share the files' path %q", stamp)
	} else {
		refused("the other setting's files", label(on, "r", term, "/__bitbang__/b/"+stamp+"/lem-config.js"))
		if w := label(on, "r", term, "/__bitbang__/b/"+other+"/lem-config.js"); !strings.Contains(w.Body.String(), "OWN_TAB='on'") {
			t.Errorf("own tabs on, at its hash: %q", w.Body.String())
		}
	}
	// And so are the files: another build has another path.
	write(t, rt, map[string]string{"term.js": "import './lem-config.js'; // the next build"})
	if next := stampOf(serveAt(false)); next == stamp {
		t.Errorf("a changed file kept the files' path %q", stamp)
	}
}

// The dashboard's build joins the terminal's modules into a few files. They are served in the
// modules' place at the files' path alone, and are part of its hash: a browser that holds one
// build's script never runs it beside another's.
func TestJoinedTerminalScriptsAreServedAtTheFilesPath(t *testing.T) {
	_, term := labelHosts(t)
	rt := t.TempDir()
	write(t, rt, map[string]string{
		"term.html":     "/__bitbang__/b/__BB_FILES__/term.js",
		"term.js":       "import './lem-config.js'; // module",
		"lem-config.js": "export const BUILD='__BB_BUILD__';",
	})
	at := func(joined map[string]string) (*serve.Server, error) {
		dash := t.TempDir()
		write(t, dash, map[string]string{"index.html": "dashboard"})
		write(t, dash, joined)
		return serve.New(serve.Options{PublicOrigin: cptest.Origin, Suffix: cptest.Suffix, RuntimeDir: rt, DashboardDir: dash})
	}
	ask := func(s *serve.Server, path, accept string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, "https://"+term+path, nil)
		r.Header.Set("Sec-Fetch-Dest", "iframe")
		r.Header.Set("Accept-Encoding", accept)
		w := httptest.NewRecorder()
		s.Label(w, r, "r")
		return w
	}
	long := "// joined" + strings.Repeat(" and long", 500)
	var logs bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })
	paths := map[string]bool{}
	for _, body := range []string{"", "// joined", long} {
		logs.Reset()
		joined := map[string]string{}
		want := "import './lem-config.js'; // module"
		if body != "" {
			joined["__lem/term/term.js"], want = body, body
		}
		s, err := at(joined)
		if err != nil {
			t.Fatal(err)
		}
		if said := strings.Contains(logs.String(), "__lem/term"); said != (body == "") {
			t.Errorf("%.20q: the log at start: %q", body, logs.String())
		}
		p := ask(s, "/__bb/term", "").Body.String()
		paths[p] = true
		if w := ask(s, p, ""); w.Code != http.StatusOK || w.Body.String() != want {
			t.Errorf("at the files' path: %d %.60q, want %.60q", w.Code, w.Body.String(), want)
		}
		if w := ask(s, p, "gzip"); (w.Header().Get("Content-Encoding") == "gzip") != (body == long) {
			t.Errorf("%.20q is sent as %q", body, w.Header().Get("Content-Encoding"))
		}
		if w := ask(s, "/__bitbang__/term.js", ""); w.Body.String() != "import './lem-config.js'; // module" {
			t.Errorf("the module at its own path: %.60q", w.Body.String())
		}
		if w := ask(s, strings.Replace(p, "term.js", "lem-config.js", 1), ""); w.Code != http.StatusOK {
			t.Errorf("a file that is not joined: %d", w.Code)
		}
	}
	if len(paths) != 3 {
		t.Errorf("three builds share a files' path: %v", paths)
	}
	for _, name := range []string{"app-frame.js", "chunk-1a2b.js", "term.html", "vendor/xterm-6.0.0/evil.js"} {
		if _, err := at(map[string]string{"__lem/term/" + name: "x"}); err == nil || !strings.Contains(err.Error(), name) {
			t.Errorf("%s among the joined scripts: %v", name, err)
		}
	}
}

// One file asked for outside the hashed path would come from whichever build answers.
func TestTheTerminalPageNamesEveryFileUnderItsHash(t *testing.T) {
	page, err := os.ReadFile("../../control/web/term.html")
	if err != nil {
		t.Fatal(err)
	}
	names := regexp.MustCompile(`(?:src|href)="([^"]*)"`).FindAllStringSubmatch(string(page), -1)
	if len(names) == 0 {
		t.Fatal("no files named")
	}
	for _, n := range names {
		if !strings.HasPrefix(n[1], "/__bitbang__/b/__BB_FILES__/") {
			t.Errorf("%s is named outside the hashed path", n[1])
		}
	}
}

// The policy of the page that hands on names one inline script; a page it does not cover whole is a
// broken build, found at the start and not by the browser.
func TestRefusesAnOpenPageOfAnotherShape(t *testing.T) {
	for name, body := range map[string]string{
		"no script":      "<p>x</p>",
		"two scripts":    "<script>a()</script><script>b()</script>",
		"a script's src": `<script>a()</script><script src="/x.js"></script>`,
	} {
		rt := t.TempDir()
		if err := os.WriteFile(filepath.Join(rt, "label-open.html"), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := serve.New(serve.Options{PublicOrigin: cptest.Origin, Suffix: cptest.Suffix, RuntimeDir: rt, OwnTab: true}); err == nil {
			t.Errorf("%s: started", name)
		}
	}
}
