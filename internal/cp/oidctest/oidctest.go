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

// Package oidctest is a minimal OpenID Provider for tests: discovery,
// JWKS, an authorization endpoint that signs in a configured user without
// a password, and a token endpoint that checks the client secret, the
// redirect URI, single-use codes and PKCE (S256). id_tokens are ES256.
//
// It is for automated tests only and must never front real accounts: any
// caller can sign in as any configured user. Go tests run it in process
// (NewTLSServer); the end-to-end harness runs ./fakeoidc in a container
// (e2e/fakeoidc).
//
// Tests can make it misbehave (Settings): drop auth_time, age it, omit or
// change the RFC 9207 iss parameter, or rewrite the id_token's header and
// claims before signing.
package oidctest

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"html/template"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"time"
)

// User is a person the provider can sign in.
type User struct {
	Subject       string `json:"sub"`
	Email         string `json:"email"`
	EmailVerified bool   `json:"email_verified"`
	Name          string `json:"name"`
}

// Settings are the provider's behaviour, changeable while it runs.
type Settings struct {
	// AdvertiseIssParam sets authorization_response_iss_parameter_supported.
	AdvertiseIssParam bool
	// IssParam overrides the iss parameter on the redirect: "" sends the
	// real issuer, "-" sends none.
	IssParam string
	// OmitAuthTime leaves auth_time out of the id_token.
	OmitAuthTime bool
	// AuthTimeAge makes auth_time this much older than now.
	AuthTimeAge time.Duration
	// Mutate, if set, edits the id_token's header and claims before signing.
	Mutate func(header, claims map[string]any)
	// Stall delays the token endpoint's answer this long (a stalled IdP).
	Stall time.Duration
	// DiscoveryPad adds this many bytes to the discovery document.
	DiscoveryPad int
	// Now, if set, replaces the wall clock (for iat, exp, auth_time and code
	// expiry), so tests can move the provider and the CP together.
	Now func() time.Time
}

// Provider is the fake OpenID Provider.
type Provider struct {
	issuer       string
	clientID     string
	clientSecret string
	key          *ecdsa.PrivateKey
	kid          string

	mu       sync.Mutex
	users    map[string]User
	order    []string
	codes    map[string]grant
	settings Settings
}

type grant struct {
	user        User
	clientID    string
	redirectURI string
	challenge   string
	nonce       string
	expires     time.Time
}

// New returns a provider whose issuer identifier is issuer.
func New(issuer, clientID, clientSecret string, users ...User) (*Provider, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	p := &Provider{
		issuer: issuer, clientID: clientID, clientSecret: clientSecret, key: key, kid: "fake-1",
		users: map[string]User{}, codes: map[string]grant{},
		settings: Settings{AdvertiseIssParam: true},
	}
	for _, u := range users {
		p.AddUser(u)
	}
	return p, nil
}

// AddUser adds or replaces a user.
func (p *Provider) AddUser(u User) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if _, ok := p.users[u.Subject]; !ok {
		p.order = append(p.order, u.Subject)
	}
	p.users[u.Subject] = u
}

// Set changes the settings.
func (p *Provider) Set(f func(*Settings)) {
	p.mu.Lock()
	defer p.mu.Unlock()
	f(&p.settings)
}

// nowLocked is the provider's clock; p.mu must be held.
func (p *Provider) nowLocked() time.Time {
	if p.settings.Now != nil {
		return p.settings.Now()
	}
	return time.Now()
}

// Issuer is the issuer identifier.
func (p *Provider) Issuer() string { return p.issuer }

// Handler serves the provider's endpoints.
func (p *Provider) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /.well-known/openid-configuration", p.discovery)
	mux.HandleFunc("GET /jwks", p.jwks)
	mux.HandleFunc("GET /authorize", p.authorize)
	mux.HandleFunc("POST /authorize", p.authorize)
	mux.HandleFunc("POST /token", p.token)
	return mux
}

// Server is a provider on an httptest TLS server.
type Server struct {
	*Provider
	TLS *httptest.Server
}

