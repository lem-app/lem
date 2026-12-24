// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package auth_test

import (
	"crypto/sha256"
	"encoding/base64"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/cptest"
)

// What a browser sends when a person follows a link or a redirect.
var navigation = http.Header{"Sec-Fetch-Mode": {"navigate"}, "Sec-Fetch-Dest": {"document"},
	"Sec-Fetch-Site": {"cross-site"}, "Accept": {"text/html,application/xhtml+xml,*/*;q=0.8"}}

// What a script's fetch sends.
var apiCall = http.Header{"Sec-Fetch-Mode": {"cors"}, "Sec-Fetch-Dest": {"empty"},
	"Sec-Fetch-Site": {"same-origin"}, "Accept": {"application/json"}}

var h1 = regexp.MustCompile(`<h1>([^<]*)</h1>`)

var fontURL = regexp.MustCompile(`@font-face\{[^}]*url\(([^)]*)\)`)

// Every file the page's stylesheet loads, as the policy must name them.
func fontSources(css string) string {
	var srcs []string
	for _, m := range fontURL.FindAllStringSubmatch(css, -1) {
		srcs = append(srcs, cptest.Origin+m[1])
	}
	if len(srcs) == 0 {
		return ""
	}
	return "font-src " + strings.Join(srcs, " ") + "; "
}

// A page: its status, its one heading, the policy every such page carries, and nothing that
// runs, loads or styles beyond the one stylesheet the policy names by hash.
func page(t *testing.T, resp *cptest.Response, status int, title string) string {
	t.Helper()
	body := string(resp.Body)
	if resp.Status != status || !strings.HasPrefix(resp.Header.Get("Content-Type"), "text/html") {
		t.Fatalf("want a %d page, got %d %s %s", status, resp.Status, resp.Header.Get("Content-Type"), body)
	}
	if m := h1.FindStringSubmatch(body); m == nil || m[1] != title {
		t.Fatalf("heading %q, want %q:\n%s", m, title, body)
	}
	csp := resp.Header.Get("Content-Security-Policy")
	css := body[strings.Index(body, "<style>")+len("<style>") : strings.Index(body, "</style>")]
	sum := sha256.Sum256([]byte(css))
	fontSrc := fontSources(css)
	if want := "default-src 'none'; style-src 'sha256-" + base64.StdEncoding.EncodeToString(sum[:]) +
		"'; " + fontSrc + "base-uri 'none'; frame-ancestors 'none'; form-action 'none'"; csp != want {
		t.Fatalf("CSP %q does not name exactly the page's stylesheet: %q", csp, want)
	}
	for _, bad := range []string{"<script", " style=", "http:", "https:", "<img", "<link", "<form", "<iframe"} {
		if strings.Contains(body, bad) {
			t.Fatalf("the page carries %q:\n%s", bad, body)
		}
	}
	if strings.Count(body, "<style>") != 1 || strings.Count(body, `class="primary"`) != 1 {
		t.Fatalf("one stylesheet and one primary action:\n%s", body)
	}
	return body
}

func problem(t *testing.T, resp *cptest.Response, status int, code string) {
	t.Helper()
	if resp.Status != status || resp.Error() != code {
		t.Fatalf("want the problem %d %s, got %d %s", status, code, resp.Status, resp.Body)
	}
}

func reasons(t *testing.T, h *cptest.Harness, typ audit.Type) []string {
	t.Helper()
	evs, err := h.Core.DB.AuditEvents(t.Context(), typ)
	if err != nil {
		t.Fatal(err)
	}
	out := []string{}
	for _, e := range evs {
		out = append(out, e.Reason)
	}
	return out
}

func withQuery(t *testing.T, cb string, set func(url.Values)) string {
	t.Helper()
	u, err := url.Parse(cb)
	if err != nil {
		t.Fatal(err)
	}
	q := u.Query()
	set(q)
	u.RawQuery = q.Encode()
	return u.RequestURI()
}

