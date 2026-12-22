// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package server_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/serve"
	"github.com/lem-app/lem/internal/cp/server"
)

// An app's address opened at top level is in the request line before any page code can run. The
// answer is the same for every address and says nothing of it, in its bytes or its headers, and
// nothing the server logs or stores holds it.
func TestAnAppAddressAtTopLevelIsAnsweredAlikeAndKeptNowhere(t *testing.T) {
	const canary = "LEMCANARY"
	var logged bytes.Buffer
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logged, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(old) })
	h := servedHarness(t, servedDash(t))
	core := strings.Repeat("a", 20) + "." + cptest.CrossSiteSuffix
	top := http.Header{"Sec-Fetch-Dest": {"document"}, "Sec-Fetch-Mode": {"navigate"}, "Sec-Fetch-Site": {"none"}}
	ask := func(host, path string, hdr http.Header) (int, string, http.Header) {
		r := h.Do(cptest.Request{Method: http.MethodGet, Path: path, Host: host + core, Header: hdr})
		return r.Status, string(r.Body), r.Header
	}
	_, want, _ := ask("a", "/", top)
	if !strings.Contains(want, "location.replace(to)") {
		t.Fatalf("the front page at top level is not the page that hands on: %q", want)
	}
	// The policy lets in the served page's one script by its hash, and nothing the app could serve.
	_, script, _ := strings.Cut(want, "<script>")
	script, _, _ = strings.Cut(script, "</script>")
	if n := strings.Count(want, "<script"); n != 1 || script == "" {
		t.Fatalf("%d scripts on the page, want the inline one:\n%s", n, want)
	}
	sum := sha256.Sum256([]byte(script))
	policy := "default-src 'none'; script-src 'sha256-" + base64.StdEncoding.EncodeToString(sum[:]) + "'; frame-ancestors 'none'"
	for _, path := range []string{"/" + canary + "/x?token=" + canary, "/index.html?" + canary, "/v1/" + canary,
		"/healthz?" + canary, "/admin?" + canary, "/admin/" + canary, server.StagingRunsPath, serve.ManifestPath} {
		status, body, hd := ask("a", path, top)
		if status != http.StatusOK || body != want {
			t.Errorf("%s: %d, another answer than the front page's: %q", path, status, body)
		}
		if s := fmt.Sprint(hd); strings.Contains(s, canary) {
			t.Errorf("%s: the answer's headers name it: %s", path, s)
		}
		for name, v := range map[string]string{"Referrer-Policy": "no-referrer", "Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff", "Origin-Agent-Cluster": "?1", "X-Robots-Tag": "noindex",
			"Content-Security-Policy": policy} {
			if got := hd.Get(name); got != v {
				t.Errorf("%s: %s %q, want %q", path, name, got, v)
			}
		}
	}
	// What the label worker asks for in the address's place: a fetch, not a navigation.
	if status, body, _ := ask("a", "/__bb/open", http.Header{"Sec-Fetch-Dest": {"empty"}, "Sec-Fetch-Mode": {"cors"}}); status != http.StatusOK || body != want {
		t.Errorf("the worker's ask: %d %q", status, body)
	}
	// Never in place of a frame's page, for a fetch, or on a terminal's host.
	for name, r := range map[string]struct {
		host, path string
		hdr        http.Header
	}{
		"in a frame":          {"a", "/x", http.Header{"Sec-Fetch-Dest": {"iframe"}, "Sec-Fetch-Mode": {"navigate"}}},
		"a fetch":             {"a", "/x", http.Header{"Sec-Fetch-Dest": {"empty"}}},
		"no Fetch Metadata":   {"a", "/x", nil},
		"the frame's page":    {"a", "/__bb/start", top},
		"a terminal's host":   {"r", "/x", top},
		"a terminal's /open":  {"r", "/__bb/open", top},
		"a worker of its own": {"a", "/x", http.Header{"Service-Worker": {"script"}, "Sec-Fetch-Dest": {"document"}, "Sec-Fetch-Mode": {"navigate"}}},
	} {
		if _, body, _ := ask(r.host, r.path, r.hdr); body == want {
			t.Errorf("%s: answered with the page for a top-level load", name)
		}
	}
	if strings.Contains(logged.String(), canary) {
		t.Errorf("the control plane logged the address:\n%s", logged.String())
	}
	if found := h.StoredWhere(canary); len(found) > 0 {
		t.Errorf("the control plane stored the address in %v", found)
	}
}

// Where own tabs are off there is no tab to hand on to: the refusal page, as ever.
func TestAnAppAddressAtTopLevelIsRefusedWithoutOwnTabs(t *testing.T) {
	h := cptest.New(t, func(s *cptest.Setup) {
		s.Config.RuntimeDir, s.Config.DashboardDir, s.Config.OriginSuffix = runtimeDir, servedDash(t), cptest.CrossSiteSuffix
	})
	for _, path := range []string{"/x", "/__bb/open", "/healthz", "/admin", "/admin/x"} {
		r := h.Do(cptest.Request{Method: http.MethodGet, Path: path, Host: "a" + strings.Repeat("a", 20) + "." + cptest.CrossSiteSuffix,
			Header: http.Header{"Sec-Fetch-Dest": {"document"}, "Sec-Fetch-Mode": {"navigate"}}})
		if r.Status != http.StatusForbidden || !strings.Contains(string(r.Body), "only works inside the Lem dashboard") {
			t.Errorf("%s: %d %q", path, r.Status, r.Body)
		}
	}
}

// Off where the frames are same-site with the dashboard even when turned on.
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
					t.Errorf("%s %s names its tab shell %v, want %v: %q", p.prefix, p.path, got, c.want, csp)
				}
			}
			resp := h.Do(cptest.Request{Method: http.MethodGet, Path: "/__bitbang__/lem-config.js", Host: "a" + core + "." + c.suffix,
				Header: http.Header{"Sec-Fetch-Dest": {"script"}, "Sec-Fetch-Site": {"same-origin"}}})
			want := "export const OWN_TAB='';"
			if c.want {
				want = "export const OWN_TAB='on';"
			}
			if got := string(resp.Body); got != want {
				t.Errorf("lem-config.js %d %q, want %q", resp.Status, got, want)
			}
		})
	}
}
