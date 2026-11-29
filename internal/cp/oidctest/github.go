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

package oidctest

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"html/template"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

// GitHub is a fake of GitHub's sign-in for a GitHub App, for tests only
// (ADR-0007 §3.1): the web flow's authorize page, which signs in a
// configured account without a password, and token endpoint (client
// secret, redirect URI, single-use codes, PKCE S256), and the three REST
// calls the control plane makes: GET /api/user, GET /api/user/emails and
// DELETE /api/applications/{client_id}/token. Its endpoints are
//
//	<base>/login/oauth/authorize, <base>/login/oauth/access_token, <base>/api
//
// so a control plane points a github issuer with issuer URL <base> at them.
// Like Provider it must never front real accounts.
type GitHub struct {
	clientID     string
	clientSecret string

	mu        sync.Mutex
	users     map[int64]GitHubUser
	order     []int64
	codes     map[string]ghGrant
	tokens    map[string]int64 // live access token → account id
	revoked   map[string]bool
	lastToken url.Values // the last token request's form
	failPath  string     // an API path that refuses every token
	stall     map[string]time.Duration
	now       func() time.Time
}

// GitHubUser is an account. Login may change; ID never does.
type GitHubUser struct {
	ID     int64         `json:"id"`
	Login  string        `json:"login"`
	Name   string        `json:"name"`
	Emails []GitHubEmail `json:"emails"`
}

// GitHubEmail is one of an account's addresses, as /user/emails lists it.
type GitHubEmail struct {
	Email    string `json:"email"`
	Primary  bool   `json:"primary"`
	Verified bool   `json:"verified"`
}

type ghGrant struct {
	id          int64
	redirectURI string
	challenge   string
	expires     time.Time
}

// NewGitHub returns the fake for one app.
func NewGitHub(clientID, clientSecret string, users ...GitHubUser) *GitHub {
	g := &GitHub{clientID: clientID, clientSecret: clientSecret, users: map[int64]GitHubUser{},
		codes: map[string]ghGrant{}, tokens: map[string]int64{}, revoked: map[string]bool{}, now: time.Now}
	for _, u := range users {
		g.AddUser(u)
	}
	return g
}

// AddUser adds an account or replaces the one with the same ID (a rename,
// a new primary address).
func (g *GitHub) AddUser(u GitHubUser) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if _, ok := g.users[u.ID]; !ok {
		g.order = append(g.order, u.ID)
	}
	g.users[u.ID] = u
}

// SetClock replaces the wall clock (code expiry).
func (g *GitHub) SetClock(now func() time.Time) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.now = now
}

// Issued returns every access token the fake ever issued, and whether
// each is still live (not revoked).
func (g *GitHub) Issued() map[string]bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	out := map[string]bool{}
	for t := range g.tokens {
		out[t] = true
	}
	for t := range g.revoked {
		out[t] = false
	}
	return out
}

// Stall delays every answer on path by d (a stalled GitHub).
func (g *GitHub) Stall(path string, d time.Duration) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.stall == nil {
		g.stall = map[string]time.Duration{}
	}
	g.stall[path] = d
}

// FailPath makes one API path refuse every token (401).
func (g *GitHub) FailPath(path string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.failPath = path
}

// LastTokenRequest is the form of the last token request.
func (g *GitHub) LastTokenRequest() url.Values {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.lastToken
}

// Handler serves the fake's endpoints.
func (g *GitHub) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /login/oauth/authorize", g.authorize)
	mux.HandleFunc("POST /login/oauth/authorize", g.authorize)
	mux.HandleFunc("POST /login/oauth/access_token", g.token)
	mux.HandleFunc("GET /api/user", g.user)
	mux.HandleFunc("GET /api/user/emails", g.emails)
	mux.HandleFunc("DELETE /api/applications/{client_id}/token", g.revoke)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		g.mu.Lock()
		d := g.stall[r.URL.Path]
		g.mu.Unlock()
		if d > 0 {
			select {
			case <-time.After(d):
			case <-r.Context().Done():
				return
			}
		}
		mux.ServeHTTP(w, r)
	})
}

