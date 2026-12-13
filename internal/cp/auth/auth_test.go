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
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/oidctest"
)

func refused(t *testing.T, b *cptest.Browser, resp *cptest.Response) {
	t.Helper()
	if resp.Status != http.StatusBadRequest || resp.Error() != "bad_request" {
		t.Fatalf("sign-in not refused: %d %s", resp.Status, resp.Body)
	}
	if b.Jar[auth.SessionCookie] != "" {
		t.Fatal("a session cookie was set")
	}
	if st, _, _ := b.Me(); st != http.StatusUnauthorized {
		t.Fatalf("GET /v1/me = %d, want 401", st)
	}
}

func TestLoginCreatesSessionAndPersonalTenant(t *testing.T) {
	h := cptest.New(t)
	b := h.NewBrowser()
	resp := b.Callback(b.Authorize(b.StartLogin("idp", "/machines"), cptest.Alice.Subject))
	if resp.Status != http.StatusFound || resp.Location != "/machines" {
		t.Fatalf("callback: %d %q", resp.Status, resp.Location)
	}
	st, tenant, user := b.Me()
	if st != http.StatusOK || !strings.HasPrefix(tenant, "t_") || !strings.HasPrefix(user, "u_") {
		t.Fatalf("me: %d %q %q", st, tenant, user)
	}
	// The same (iss, sub) is the same user and tenant next time.
	b2 := h.NewBrowser()
	b2.Login("idp", cptest.Alice.Subject)
	if _, t2, u2 := b2.Me(); t2 != tenant || u2 != user {
		t.Fatalf("second login: tenant %q user %q", t2, u2)
	}
	// The same subject at another issuer is another user (identity is iss+sub,
	// email never links accounts).
	b3 := h.NewBrowser()
	b3.Login("other", cptest.Alice.Subject)
	if _, t3, u3 := b3.Me(); t3 == tenant || u3 == user {
		t.Fatal("a different issuer's subject became the same user")
	}
}

func TestSessionCookieAttributes(t *testing.T) {
	h := cptest.New(t)
	b := h.NewBrowser()
	authURL := b.StartLogin("idp", "")
	pre := h.Do(cptest.Request{Method: http.MethodGet, Path: "/auth/login?issuer=idp", Header: http.Header{"Sec-Fetch-Site": {"none"}}}).Header.Get("Set-Cookie")
	for _, want := range []string{"__Host-lem_preauth=", "Path=/", "HttpOnly", "Secure", "SameSite=Lax"} {
		if !strings.Contains(pre, want) {
			t.Errorf("preauth cookie %q lacks %q", pre, want)
		}
	}
	resp := b.Callback(b.Authorize(authURL, cptest.Alice.Subject))
	var session string
	for _, c := range resp.Header.Values("Set-Cookie") {
		if strings.HasPrefix(c, auth.SessionCookie+"=") {
			session = c
		}
	}
	for _, want := range []string{"Path=/", "HttpOnly", "Secure", "SameSite=Lax"} {
		if !strings.Contains(session, want) {
			t.Errorf("session cookie %q lacks %q", session, want)
		}
	}
	if strings.Contains(strings.ToLower(session), "domain=") {
		t.Errorf("session cookie %q has a Domain", session)
	}
	// The authorization request carries PKCE S256, state and nonce, and no
	// max_age on a plain login.
	u, _ := url.Parse(authURL)
	q := u.Query()
	if q.Get("code_challenge_method") != "S256" || q.Get("code_challenge") == "" ||
		q.Get("state") == "" || q.Get("nonce") == "" || q.Has("max_age") {
		t.Errorf("authorization request %v", q)
	}
	if q.Get("redirect_uri") != cptest.Origin+"/auth/callback/idp" {
		t.Errorf("redirect_uri %q", q.Get("redirect_uri"))
	}
}