// NewTLSServer starts a provider on https://127.0.0.1:<port>. Its Client()
// trusts the server's certificate.
func NewTLSServer(clientID, clientSecret string, users ...User) (*Server, error) {
	ts := httptest.NewUnstartedServer(nil)
	p, err := New("https://"+ts.Listener.Addr().String(), clientID, clientSecret, users...)
	if err != nil {
		ts.Close()
		return nil, err
	}
	ts.Config.Handler = p.Handler()
	ts.StartTLS()
	return &Server{Provider: p, TLS: ts}, nil
}

// Close stops the server.
func (s *Server) Close() { s.TLS.Close() }

// Client is an HTTP client that trusts the server.
func (s *Server) Client() *http.Client { return s.TLS.Client() }

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func (p *Provider) discovery(w http.ResponseWriter, _ *http.Request) {
	p.mu.Lock()
	issParam := p.settings.AdvertiseIssParam
	pad := p.settings.DiscoveryPad
	p.mu.Unlock()
	doc := map[string]any{
		"issuer":                                         p.issuer,
		"authorization_endpoint":                         p.issuer + "/authorize",
		"token_endpoint":                                 p.issuer + "/token",
		"jwks_uri":                                       p.issuer + "/jwks",
		"response_types_supported":                       []string{"code"},
		"subject_types_supported":                        []string{"public"},
		"id_token_signing_alg_values_supported":          []string{"ES256"},
		"code_challenge_methods_supported":               []string{"S256"},
		"token_endpoint_auth_methods_supported":          []string{"client_secret_basic", "client_secret_post"},
		"scopes_supported":                               []string{"openid", "email", "profile"},
		"claims_supported":                               []string{"sub", "email", "email_verified", "name", "auth_time"},
		"authorization_response_iss_parameter_supported": issParam,
	}
	if pad > 0 {
		doc["x_pad"] = strings.Repeat("x", pad)
	}
	writeJSON(w, http.StatusOK, doc)
}

func b64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func (p *Provider) jwks(w http.ResponseWriter, _ *http.Request) {
	pub, err := p.key.PublicKey.ECDH()
	if err != nil {
		http.Error(w, "key", http.StatusInternalServerError)
		return
	}
	raw := pub.Bytes() // 0x04 || X || Y
	writeJSON(w, http.StatusOK, map[string]any{"keys": []map[string]string{{
		"kty": "EC", "crv": "P-256", "alg": "ES256", "use": "sig", "kid": p.kid,
		"x": b64(raw[1:33]), "y": b64(raw[33:65]),
	}}})
}

var chooser = template.Must(template.New("c").Parse(`<!doctype html>
<meta charset="utf-8"><title>Fake OIDC sign-in</title>
<h1>Fake OIDC provider (tests only)</h1>
<form method="post" action="/authorize">
{{range $k, $v := .Params}}<input type="hidden" name="{{$k}}" value="{{$v}}">
{{end}}{{range .Users}}<button name="login_hint" value="{{.Subject}}" data-sub="{{.Subject}}">{{.Name}} &lt;{{.Email}}&gt;</button>
{{end}}</form>`))

