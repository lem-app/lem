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

// Sign-in with GitHub (ADR-0007 §3.1, §4), against the fake GitHub behind
// the harness's github-kind issuer "gh".

func ghUser(t *testing.T, h *cptest.Harness, b *cptest.Browser) store.User {
	t.Helper()
	_, _, id := b.Me()
	u, err := h.Core.DB.UserByID(t.Context(), id)
	if err != nil {
		t.Fatal(err)
	}
	return u
}

// G-01: the flow is bound (state to the preauth cookie, single use; the
// callback path to the issuer the attempt was for), PKCE S256 is sent on
// the authorization request and its verifier in the code exchange, and an
// account without a primary verified email is not email-verified.
func TestG01GitHubFlowBinding(t *testing.T) {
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
			t.Fatalf("SECURE: authorization request %v", q)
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
			t.Fatalf("SECURE: the code exchange did not send the PKCE verifier: %v", tr)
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
		// And the other way round: an OIDC attempt answered on GitHub's path.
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
			t.Fatalf("SECURE: an unverified primary address counts as verified: %+v", gu)
		}
		// No primary address at all: no email.
		h.GitHub.AddUser(oidctest.GitHubUser{ID: 78, Login: "dave", Emails: []oidctest.GitHubEmail{{Email: "dave@x.test", Verified: true}}})
		b2 := h.NewBrowser()
		b2.Login("gh", "dave")
		if gu := ghUser(t, h, b2); gu.EmailVerified || gu.Email != "" {
			t.Fatalf("SECURE: a non-primary address was taken: %+v", gu)
		}
	})
}

// G-02: the subject is GitHub's numeric id, so a new login and a new
// primary email are the same user; the token is revoked at GitHub and is
// in neither the database nor the logs. (A github issuer at
// https://github.com with endpoint overrides refuses startup:
// config.TestGitHubEndpointOverrides.)
func TestG02GitHubIdentityAndToken(t *testing.T) {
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
		t.Fatalf("SECURE: a renamed GitHub account is another user: %+v then %+v", first, second)
	}

	issued := h.GitHub.Issued()
	if len(issued) != 2 {
		t.Fatalf("tokens issued: %d", len(issued))
	}
	for tok, live := range issued {
		if live {
			t.Fatal("SECURE: a GitHub token is still live at GitHub after sign-in")
		}
		// Nothing of it in the database (its file and WAL) or the logs.
		for _, f := range []string{"cp.db", "cp.db-wal"} {
			raw, _ := os.ReadFile(filepath.Join(h.Dir, f))
			if bytes.Contains(raw, []byte(tok)) {
				t.Fatalf("SECURE: the GitHub token is in %s", f)
			}
		}
		if strings.Contains(logs.String(), tok) {
			t.Fatal("SECURE: the GitHub token is in the logs")
		}
	}
	// A sign-in that fails after the exchange still revokes the token.
	h.GitHub.FailPath("/api/user/emails")
	b3 := h.NewBrowser()
	refused(t, b3, b3.Callback(b3.Authorize(b3.StartLogin("gh", ""), "alice-renamed")))
	if len(h.GitHub.Issued()) != 3 {
		t.Fatal("no third token was issued")
	}
	for _, live := range h.GitHub.Issued() {
		if live {
			t.Fatal("SECURE: a failed sign-in left its GitHub token live")
		}
	}
}

// R-02 and R-03 for the GitHub kind: a step-up must return the same
// account to the same session; it refreshes the session whatever GitHub
// says about authentication (it says nothing), and rotates the cookie.
func TestGitHubStepUp(t *testing.T) {
	h := cptest.New(t)
	b := h.NewBrowser()
	b.Login("gh", cptest.AliceGH.Login)
	h.Clock.Advance(auth.StepUpMaxAge + time.Second)
	if b.Principal().Session.LastAuthAt.Add(auth.StepUpMaxAge).After(h.Clock.Now()) {
		t.Fatal("still fresh")
	}
	// Another GitHub account: refused, nothing refreshed.
	before := b.Jar[auth.SessionCookie]
	if resp := b.Callback(b.Authorize(b.StartStepUp(), cptest.BobGH.Login)); resp.Status != http.StatusBadRequest {
		t.Fatalf("SECURE: step-up as another GitHub account: %d %s", resp.Status, resp.Body)
	}
	if b.Jar[auth.SessionCookie] != before || h.Core.Auth.StepUpFresh(b.Principal().Session) {
		t.Fatal("SECURE: a refused step-up refreshed the session or changed the cookie")
	}
	// The same account: fresh, a new cookie, the old one dead, the sid kept.
	sid := b.Principal().Session.SID
	authURL := b.StartStepUp()
	if strings.Contains(authURL, "max_age") || strings.Contains(authURL, "nonce") {
		t.Fatalf("OIDC parameters sent to GitHub: %s", authURL)
	}
	if resp := b.Callback(b.Authorize(authURL, cptest.AliceGH.Login)); resp.Status != http.StatusFound {
		t.Fatalf("step-up: %d %s", resp.Status, resp.Body)
	}
	if b.Jar[auth.SessionCookie] == before {
		t.Fatal("SECURE: the GitHub step-up did not rotate the cookie")
	}
	p := b.Principal()
	if p.Session.SID != sid || !h.Core.Auth.StepUpFresh(p.Session) {
		t.Fatalf("after the step-up: sid %q → %q, fresh %v", sid, p.Session.SID, h.Core.Auth.StepUpFresh(p.Session))
	}
	old := h.NewBrowser()
	old.Jar[auth.SessionCookie] = before
	if st, _, _ := old.Me(); st != http.StatusUnauthorized {
		t.Fatalf("SECURE: the pre-step-up cookie still works: %d", st)
	}
	evs, _ := h.Core.DB.AuditEvents(t.Context(), audit.StepUpSucceeded)
	if len(evs) != 1 || evs[0].Reason != "auth_time.absent" {
		t.Fatalf("audit %+v", evs)
	}
}

// A-02 (a regression guard; no control to remove): Google and GitHub
// sign-ins with the same verified email are two users and two tenants.
func TestA02NoLinkingByEmail(t *testing.T) {
	h := cptest.New(t)
	g := h.NewBrowser()
	g.Login("idp", cptest.Alice.Subject)
	gh := h.NewBrowser()
	gh.Login("gh", cptest.AliceGH.Login)
	_, gTenant, gUser := g.Me()
	_, ghTenant, ghUser := gh.Me()
	if gUser == ghUser || gTenant == ghTenant {
		t.Fatalf("SECURE: the same email at two providers is one account: %s/%s", gUser, gTenant)
	}
}