// With the OIDC library replaced by a stub that accepts any token,
// Lem's own claim checks refuse each defect on their own.
func TestLemClaimChecksWithPermissiveVerifier(t *testing.T) {
	cases := map[string]func(h, c map[string]any){
		"no exp":                func(_, c map[string]any) { delete(c, "exp") },
		"exp as string":         func(_, c map[string]any) { c["exp"] = "1900000000" },
		"expired":               func(_, c map[string]any) { c["exp"] = int64(1_700_000_000) },
		"no iat":                func(_, c map[string]any) { delete(c, "iat") },
		"no sub":                func(_, c map[string]any) { delete(c, "sub") },
		"wrong aud":             func(_, c map[string]any) { c["aud"] = "someone-else" },
		"no aud":                func(_, c map[string]any) { delete(c, "aud") },
		"multi aud without azp": func(_, c map[string]any) { c["aud"] = []string{cptest.ClientID, "other"} },
		"multi aud wrong azp": func(_, c map[string]any) {
			c["aud"] = []string{cptest.ClientID, "other"}
			c["azp"] = "other"
		},
		"single aud, wrong azp": func(_, c map[string]any) { c["azp"] = "other" },
		"azp not a string":      func(_, c map[string]any) { c["azp"] = 7 },
		"iat in the future":     func(_, c map[string]any) { c["iat"] = int64(1_800_000_000 + 300) },
		"wrong nonce":           func(_, c map[string]any) { c["nonce"] = "not-the-nonce" },
		"no nonce":              func(_, c map[string]any) { delete(c, "nonce") },
		"wrong iss":             func(_, c map[string]any) { c["iss"] = "https://evil.test" },
		"alg HS256":             func(h, _ map[string]any) { h["alg"] = "HS256" },
		"alg none":              func(h, _ map[string]any) { h["alg"] = "none" },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			h := cptest.New(t)
			auth.PermitAnyIDToken(h.Core.Auth)
			h.IdP.Set(func(s *oidctest.Settings) { s.Mutate = mutate })
			b := h.NewBrowser()
			refused(t, b, b.Callback(b.Authorize(b.StartLogin("idp", ""), cptest.Alice.Subject)))
		})
	}
	t.Run("control: an untouched token passes the stub and Lem's checks", func(t *testing.T) {
		h := cptest.New(t)
		auth.PermitAnyIDToken(h.Core.Auth)
		h.NewBrowser().Login("idp", cptest.Alice.Subject)
	})
	t.Run("control: multi aud with azp is accepted", func(t *testing.T) {
		h := cptest.New(t)
		auth.PermitAnyIDToken(h.Core.Auth)
		h.IdP.Set(func(s *oidctest.Settings) {
			s.Mutate = func(_, c map[string]any) {
				c["aud"] = []string{cptest.ClientID, "other"}
				c["azp"] = cptest.ClientID
			}
		})
		h.NewBrowser().Login("idp", cptest.Alice.Subject)
	})
}

// The real library (go-oidc) also refuses a token whose signature does not
// verify: Lem's checks do not replace it.
func TestLibraryRefusesBadSignature(t *testing.T) {
	h := cptest.New(t)
	h.IdP.Set(func(s *oidctest.Settings) { s.Mutate = func(hd, _ map[string]any) { hd["kid"] = "unknown" } })
	b := h.NewBrowser()
	refused(t, b, b.Callback(b.Authorize(b.StartLogin("idp", ""), cptest.Alice.Subject)))
	evs, err := h.Core.DB.AuditEvents(t.Context(), audit.SignInFailed)
	if err != nil || len(evs) != 1 || evs[0].Reason != "id_token.library" {
		t.Fatalf("audit: %v %+v", err, evs)
	}
}