// authorize signs in login_hint, the only user if there is one, or shows
// a chooser.
func (p *Provider) authorize(w http.ResponseWriter, r *http.Request) {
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
	if f.Get("client_id") != p.clientID || f.Get("response_type") != "code" ||
		f.Get("code_challenge_method") != "S256" || f.Get("code_challenge") == "" || f.Get("state") == "" {
		http.Error(w, "bad authorization request", http.StatusBadRequest)
		return
	}
	p.mu.Lock()
	sub := f.Get("login_hint")
	if sub == "" && len(p.order) == 1 {
		sub = p.order[0]
	}
	u, ok := p.users[sub]
	users := make([]User, 0, len(p.order))
	for _, s := range p.order {
		users = append(users, p.users[s])
	}
	p.mu.Unlock()
	if !ok {
		params := map[string]string{}
		for k := range f {
			if k != "login_hint" {
				params[k] = f.Get(k)
			}
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_ = chooser.Execute(w, struct {
			Params map[string]string
			Users  []User
		}{params, users})
		return
	}
	code := b64(random(32))
	p.mu.Lock()
	p.codes[code] = grant{
		user: u, clientID: p.clientID, redirectURI: redirect, challenge: f.Get("code_challenge"),
		nonce: f.Get("nonce"), expires: p.nowLocked().Add(time.Minute),
	}
	issParam := p.settings.IssParam
	p.mu.Unlock()
	q := ru.Query()
	q.Set("code", code)
	q.Set("state", f.Get("state"))
	switch issParam {
	case "":
		q.Set("iss", p.issuer)
	case "-":
	default:
		q.Set("iss", issParam)
	}
	ru.RawQuery = q.Encode()
	http.Redirect(w, r, ru.String(), http.StatusFound)
}

func random(n int) []byte {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return b
}

func (p *Provider) token(w http.ResponseWriter, r *http.Request) {
	if err := r.ParseForm(); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_request"})
		return
	}
	id, secret, basic := r.BasicAuth()
	if basic {
		id, _ = url.QueryUnescape(id)
		secret, _ = url.QueryUnescape(secret)
	} else {
		id, secret = r.PostForm.Get("client_id"), r.PostForm.Get("client_secret")
	}
	if id != p.clientID || subtle.ConstantTimeCompare([]byte(secret), []byte(p.clientSecret)) != 1 {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "invalid_client"})
		return
	}
	if r.PostForm.Get("grant_type") != "authorization_code" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "unsupported_grant_type"})
		return
	}
	code := r.PostForm.Get("code")
	p.mu.Lock()
	g, ok := p.codes[code]
	delete(p.codes, code) // single use
	settings := p.settings
	now := p.nowLocked()
	p.mu.Unlock()
	if settings.Stall > 0 {
		select {
		case <-time.After(settings.Stall):
		case <-r.Context().Done():
			return
		}
	}
	sum := sha256.Sum256([]byte(r.PostForm.Get("code_verifier")))
	if !ok || now.After(g.expires) || g.redirectURI != r.PostForm.Get("redirect_uri") ||
		subtle.ConstantTimeCompare([]byte(b64(sum[:])), []byte(g.challenge)) != 1 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_grant"})
		return
	}
	claims := map[string]any{
		"iss": p.issuer, "sub": g.user.Subject, "aud": p.clientID, "iat": now.Unix(),
		"exp": now.Add(5 * time.Minute).Unix(), "email": g.user.Email,
		"email_verified": g.user.EmailVerified, "name": g.user.Name,
	}
	if g.nonce != "" {
		claims["nonce"] = g.nonce
	}
	if !settings.OmitAuthTime {
		claims["auth_time"] = now.Add(-settings.AuthTimeAge).Unix()
	}
	header := map[string]any{"alg": "ES256", "typ": "JWT", "kid": p.kid}
	if settings.Mutate != nil {
		settings.Mutate(header, claims)
	}
	idToken, err := p.sign(header, claims)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "server_error"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"access_token": b64(random(16)), "token_type": "Bearer", "expires_in": 300, "id_token": idToken,
	})
}

// sign is a compact ES256 JWS over the given header and claims (even when
// Mutate claims another alg: the permissive stub verifier accepts anything).
func (p *Provider) sign(header, claims map[string]any) (string, error) {
	h, err := json.Marshal(header)
	if err != nil {
		return "", err
	}
	c, err := json.Marshal(claims)
	if err != nil {
		return "", err
	}
	input := b64(h) + "." + b64(c)
	digest := sha256.Sum256([]byte(input))
	rr, ss, err := ecdsa.Sign(rand.Reader, p.key, digest[:])
	if err != nil {
		return "", fmt.Errorf("sign: %w", err)
	}
	sig := make([]byte, 64)
	rr.FillBytes(sig[:32])
	ss.FillBytes(sig[32:])
	return input + "." + b64(sig), nil
}
