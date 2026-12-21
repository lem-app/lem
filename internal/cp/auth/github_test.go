// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package auth_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/oidctest"
	"github.com/lem-app/lem/internal/cp/store"
)

func ghUser(t *testing.T, h *cptest.Harness, b *cptest.Browser) store.User {
	t.Helper()
	_, _, id := b.Me()
	u, err := h.Core.DB.UserByID(t.Context(), id)
	if err != nil {
		t.Fatal(err)
	}
	return u
}

func TestGitHubFlowBinding(t *testing.T) {
	t.Run("the authorization request and the code exchange", func(t *testing.T) {
		h := cptest.New(t)
		b := h.NewBrowser()
		authURL := b.StartLogin("gh", "/machines")
		u, _ := url.Parse(authURL)
		q := u.Query()
		if u.Scheme+"://"+u.Host+u.Path != h.GitHub.URL()+"/login/oauth/authorize" {
			t.Fatalf("authorize at %s", authURL)
		}
		if q.Get("code_challenge_method") != "S256" || len(q.Get("code_challenge")) != 43 || q.Get("state") == "" ||
			q.Get("client_id") != cptest.GitHubClientID || q.Get("redirect_uri") != cptest.Origin+"/auth/callback/gh" {
			t.Fatalf("authorization request %v", q)
		}
		if q.Has("nonce") || q.Has("max_age") || q.Has("scope") {
			t.Fatalf("OIDC parameters sent to GitHub: %v", q)
		}
		if resp := b.Callback(b.Authorize(authURL, cptest.AliceGH.Login)); resp.Status != http.StatusFound || resp.Location != "/machines" {
			t.Fatalf("callback: %d %s", resp.Status, resp.Body)
		}
		tr := h.GitHub.LastTokenRequest()
		sum := sha256.Sum256([]byte(tr.Get("code_verifier")))
		if tr.Get("code_verifier") == "" || base64.RawURLEncoding.EncodeToString(sum[:]) != q.Get("code_challenge") {
			t.Fatalf("the code exchange did not send the PKCE verifier: %v", tr)
		}
		if tr.Get("client_secret") != cptest.ClientSecret || tr.Get("redirect_uri") != cptest.Origin+"/auth/callback/gh" {
			t.Fatalf("code exchange %v", tr)
		}
		gu := ghUser(t, h, b)
		if gu.Issuer != h.GitHub.URL() || gu.Subject != strconv.FormatInt(cptest.AliceGH.ID, 10) ||
			gu.Email != "alice@example.test" || !gu.EmailVerified || gu.DisplayName != "Alice" {
			t.Fatalf("user %+v", gu)
		}
	})
	t.Run("a wrong state", func(t *testing.T) {
		h := cptest.New(t)
		b := h.NewBrowser()
		cb := b.Authorize(b.StartLogin("gh", ""), cptest.AliceGH.Login)
		u, _ := url.Parse(cb)
		q := u.Query()
		q.Set("state", "forged")
		u.RawQuery = q.Encode()
		refused(t, b, b.Callback(u.RequestURI()))
	})
	t.Run("a reused state", func(t *testing.T) {
		h := cptest.New(t)
		b := h.NewBrowser()
		cb := b.Authorize(b.StartLogin("gh", ""), cptest.AliceGH.Login)
		pre := b.Jar[auth.PreauthCookie]
		if resp := b.Callback(cb); resp.Status != http.StatusFound {
			t.Fatalf("first callback: %d %s", resp.Status, resp.Body)
		}
		replay := h.NewBrowser()
		replay.Jar[auth.PreauthCookie] = pre
		refused(t, replay, replay.Callback(cb))
	})
	t.Run("the state of another browser's attempt", func(t *testing.T) {
		h := cptest.New(t)
		victim, attacker := h.NewBrowser(), h.NewBrowser()
		cb := victim.Authorize(victim.StartLogin("gh", ""), cptest.AliceGH.Login)
		attacker.StartLogin("gh", "")
		refused(t, attacker, attacker.Callback(cb))
	})
	t.Run("on the Google slug", func(t *testing.T) {
		h := cptest.New(t)
		b := h.NewBrowser()
		cb := b.Authorize(b.StartLogin("gh", ""), cptest.AliceGH.Login)
		refused(t, b, b.Callback(strings.Replace(cb, "/auth/callback/gh", "/auth/callback/idp", 1)))
		evs, _ := h.Core.DB.AuditEvents(t.Context(), audit.SignInFailed)
		if len(evs) != 1 || evs[0].Reason != "issuer.path" {
			t.Fatalf("audit %+v", evs)
		}
		b2 := h.NewBrowser()
		cb2 := b2.Authorize(b2.StartLogin("idp", ""), cptest.Alice.Subject)
		refused(t, b2, b2.Callback(strings.Replace(cb2, "/auth/callback/idp", "/auth/callback/gh", 1)))
	})
	t.Run("no primary verified email", func(t *testing.T) {
		h := cptest.New(t)
		h.GitHub.AddUser(oidctest.GitHubUser{ID: 77, Login: "carol", Emails: []oidctest.GitHubEmail{
			{Email: "carol@verified.test", Verified: true},
			{Email: "carol@unverified.test", Primary: true},
		}})
		b := h.NewBrowser()
		b.Login("gh", "carol")
		gu := ghUser(t, h, b)
		if gu.EmailVerified || gu.Email != "carol@unverified.test" || gu.DisplayName != "carol" {
			t.Fatalf("an unverified primary address counts as verified: %+v", gu)
		}
		h.GitHub.AddUser(oidctest.GitHubUser{ID: 78, Login: "dave", Emails: []oidctest.GitHubEmail{{Email: "dave@x.test", Verified: true}}})
		b2 := h.NewBrowser()
		b2.Login("gh", "dave")
		if gu := ghUser(t, h, b2); gu.EmailVerified || gu.Email != "" {
			t.Fatalf("a non-primary address was taken: %+v", gu)
		}
	})
}