// State is bound to the preauth cookie and single use; the RFC 9207
// iss parameter must match, and is required when advertised.
func TestStateBindingAndIssParameter(t *testing.T) {
	t.Run("reused state", func(t *testing.T) {
		h := cptest.New(t)
		b := h.NewBrowser()
		cb := b.Authorize(b.StartLogin("idp", ""), cptest.Alice.Subject)
		pre := b.Jar[auth.PreauthCookie]
		if resp := b.Callback(cb); resp.Status != http.StatusFound {
			t.Fatalf("first callback: %d %s", resp.Status, resp.Body)
		}
		replay := h.NewBrowser()
		replay.Jar[auth.PreauthCookie] = pre
		refused(t, replay, replay.Callback(cb))
	})
	t.Run("state of another preauth cookie", func(t *testing.T) {
		h := cptest.New(t)
		victim, attacker := h.NewBrowser(), h.NewBrowser()
		victimCB := victim.Authorize(victim.StartLogin("idp", ""), cptest.Alice.Subject)
		attacker.StartLogin("idp", "") // a live preauth row of its own
		refused(t, attacker, attacker.Callback(victimCB))
	})
	t.Run("state altered", func(t *testing.T) {
		h := cptest.New(t)
		b := h.NewBrowser()
		cb := b.Authorize(b.StartLogin("idp", ""), cptest.Alice.Subject)
		u, _ := url.Parse(cb)
		q := u.Query()
		q.Set("state", "forged")
		u.RawQuery = q.Encode()
		refused(t, b, b.Callback(u.RequestURI()))
	})
	t.Run("no preauth cookie", func(t *testing.T) {
		h := cptest.New(t)
		b := h.NewBrowser()
		cb := b.Authorize(b.StartLogin("idp", ""), cptest.Alice.Subject)
		delete(b.Jar, auth.PreauthCookie)
		refused(t, b, b.Callback(cb))
	})
	t.Run("expired attempt", func(t *testing.T) {
		h := cptest.New(t)
		b := h.NewBrowser()
		authURL := b.StartLogin("idp", "")
		h.Clock.Advance(auth.LoginAttemptLifetime + time.Second)
		refused(t, b, b.Callback(b.Authorize(authURL, cptest.Alice.Subject)))
	})
	t.Run("iss parameter mismatch", func(t *testing.T) {
		h := cptest.New(t)
		h.IdP.Set(func(s *oidctest.Settings) { s.IssParam = "https://evil.test" })
		b := h.NewBrowser()
		refused(t, b, b.Callback(b.Authorize(b.StartLogin("idp", ""), cptest.Alice.Subject)))
	})
	t.Run("iss parameter missing although advertised", func(t *testing.T) {
		h := cptest.New(t)
		h.IdP.Set(func(s *oidctest.Settings) { s.IssParam = "-" })
		b := h.NewBrowser()
		refused(t, b, b.Callback(b.Authorize(b.StartLogin("idp", ""), cptest.Alice.Subject)))
	})
	t.Run("control: iss parameter absent and not advertised", func(t *testing.T) {
		h := cptest.New(t)
		h.IdP.Set(func(s *oidctest.Settings) { s.IssParam, s.AdvertiseIssParam = "-", false })
		h.NewBrowser().Login("idp", cptest.Alice.Subject)
	})
	t.Run("callback on another issuer's path (mix-up)", func(t *testing.T) {
		h := cptest.New(t)
		b := h.NewBrowser()
		cb := b.Authorize(b.StartLogin("idp", ""), cptest.Alice.Subject)
		refused(t, b, b.Callback(strings.Replace(cb, "/auth/callback/idp", "/auth/callback/other", 1)))
		// Refused by the path check itself, before any exchange at the
		// other issuer could fail for its own reasons.
		evs, _ := h.Core.DB.AuditEvents(t.Context(), audit.SignInFailed)
		if len(evs) != 1 || evs[0].Reason != "issuer.path" {
			t.Fatalf("audit %+v", evs)
		}
	})
}