// Each ending of a callback: a person's browser gets a page, a script the problem document, at
// the same status and with the same audit event as each other.
func TestCallbackOutcomes(t *testing.T) {
	cases := []struct {
		name, title string
		// Empty: not recorded, since anyone can cause one as often as they like.
		reason  string
		prepare func(t *testing.T, b *cptest.Browser) string
		// Whether the page offers to start an attempt at the provider.
		retries bool
	}{
		{"no preauth cookie", "This sign-in expired", "", func(t *testing.T, b *cptest.Browser) string {
			cb := b.Authorize(b.StartLogin("idp", ""), cptest.Alice.Subject)
			delete(b.Jar, auth.PreauthCookie)
			return cb
		}, false},
		{"attempt already used", "This sign-in expired", "", func(t *testing.T, b *cptest.Browser) string {
			cb := b.Authorize(b.StartLogin("idp", ""), cptest.Alice.Subject)
			pre := b.Jar[auth.PreauthCookie]
			if resp := b.Callback(cb); resp.Status != http.StatusFound {
				t.Fatalf("first callback: %d %s", resp.Status, resp.Body)
			}
			b.Jar[auth.PreauthCookie] = pre
			delete(b.Jar, auth.SessionCookie)
			return cb
		}, false},
		{"state altered", "This sign-in expired", "state", func(t *testing.T, b *cptest.Browser) string {
			return withQuery(t, b.Authorize(b.StartLogin("gh", ""), cptest.AliceGH.Login),
				func(q url.Values) { q.Set("state", "forged") })
		}, true},
		{"cancelled at the provider", "Sign-in cancelled", "provider_error", func(t *testing.T, b *cptest.Browser) string {
			return withQuery(t, b.Authorize(b.StartLogin("gh", ""), cptest.AliceGH.Login), func(q url.Values) {
				q.Del("code")
				q.Set("error", "access_denied")
			})
		}, false},
		{"provider down", "GitHub isn’t responding", "provider_error", func(t *testing.T, b *cptest.Browser) string {
			return withQuery(t, b.Authorize(b.StartLogin("gh", ""), cptest.AliceGH.Login), func(q url.Values) {
				q.Del("code")
				q.Set("error", "temporarily_unavailable")
			})
		}, true},
		{"anything else", "Couldn’t sign you in", "issuer.param", func(t *testing.T, b *cptest.Browser) string {
			return withQuery(t, b.Authorize(b.StartLogin("idp", ""), cptest.Alice.Subject),
				func(q url.Values) { q.Set("iss", "https://evil.test") })
		}, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			h := cptest.New(t)
			b := h.NewBrowser()
			body := page(t, b.DoHeader(http.MethodGet, c.prepare(t, b), nil, navigation.Clone()), http.StatusBadRequest, c.title)
			if got := strings.Contains(body, `href="/auth/login`); got != c.retries {
				t.Fatalf("offers to start an attempt: %v, want %v:\n%s", got, c.retries, body)
			}
			api := h.NewBrowser()
			problem(t, api.DoHeader(http.MethodGet, c.prepare(t, api), nil, apiCall.Clone()), http.StatusBadRequest, "bad_request")
			want := []string{}
			if c.reason != "" {
				want = []string{c.reason, c.reason}
			}
			if got := reasons(t, h, audit.SignInFailed); !slices.Equal(got, want) {
				t.Fatalf("audit %v, want %v", got, want)
			}
			if b.Jar[auth.SessionCookie] != "" || api.Jar[auth.SessionCookie] != "" {
				t.Fatal("a session cookie was set")
			}
		})
	}
}

func TestCallbackWithoutAnAttemptIsNotRecorded(t *testing.T) {
	h := cptest.New(t)
	for name, jar := range map[string]map[string]string{
		"no preauth cookie":                  nil,
		"a preauth cookie of its own making": {auth.PreauthCookie: "made-up"},
	} {
		for range 50 {
			problem(t, h.Do(cptest.Request{Method: http.MethodGet, Path: "/auth/callback/idp", Cookies: jar}),
				http.StatusBadRequest, "bad_request")
		}
		if got := reasons(t, h, audit.SignInFailed); len(got) != 0 {
			t.Errorf("%s: %d rows for 50 requests", name, len(got))
		}
	}
}

// No query parameter puts words on the page: what the provider sent back selects among fixed
// outcomes and is never shown.
func TestCallbackPageReflectsNothing(t *testing.T) {
	h := cptest.New(t)
	b := h.NewBrowser()
	cb := withQuery(t, b.Authorize(b.StartLogin("gh", ""), cptest.AliceGH.Login), func(q url.Values) {
		q.Del("code")
		q.Set("error", `<b>x</b>`)
		q.Set("error_description", "planted-description")
	})
	body := page(t, b.DoHeader(http.MethodGet, cb, nil, navigation.Clone()), http.StatusBadRequest, "Couldn’t sign you in")
	if strings.Contains(body, "<b>x") || strings.Contains(body, "planted-description") {
		t.Fatalf("the page shows what the query said:\n%s", body)
	}
}