func TestGitHubIdentityAndToken(t *testing.T) {
	var logs bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(prev) })

	h := cptest.New(t)
	b := h.NewBrowser()
	b.Login("gh", cptest.AliceGH.Login)
	first := ghUser(t, h, b)

	renamed := cptest.AliceGH
	renamed.Login, renamed.Name = "alice-renamed", "Alice R."
	renamed.Emails = []oidctest.GitHubEmail{{Email: "alice@new.example.test", Primary: true, Verified: true}}
	h.GitHub.AddUser(renamed)
	b2 := h.NewBrowser()
	b2.Login("gh", "alice-renamed")
	second := ghUser(t, h, b2)
	if second.ID != first.ID || second.Email != "alice@new.example.test" || second.DisplayName != "Alice R." {
		t.Fatalf("a renamed GitHub account is another user: %+v then %+v", first, second)
	}

	issued := h.GitHub.Issued()
	if len(issued) != 2 {
		t.Fatalf("tokens issued: %d", len(issued))
	}
	for tok, live := range issued {
		if live {
			t.Fatal("a GitHub token is still live at GitHub after sign-in")
		}
		// The database's file and WAL, and the logs.
		for _, f := range []string{"cp.db", "cp.db-wal"} {
			raw, _ := os.ReadFile(filepath.Join(h.Dir, f))
			if bytes.Contains(raw, []byte(tok)) {
				t.Fatalf("the GitHub token is in %s", f)
			}
		}
		if strings.Contains(logs.String(), tok) {
			t.Fatal("the GitHub token is in the logs")
		}
	}
	h.GitHub.FailPath("/api/user/emails")
	b3 := h.NewBrowser()
	refused(t, b3, b3.Callback(b3.Authorize(b3.StartLogin("gh", ""), "alice-renamed")))
	if len(h.GitHub.Issued()) != 3 {
		t.Fatal("no third token was issued")
	}
	for _, live := range h.GitHub.Issued() {
		if live {
			t.Fatal("a failed sign-in left its GitHub token live")
		}
	}
}