var ghChooser = template.Must(template.New("c").Parse(`<!doctype html>
<meta charset="utf-8"><title>Fake GitHub sign-in</title>
<h1>Fake GitHub (tests only)</h1>
<form method="post" action="/login/oauth/authorize">
{{range $k, $v := .Params}}<input type="hidden" name="{{$k}}" value="{{$v}}">
{{end}}{{range .Users}}<button name="login" value="{{.Login}}" data-sub="{{.Login}}">{{.Name}} ({{.Login}})</button>
{{end}}</form>`))

// authorize signs in the account named by login (GitHub's parameter;
// login_hint is accepted too, for the tests' shared helper), the only one
// if there is one, or shows a chooser.
func (g *GitHub) authorize(w http.ResponseWriter, r *http.Request) {
	if err := r.ParseForm(); err != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	f := r.Form
	redirect := f.Get("redirect_uri")
	ru, err := url.Parse(redirect)
	if err != nil || redirect == "" || ru.Scheme != "https" {
		http.Error(w, "bad redirect_uri", http.StatusBadRequest)
		return
	}
	// GitHub: the plain method is not supported; the challenge is 43 characters.
	if f.Get("client_id") != g.clientID || f.Get("state") == "" ||
		f.Get("code_challenge_method") != "S256" || len(f.Get("code_challenge")) != 43 {
		http.Error(w, "bad authorization request", http.StatusBadRequest)
		return
	}
	login := f.Get("login")
	if login == "" {
		login = f.Get("login_hint")
	}
	g.mu.Lock()
	var found *GitHubUser
	users := make([]GitHubUser, 0, len(g.order))
	for _, id := range g.order {
		u := g.users[id]
		users = append(users, u)
		if u.Login == login || (login == "" && len(g.order) == 1) {
			found = &u
		}
	}
	g.mu.Unlock()
	if found == nil {
		params := map[string]string{}
		for k := range f {
			if k != "login" && k != "login_hint" {
				params[k] = f.Get(k)
			}
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_ = ghChooser.Execute(w, struct {
			Params map[string]string
			Users  []GitHubUser
		}{params, users})
		return
	}
	code := b64(random(20))
	g.mu.Lock()
	g.codes[code] = ghGrant{id: found.ID, redirectURI: redirect, challenge: f.Get("code_challenge"),
		expires: g.now().Add(10 * time.Minute)}
	g.mu.Unlock()
	q := ru.Query()
	q.Set("code", code)
	q.Set("state", f.Get("state"))
	ru.RawQuery = q.Encode()
	http.Redirect(w, r, ru.String(), http.StatusFound)
}

// token answers as GitHub does: HTTP 200 whatever happened, an error member
// on failure, JSON when asked for it and a form otherwise.
func (g *GitHub) token(w http.ResponseWriter, r *http.Request) {
	reply := func(v map[string]any) {
		if strings.Contains(r.Header.Get("Accept"), "application/json") {
			writeJSON(w, http.StatusOK, v)
			return
		}
		form := url.Values{}
		for k, x := range v {
			form.Set(k, fmt.Sprint(x))
		}
		w.Header().Set("Content-Type", "application/x-www-form-urlencoded; charset=utf-8")
		_, _ = w.Write([]byte(form.Encode()))
	}
	if err := r.ParseForm(); err != nil {
		reply(map[string]any{"error": "bad_request"})
		return
	}
	f := r.PostForm
	code := f.Get("code")
	g.mu.Lock()
	g.lastToken = f
	gr, ok := g.codes[code]
	delete(g.codes, code) // single use
	now := g.now()
	g.mu.Unlock()
	if f.Get("client_id") != g.clientID || subtle.ConstantTimeCompare([]byte(f.Get("client_secret")), []byte(g.clientSecret)) != 1 {
		reply(map[string]any{"error": "incorrect_client_credentials"})
		return
	}
	sum := sha256.Sum256([]byte(f.Get("code_verifier")))
	if !ok || now.After(gr.expires) || (f.Has("redirect_uri") && f.Get("redirect_uri") != gr.redirectURI) ||
		subtle.ConstantTimeCompare([]byte(b64(sum[:])), []byte(gr.challenge)) != 1 {
		reply(map[string]any{"error": "bad_verification_code"})
		return
	}
	tok := "ghu_" + b64(random(27))
	g.mu.Lock()
	g.tokens[tok] = gr.id
	g.mu.Unlock()
	reply(map[string]any{"access_token": tok, "token_type": "bearer", "scope": "", "expires_in": 28800,
		"refresh_token": "ghr_" + b64(random(27)), "refresh_token_expires_in": 15897600})
}

func (g *GitHub) account(r *http.Request) (GitHubUser, bool) {
	g.mu.Lock()
	fail := g.failPath == r.URL.Path
	g.mu.Unlock()
	if fail {
		return GitHubUser{}, false
	}
	tok, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok {
		return GitHubUser{}, false
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	id, live := g.tokens[tok]
	if !live {
		return GitHubUser{}, false
	}
	u, ok := g.users[id]
	return u, ok
}

func (g *GitHub) user(w http.ResponseWriter, r *http.Request) {
	u, ok := g.account(r)
	if !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"message": "Bad credentials"})
		return
	}
	var name any = u.Name
	if u.Name == "" {
		name = nil
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"id": u.ID, "login": u.Login, "name": name,
		"node_id": "U_" + strconv.FormatInt(u.ID, 10), "type": "User"})
}