func TestStepUpOutcomes(t *testing.T) {
	h := cptest.New(t)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	body := page(t, b.DoHeader(http.MethodGet, b.Authorize(b.StartStepUp(), cptest.Bob.Subject), nil, navigation.Clone()),
		http.StatusBadRequest, "That’s a different IdP account")
	if !strings.Contains(body, `href="/"`) {
		t.Fatalf("no way back to Lem:\n%s", body)
	}
	problem(t, b.DoHeader(http.MethodGet, b.Authorize(b.StartStepUp(), cptest.Bob.Subject), nil, apiCall.Clone()),
		http.StatusBadRequest, "bad_request")
	if got := reasons(t, h, audit.StepUpFailed); len(got) != 2 || got[0] != "identity_mismatch" || got[1] != "identity_mismatch" {
		t.Fatalf("audit %v", got)
	}

	// Signed out: a page that leads to sign-in, or the problem for a script.
	out := h.NewBrowser()
	nav := navigation.Clone()
	nav.Set("Sec-Fetch-Site", "same-origin")
	page(t, out.DoHeader(http.MethodGet, "/auth/step-up?return_to=/", nil, nav), http.StatusUnauthorized, "You’re signed out")
	api := apiCall.Clone()
	problem(t, out.DoHeader(http.MethodGet, "/auth/step-up?return_to=/", nil, api), http.StatusUnauthorized, "unauthenticated")
}

func TestLoginStartOutcomes(t *testing.T) {
	h := cptest.New(t)
	b := h.NewBrowser()
	nav := navigation.Clone()
	nav.Set("Sec-Fetch-Site", "same-origin")
	page(t, b.DoHeader(http.MethodGet, "/auth/login?issuer=nope", nil, nav), http.StatusBadRequest, "Couldn’t start signing in")
	problem(t, b.DoHeader(http.MethodGet, "/auth/login?issuer=nope", nil, apiCall.Clone()), http.StatusBadRequest, "bad_request")

	// Sent by another site: a page that continues only on the person's own click.
	foreign := page(t, b.DoHeader(http.MethodGet, "/auth/login?issuer=gh&return_to=/settings", nil, navigation.Clone()),
		http.StatusForbidden, "Continue to Lem?")
	if !strings.Contains(foreign, `href="/auth/login?issuer=gh&amp;return_to=%2Fsettings"`) {
		t.Fatalf("no link that continues:\n%s", foreign)
	}
}

func TestLinkOutcomes(t *testing.T) {
	h := cptest.New(t)
	bobGH := h.NewBrowser()
	bobGH.Login("gh", cptest.BobGH.Login)
	alice := h.NewBrowser()
	alice.Login("idp", cptest.Alice.Subject)
	resp := alice.DoHeader(http.MethodGet, alice.Authorize(startLink(t, alice, "gh"), cptest.BobGH.Login), nil, navigation.Clone())
	body := page(t, resp, http.StatusConflict, "Can’t connect this GitHub account")
	if !strings.Contains(body, `href="/settings"`) {
		t.Fatalf("no way back to Settings:\n%s", body)
	}
	cb := withQuery(t, alice.Authorize(startLink(t, alice, "gh"), cptest.AliceGH.Login), func(q url.Values) {
		q.Del("code")
		q.Set("error", "access_denied")
	})
	page(t, alice.DoHeader(http.MethodGet, cb, nil, navigation.Clone()), http.StatusBadRequest, "Connecting cancelled")
	if got := reasons(t, h, audit.IdentityLinkFailed); len(got) != 2 || got[0] != "identity_taken.gh" || got[1] != "provider_error" {
		t.Fatalf("audit %v", got)
	}
}

// The page says the address has an account and nothing about how that account signs in: its
// bytes are the same whichever provider that is.
func TestAccountExistsPageNamesNoProvider(t *testing.T) {
	render := func(provider string) []byte {
		h := cptest.New(t, func(s *cptest.Setup) { s.Config.Issuers[1].EmailVerifiedTrusted = true })
		h.NewBrowser().Login(provider, cptest.Alice.Subject)
		b := h.NewBrowser()
		resp := b.DoHeader(http.MethodGet, b.Authorize(b.StartLogin("gh", ""), cptest.AliceGH.Login), nil, navigation.Clone())
		body := page(t, resp, http.StatusConflict, "You already have a Lem account")
		if strings.Contains(body, "IdP") || strings.Contains(body, "Other") || !strings.Contains(body, existsText) {
			t.Fatalf("the page names the account's provider, or says nothing:\n%s", body)
		}
		// A script is answered as before: the same page.
		b2 := h.NewBrowser()
		api := b2.DoHeader(http.MethodGet, b2.Authorize(b2.StartLogin("gh", ""), cptest.AliceGH.Login), nil, apiCall.Clone())
		if api.Status != http.StatusConflict || string(api.Body) != body {
			t.Fatalf("a script got %d %s", api.Status, api.Body)
		}
		if got := reasons(t, h, audit.SignInFailed); len(got) != 2 || got[0] != "account_exists" {
			t.Fatalf("audit %v", got)
		}
		return resp.Body
	}
	if a, b := render("idp"), render("other"); string(a) != string(b) {
		t.Fatalf("the page differs by the account's provider:\n%s\n---\n%s", a, b)
	}
}