func TestGitHubStepUp(t *testing.T) {
	h := cptest.New(t)
	b := h.NewBrowser()
	b.Login("gh", cptest.AliceGH.Login)
	h.Clock.Advance(auth.StepUpMaxAge + time.Second)
	if b.Principal().Session.LastAuthAt.Add(auth.StepUpMaxAge).After(h.Clock.Now()) {
		t.Fatal("still fresh")
	}
	before := b.Jar[auth.SessionCookie]
	if resp := b.Callback(b.Authorize(b.StartStepUp(), cptest.BobGH.Login)); resp.Status != http.StatusBadRequest {
		t.Fatalf("step-up as another GitHub account: %d %s", resp.Status, resp.Body)
	}
	if b.Jar[auth.SessionCookie] != before || h.Core.Auth.StepUpFresh(b.Principal().Session) {
		t.Fatal("a refused step-up refreshed the session or changed the cookie")
	}
	sid := b.Principal().Session.SID
	authURL := b.StartStepUp()
	if strings.Contains(authURL, "max_age") || strings.Contains(authURL, "nonce") {
		t.Fatalf("OIDC parameters sent to GitHub: %s", authURL)
	}
	if resp := b.Callback(b.Authorize(authURL, cptest.AliceGH.Login)); resp.Status != http.StatusFound {
		t.Fatalf("step-up: %d %s", resp.Status, resp.Body)
	}
	if b.Jar[auth.SessionCookie] == before {
		t.Fatal("the GitHub step-up did not rotate the cookie")
	}
	p := b.Principal()
	if p.Session.SID != sid || !h.Core.Auth.StepUpFresh(p.Session) {
		t.Fatalf("after the step-up: sid %q → %q, fresh %v", sid, p.Session.SID, h.Core.Auth.StepUpFresh(p.Session))
	}
	old := h.NewBrowser()
	old.Jar[auth.SessionCookie] = before
	if st, _, _ := old.Me(); st != http.StatusUnauthorized {
		t.Fatalf("the pre-step-up cookie still works: %d", st)
	}
	evs, _ := h.Core.DB.AuditEvents(t.Context(), audit.StepUpSucceeded)
	if len(evs) != 1 || evs[0].Reason != "auth_time.absent" {
		t.Fatalf("audit %+v", evs)
	}
}

// A regression guard with no control to remove: the same verified email at another provider
// is never attached to the account it matches (it is refused instead).
func TestNoLinkingByEmail(t *testing.T) {
	h := cptest.New(t)
	g := h.NewBrowser()
	g.Login("idp", cptest.Alice.Subject)
	gh := h.NewBrowser()
	if resp := gh.Callback(gh.Authorize(gh.StartLogin("gh", ""), cptest.AliceGH.Login)); resp.Status != http.StatusConflict ||
		gh.Jar[auth.SessionCookie] != "" {
		t.Fatalf("%d %s", resp.Status, resp.Body)
	}
	_, _, gUser := g.Me()
	if ids, _ := h.Core.DB.IdentitiesOfUser(t.Context(), gUser); len(ids) != 1 {
		t.Fatalf("the same email at two providers was linked: %+v", ids)
	}
}