func (g *GitHub) emails(w http.ResponseWriter, r *http.Request) {
	u, ok := g.account(r)
	if !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"message": "Bad credentials"})
		return
	}
	out := make([]map[string]any, 0, len(u.Emails))
	for _, e := range u.Emails {
		out = append(out, map[string]any{"email": e.Email, "primary": e.Primary, "verified": e.Verified, "visibility": nil})
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(out)
}

// revoke is DELETE /applications/{client_id}/token: basic auth as the app,
// {"access_token": ...} in the body, 204.
func (g *GitHub) revoke(w http.ResponseWriter, r *http.Request) {
	id, secret, ok := r.BasicAuth()
	if !ok || id != g.clientID || r.PathValue("client_id") != g.clientID ||
		subtle.ConstantTimeCompare([]byte(secret), []byte(g.clientSecret)) != 1 {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"message": "Bad credentials"})
		return
	}
	var body struct {
		AccessToken string `json:"access_token"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&body); err != nil || body.AccessToken == "" {
		writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"message": "Validation Failed"})
		return
	}
	g.mu.Lock()
	_, live := g.tokens[body.AccessToken]
	if live {
		delete(g.tokens, body.AccessToken)
		g.revoked[body.AccessToken] = true
	}
	g.mu.Unlock()
	if !live {
		writeJSON(w, http.StatusNotFound, map[string]string{"message": "Not Found"})
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// GitHubServer is the fake on an httptest TLS server.
type GitHubServer struct {
	*GitHub
	TLS *httptest.Server
}

// NewGitHubServer starts the fake on https://127.0.0.1:<port>.
func NewGitHubServer(clientID, clientSecret string, users ...GitHubUser) *GitHubServer {
	g := NewGitHub(clientID, clientSecret, users...)
	ts := httptest.NewTLSServer(g.Handler())
	return &GitHubServer{GitHub: g, TLS: ts}
}

// URL is the fake's base: the issuer URL a control plane configures.
func (s *GitHubServer) URL() string { return s.TLS.URL }

// Close stops the server.
func (s *GitHubServer) Close() { s.TLS.Close() }