// A display name is the operator's text, not markup.
func TestPageEscapesTheProviderName(t *testing.T) {
	h := cptest.New(t, func(s *cptest.Setup) { s.Config.Issuers[2].DisplayName = `Git<b>Hub"&` })
	b := h.NewBrowser()
	cb := withQuery(t, b.Authorize(b.StartLogin("gh", ""), cptest.AliceGH.Login), func(q url.Values) {
		q.Del("code")
		q.Set("error", "access_denied")
	})
	body := page(t, b.DoHeader(http.MethodGet, cb, nil, navigation.Clone()), http.StatusBadRequest, "Sign-in cancelled")
	if strings.Contains(body, "<b>") || !strings.Contains(body, "Git&lt;b&gt;Hub&#34;&amp;") {
		t.Fatalf("the name is not escaped:\n%s", body)
	}
}

// Without Fetch Metadata, a request that accepts HTML is a person's; one that does not, a script's.
func TestNavigationWithoutFetchMetadata(t *testing.T) {
	for _, c := range []struct {
		accept string
		want   bool
	}{{"text/html,*/*", true}, {"application/json", false}, {"", false}, {"*/*", false}} {
		r, _ := http.NewRequest(http.MethodGet, "/auth/callback/gh", nil)
		if c.accept != "" {
			r.Header.Set("Accept", c.accept)
		}
		if got := auth.Navigation(r); got != c.want {
			t.Errorf("Accept %q: navigation %v", c.accept, got)
		}
	}
	r, _ := http.NewRequest(http.MethodGet, "/auth/callback/gh", nil)
	r.Header.Set("Sec-Fetch-Mode", "cors")
	r.Header.Set("Accept", "text/html")
	if auth.Navigation(r) {
		t.Error("a fetch that accepts HTML is a navigation")
	}
}

// With the dashboard's fonts built, the pages set their type in them, and the policy lets them
// load those files from this origin and nothing else.
func TestPagesFonts(t *testing.T) {
	rt, dash := t.TempDir(), t.TempDir()
	fonts := []string{"/assets/InstrumentSans-Regular-R1_a.woff2", "/assets/InstrumentSans-Medium-M2-b.woff2",
		"/assets/InstrumentSans-SemiBold-Ab12_cd.woff2"}
	files := map[string]string{"index.html": "<!doctype html>", "/assets/InstrumentSans-Bold-x.woff2": "wOF2"}
	for _, f := range fonts {
		files[f] = "wOF2"
	}
	for name, b := range files {
		p := filepath.Join(dash, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(b), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(rt, "lem-config.js"), []byte("//"), 0o644); err != nil {
		t.Fatal(err)
	}
	h := cptest.New(t, func(s *cptest.Setup) { s.Config.RuntimeDir, s.Config.DashboardDir = rt, dash })
	b := h.NewBrowser()
	nav := navigation.Clone()
	nav.Set("Sec-Fetch-Site", "same-origin")
	resp := b.DoHeader(http.MethodGet, "/auth/login?issuer=nope", nil, nav)
	body := page(t, resp, http.StatusBadRequest, "Couldn’t start signing in")
	for i, w := range []string{"400", "500", "600"} {
		if !strings.Contains(body, `url(`+fonts[i]+`) format("woff2");font-weight:`+w+`;font-style:normal;font-display:swap}`) {
			t.Fatalf("no face for weight %s:\n%s", w, body)
		}
	}
	if !strings.Contains(body, `body{font-family:"Instrument Sans",`) || strings.Contains(body, "Bold-x") {
		t.Fatalf("the type is not the dashboard's, or another file is named:\n%s", body)
	}
	csp := resp.Header.Get("Content-Security-Policy")
	if want := "font-src " + cptest.Origin + fonts[0] + " " + cptest.Origin + fonts[1] + " " + cptest.Origin + fonts[2] + "; "; !strings.Contains(csp, want) ||
		strings.Contains(csp, "'self'") {
		t.Fatalf("CSP %q", csp)
	}
	for _, font := range fonts {
		f := b.DoHeader(http.MethodGet, font, nil, http.Header{"Sec-Fetch-Dest": {"font"}, "Sec-Fetch-Mode": {"cors"},
			"Sec-Fetch-Site": {"same-origin"}})
		if f.Status != http.StatusOK || f.Header.Get("Content-Type") != "font/woff2" ||
			f.Header.Get("Cache-Control") != "public, max-age=31536000, immutable" {
			t.Fatalf("%s: %d %v", font, f.Status, f.Header)
		}
	}
}