// A sign-in always issues a new session cookie, and the session it
// replaces stops working.
func TestFreshSessionOnLogin(t *testing.T) {
	h := cptest.New(t)
	b := h.NewBrowser()
	planted := "attacker-chosen-value"
	b.Jar[auth.SessionCookie] = planted
	b.Login("idp", cptest.Alice.Subject)
	first := b.Jar[auth.SessionCookie]
	if first == planted || first == "" {
		t.Fatalf("session cookie after login = %q", first)
	}
	b.Login("idp", cptest.Alice.Subject)
	second := b.Jar[auth.SessionCookie]
	if second == first {
		t.Fatal("session cookie after the second login equals the one before")
	}
	// The same user's earlier session is not revoked (a sign-in any
	// site can trigger must not end the user's connections)...
	old := h.NewBrowser()
	old.Jar[auth.SessionCookie] = first
	if st, _, _ := old.Me(); st != http.StatusOK {
		t.Fatalf("same user's earlier session revoked: %d", st)
	}
	// ...but another user's sign-in on this browser revokes the session
	// it replaces.
	b.Login("idp", cptest.Bob.Subject)
	if b.Jar[auth.SessionCookie] == second {
		t.Fatal("cookie not replaced")
	}
	alice := h.NewBrowser()
	alice.Jar[auth.SessionCookie] = second
	if st, _, _ := alice.Me(); st != http.StatusUnauthorized {
		t.Fatalf("another user's replaced session still works: %d", st)
	}
}

// A sign-in or step-up starts only from this origin's own navigation.
func TestSignInStartsOnlyFromThisOrigin(t *testing.T) {
	h := cptest.New(t)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	session := b.Jar[auth.SessionCookie]
	for name, hdr := range map[string]http.Header{
		"cross-site":            {"Sec-Fetch-Site": {"cross-site"}},
		"same-site":             {"Sec-Fetch-Site": {"same-site"}},
		"no metadata, no ref":   {},
		"no metadata, foreign":  {"Referer": {"https://evil.test/page"}},
		"no metadata, app ref":  {"Referer": {cptest.AppOrigin + "/x"}},
		"no metadata, bad orig": {"Origin": {"https://evil.test"}},
		// Fail closed without Fetch Metadata, even from this origin.
		"no metadata, own ref":  {"Referer": {cptest.Origin + "/machines"}},
		"no metadata, own orig": {"Origin": {cptest.Origin}},
	} {
		for _, path := range []string{"/auth/login?issuer=idp", "/auth/step-up"} {
			resp := b.DoHeader(http.MethodGet, path, nil, hdr)
			if resp.Status != http.StatusForbidden || resp.Location != "" || resp.Header.Get("Set-Cookie") != "" {
				t.Errorf("%s %s: %d %q", name, path, resp.Status, resp.Location)
			}
			if !strings.Contains(string(resp.Body), `href="`+strings.SplitN(path, "?", 2)[0]) {
				t.Errorf("%s %s: no same-origin link in %s", name, path, resp.Body)
			}
		}
	}
	// Same-origin navigation or a typed URL starts it.
	for name, hdr := range map[string]http.Header{
		"same-origin": {"Sec-Fetch-Site": {"same-origin"}},
		"none":        {"Sec-Fetch-Site": {"none"}},
	} {
		if resp := b.DoHeader(http.MethodGet, "/auth/login?issuer=idp", nil, hdr); resp.Status != http.StatusFound {
			t.Errorf("%s: %d", name, resp.Status)
		}
	}
	// None of it touched the live session.
	if b.Jar[auth.SessionCookie] != session {
		t.Fatal("session cookie changed")
	}
	if st, _, _ := b.Me(); st != http.StatusOK {
		t.Fatalf("session after refused starts: %d", st)
	}
}

// return_to accepts only a local path.
func TestReturnToIsLocalOnly(t *testing.T) {
	for _, v := range []string{
		"//evil", "/\\evil", "https://evil", "%2F%2Fevil", "/%2F/evil", "/%5Cevil",
		"%2f%2fevil", "https:%2F%2Fevil", "/\t/evil", "evil", "", "/ /evil", "///evil",
	} {
		if got := auth.SafeReturnTo(v); got != "/" {
			t.Errorf("SafeReturnTo(%q) = %q", v, got)
		}
	}
	for _, v := range []string{"/", "/machines", "/enroll?x=1", "/a/b"} {
		if got := auth.SafeReturnTo(v); got != v {
			t.Errorf("SafeReturnTo(%q) = %q", v, got)
		}
	}
	// Through the real handlers, with the query decoded once by the server.
	h := cptest.New(t)
	for _, v := range []string{"//evil", "/\\evil", "https://evil", "%2F%2Fevil"} {
		b := h.NewBrowser()
		resp := b.Callback(b.Authorize(b.StartLogin("idp", v), cptest.Alice.Subject))
		if resp.Status != http.StatusFound || resp.Location != "/" {
			t.Errorf("return_to %q: redirect to %q", v, resp.Location)
		}
	}
}