func withIss(t *testing.T, cb string, set func(q url.Values)) string {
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

func failReason(t *testing.T, h *cptest.Harness, typ audit.Type) string {
	t.Helper()
	evs, _ := h.Core.DB.AuditEvents(t.Context(), typ)
	if len(evs) != 1 {
		t.Fatalf("%s audit %+v", typ, evs)
	}
	return evs[0].Reason
}

// GitHub sends iss as its OAuth server's issuer identifier (RFC 9207), not as the identity's
// issuer: the callback takes exactly that one value and nothing else, and requires it.
func TestGitHubIssParameter(t *testing.T) {
	t.Run("GitHub's own issuer identifier signs in", func(t *testing.T) {
		h := cptest.New(t)
		b := h.NewBrowser()
		cb := b.Authorize(b.StartLogin("gh", "/machines"), cptest.AliceGH.Login)
		u, _ := url.Parse(cb)
		if got := u.Query()["iss"]; len(got) != 1 || got[0] != h.GitHub.URL()+"/login/oauth" {
			t.Fatalf("the fake sent iss %q", got)
		}
		if resp := b.Callback(cb); resp.Status != http.StatusFound || resp.Location != "/machines" {
			t.Fatalf("callback: %d %s", resp.Status, resp.Body)
		}
		if gu := ghUser(t, h, b); gu.Issuer != h.GitHub.URL() {
			t.Fatalf("the identity's issuer is %q, want %q", gu.Issuer, h.GitHub.URL())
		}
	})
	for name, c := range map[string]struct {
		set    func(h *cptest.Harness, q url.Values)
		reason string
	}{
		"the identity issuer": {func(h *cptest.Harness, q url.Values) { q.Set("iss", h.GitHub.URL()) }, "issuer.param"},
		"another provider's issuer": {func(h *cptest.Harness, q url.Values) { q.Set("iss", h.IdP.Issuer()) },
			"issuer.param"},
		"github.com's identifier at another GitHub": {func(_ *cptest.Harness, q url.Values) {
			q.Set("iss", "https://github.com/login/oauth")
		}, "issuer.param"},
		"a trailing slash": {func(h *cptest.Harness, q url.Values) { q.Set("iss", h.GitHub.URL()+"/login/oauth/") },
			"issuer.param"},
		"two values": {func(h *cptest.Harness, q url.Values) { q.Add("iss", q.Get("iss")) }, "issuer.param"},
		"empty":      {func(_ *cptest.Harness, q url.Values) { q.Set("iss", "") }, "issuer.param"},
		"missing":    {func(_ *cptest.Harness, q url.Values) { q.Del("iss") }, "issuer.param_missing"},
	} {
		t.Run(name, func(t *testing.T) {
			h := cptest.New(t)
			b := h.NewBrowser()
			cb := b.Authorize(b.StartLogin("gh", ""), cptest.AliceGH.Login)
			refused(t, b, b.Callback(withIss(t, cb, func(q url.Values) { c.set(h, q) })))
			if got := failReason(t, h, audit.SignInFailed); got != c.reason {
				t.Fatalf("reason %q, want %q", got, c.reason)
			}
		})
	}
	t.Run("a step-up without iss", func(t *testing.T) {
		h := cptest.New(t)
		b := h.NewBrowser()
		b.Login("gh", cptest.AliceGH.Login)
		h.Clock.Advance(auth.StepUpMaxAge + time.Second)
		cb := b.Authorize(b.StartStepUp(), cptest.AliceGH.Login)
		if resp := b.Callback(withIss(t, cb, func(q url.Values) { q.Del("iss") })); resp.Status != http.StatusBadRequest {
			t.Fatalf("step-up without iss: %d %s", resp.Status, resp.Body)
		}
		if h.Core.Auth.StepUpFresh(b.Principal().Session) {
			t.Fatal("a step-up without iss refreshed the session")
		}
		if got := failReason(t, h, audit.StepUpFailed); got != "issuer.param_missing" {
			t.Fatalf("reason %q", got)
		}
	})
	t.Run("a link with the identity issuer as iss", func(t *testing.T) {
		h := cptest.New(t)
		b := h.NewBrowser()
		b.Login("idp", cptest.Alice.Subject)
		cb := b.Authorize(startLink(t, b, "gh"), cptest.AliceGH.Login)
		if resp := b.Callback(withIss(t, cb, func(q url.Values) { q.Set("iss", h.GitHub.URL()) })); resp.Status != http.StatusBadRequest {
			t.Fatalf("link with a wrong iss: %d %s", resp.Status, resp.Body)
		}
		if got := connected(t, b); len(got) != 1 {
			t.Fatalf("connected %v", got)
		}
		if got := failReason(t, h, audit.IdentityLinkFailed); got != "issuer.param" {
			t.Fatalf("reason %q", got)
		}
	})
}