// By default a session ends 7 days after its last use, and 30 days after
// its sign-in however often it is used.
func TestSessionEndsAfterSevenDaysIdleOrThirtyDays(t *testing.T) {
	const day = 24 * time.Hour
	t.Run("seven days idle", func(t *testing.T) {
		h := cptest.New(t)
		b := h.NewBrowser()
		b.Login("idp", cptest.Alice.Subject)
		h.Clock.Advance(7*day - time.Second)
		if st, _, _ := b.Me(); st != http.StatusOK {
			t.Fatalf("a second short of 7 idle days: %d, want %d", st, http.StatusOK)
		}
		h.Clock.Advance(7*day + time.Second)
		if st, _, _ := b.Me(); st != http.StatusUnauthorized {
			t.Fatalf("7 days after its last use: %d, want %d", st, http.StatusUnauthorized)
		}
	})
	t.Run("thirty days", func(t *testing.T) {
		h := cptest.New(t)
		b := h.NewBrowser()
		b.Login("idp", cptest.Alice.Subject)
		for i := 1; i < 30; i++ {
			h.Clock.Advance(day)
			if st, _, _ := b.Me(); st != http.StatusOK {
				t.Fatalf("day %d of daily use: %d, want %d", i, st, http.StatusOK)
			}
		}
		h.Clock.Advance(day - time.Second)
		if st, _, _ := b.Me(); st != http.StatusOK {
			t.Fatalf("a second short of 30 days: %d, want %d", st, http.StatusOK)
		}
		h.Clock.Advance(2 * time.Second)
		if st, _, _ := b.Me(); st != http.StatusUnauthorized {
			t.Fatalf("30 days after the sign-in, used daily: %d, want %d", st, http.StatusUnauthorized)
		}
	})
}

func TestSessionLifetimes(t *testing.T) {
	t.Run("idle", func(t *testing.T) {
		h := cptest.New(t)
		b := h.NewBrowser()
		b.Login("idp", cptest.Alice.Subject)
		h.Clock.Advance(h.Core.Config.SessionIdle - time.Hour)
		if st, _, _ := b.Me(); st != http.StatusOK {
			t.Fatalf("active session refused: %d", st)
		}
		// Activity moved the idle expiry; a full idle period later it ends.
		h.Clock.Advance(h.Core.Config.SessionIdle - time.Minute)
		if st, _, _ := b.Me(); st != http.StatusOK {
			t.Fatalf("session refused within idle period of last use: %d", st)
		}
		h.Clock.Advance(h.Core.Config.SessionIdle + time.Second)
		if st, _, _ := b.Me(); st != http.StatusUnauthorized {
			t.Fatalf("idle session accepted: %d", st)
		}
	})
	t.Run("absolute", func(t *testing.T) {
		h := cptest.New(t)
		b := h.NewBrowser()
		b.Login("idp", cptest.Alice.Subject)
		for elapsed := time.Duration(0); elapsed < h.Core.Config.SessionAbsolute-24*time.Hour; elapsed += 24 * time.Hour {
			h.Clock.Advance(24 * time.Hour)
			if st, _, _ := b.Me(); st != http.StatusOK {
				t.Fatalf("session refused after %s of daily use: %d", elapsed, st)
			}
		}
		h.Clock.Advance(25 * time.Hour)
		if st, _, _ := b.Me(); st != http.StatusUnauthorized {
			t.Fatalf("session accepted past its absolute lifetime: %d", st)
		}
	})
}
