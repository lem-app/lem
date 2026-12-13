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

// Package cptest runs the real control core against the fake OIDC
// provider for tests: a Browser that keeps cookies and sends Origin, and an
// Engine with an Ed25519 key that speaks the enrollment API.
package cptest

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/enroll"
	"github.com/lem-app/lem/internal/cp/entitlements"
	"github.com/lem-app/lem/internal/cp/oidctest"
	"github.com/lem-app/lem/internal/cp/server"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The harness's fixed names.
const (
	Origin       = "https://app.lem.test"
	Host         = "app.lem.test"
	Suffix       = "u.lem.test"
	AppOrigin    = "https://aaaaaaaaaaaaaaaaaaaaa.u.lem.test" // a resource origin, same site
	ClientID     = "lem-cp"
	ClientSecret = "test-secret"
)

// Users the providers know.
var (
	Alice = oidctest.User{Subject: "alice-sub", Email: "alice@example.test", EmailVerified: true, Name: "Alice"}
	Bob   = oidctest.User{Subject: "bob-sub", Email: "bob@example.test", EmailVerified: true, Name: "Bob"}
	// Carol's provider has not verified her email.
	Carol = oidctest.User{Subject: "carol-sub", Email: "carol@example.test", Name: "Carol"}
	// GitHub accounts at the "gh" issuer. AliceGH has Alice's verified email.
	AliceGH = oidctest.GitHubUser{ID: 583231, Login: "alice-gh", Name: "Alice",
		Emails: []oidctest.GitHubEmail{{Email: "alice@example.test", Primary: true, Verified: true}}}
	BobGH = oidctest.GitHubUser{ID: 9001, Login: "bob-gh",
		Emails: []oidctest.GitHubEmail{{Email: "bob@old.example.test", Verified: true}, {Email: "bob@example.test", Primary: true, Verified: true}}}
)

// GitHubClientID is the GitHub App's client id at the "gh" issuer.
const GitHubClientID = "Iv23liTESTCLIENT"

// Clock is a settable wall clock shared by the CP and the providers.
type Clock struct {
	mu sync.Mutex
	t  time.Time
}

// Now returns the current time.
func (c *Clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

// Advance moves the clock forward.
func (c *Clock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

// Harness is one control core with its providers.
type Harness struct {
	T     testing.TB
	Clock *Clock
	// IdP is the trusted-for-email issuer "idp"; Other is a second issuer,
	// "other", whose users have the same emails, not trusted for email.
	IdP, Other *oidctest.Server
	// GitHub is the fake GitHub behind the github-kind issuer "gh",
	// trusted for email, whose issuer URL is the fake's own (endpoint
	// overrides need one other than https://github.com).
	GitHub *oidctest.GitHubServer
	Core   *server.Core
	CP     *httptest.Server
	Dir    string

	// approvals numbers the default aliases Approve gives (box, box 2,
	// ...): a tenant's active machines have aliases of their own.
	approvals atomic.Int64
}

// Setup is what an option may adjust before the core starts.
type Setup struct {
	Config *config.Config
	Server *server.Options
}

// WithAllowlist runs the core with signup "allowlist": only
// identities an entry admits sign in.
func WithAllowlist(s *Setup) { s.Config.SignUp = config.SignUpAllowlist }

// WithPlans runs the core with a plans block whose free plan is free (as
// entitlements.Entitlements.PlanValues writes one); without it the harness
// configures no plans, and sharing and publishing are not limited.
func WithPlans(free map[string]string) func(*Setup) {
	return func(s *Setup) { s.Config.Plans = map[string]map[string]string{config.PlanFree: free} }
}

// WithSharing turns sharing between users on, with a plans
// block whose every limit is unlimited unless WithPlans (applied before
// it) set one, and an abuse contact.
func WithSharing(s *Setup) {
	s.Config.Sharing.Enabled = true
	if s.Config.AbuseContact == "" {
		s.Config.AbuseContact = "abuse@lem.test"
	}
	if s.Config.Plans == nil {
		s.Config.Plans = map[string]map[string]string{
			config.PlanFree: entitlements.Unconfigured(entitlements.Unlimited).PlanValues()}
	}
}

// CrossSiteSuffix is a resource-origin suffix on another registrable
// domain than Origin's (Suffix is on the same one).
const CrossSiteSuffix = "u.lemhost.test"

// WithAppSharing is WithSharing on a deployment whose resource frames are
// cross-site with its dashboard (OriginSuffix CrossSiteSuffix), so that the
// site check lets apps be shared too (config.AppSharing). WithSharing alone
// keeps the same-site Suffix: terminals only.
func WithAppSharing(s *Setup) {
	WithSharing(s)
	s.Config.OriginSuffix = CrossSiteSuffix
}

// New starts a harness. Its database and key live in t.TempDir(). By
// default the core trusts X-Real-IP, which is how engines here choose their
// address; an option can turn that off (as production defaults it).
func New(t testing.TB, opts ...func(*Setup)) *Harness {
	t.Helper()
	clock := &Clock{t: time.Unix(1_800_000_000, 0)}
	idp, err := oidctest.NewTLSServer(ClientID, ClientSecret, Alice, Bob, Carol)
	if err != nil {
		t.Fatal(err)
	}
	other, err := oidctest.NewTLSServer(ClientID, ClientSecret, Alice, Bob, Carol)
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range []*oidctest.Server{idp, other} {
		p.Set(func(s *oidctest.Settings) { s.Now = clock.Now })
	}
	gh := oidctest.NewGitHubServer(GitHubClientID, ClientSecret, AliceGH, BobGH)
	gh.SetClock(clock.Now)
	dir := t.TempDir()
	cfg := &config.Config{
		PublicOrigin:      Origin,
		OriginSuffix:      Suffix,
		DatabasePath:      filepath.Join(dir, "cp.db"),
		PermitKeyFile:     filepath.Join(dir, "permit.key"),
		SessionIdle:       config.DefaultSessionIdle,
		SessionAbsolute:   config.DefaultSessionAbsolute,
		ReauthWindow:      config.DefaultReauthWindow,
		TrustProxyHeaders: true,
		LogLevel:          "info",
		TURN:              config.TURN{TTL: config.DefaultTURNTTL},
		// Open by default, so that tests sign anyone in; the allowlist's
		// own tests set SignUpAllowlist (WithAllowlist).
		SignUp: config.SignUpOpen,
		Issuers: []config.Issuer{
			{Slug: "idp", URL: idp.Issuer(), ClientID: ClientID, ClientSecret: ClientSecret, EmailVerifiedTrusted: true, DisplayName: "IdP"},
			{Slug: "other", URL: other.Issuer(), ClientID: ClientID, ClientSecret: ClientSecret, DisplayName: "Other"},
			{Slug: "gh", Kind: config.KindGitHub, URL: gh.URL(), ClientID: GitHubClientID, ClientSecret: ClientSecret,
				EmailVerifiedTrusted: true, DisplayName: "GitHub", Endpoints: config.GitHubEndpoints{
					AuthorizeURL: gh.URL() + "/login/oauth/authorize", TokenURL: gh.URL() + "/login/oauth/access_token",
					APIURL: gh.URL() + "/api"}},
		},
	}
	// One client trusting both test servers' certificates (httptest uses
	// one certificate for every TLS server in the process).
	client := idp.Client()
	o := server.Options{HTTPClient: client, Now: clock.Now}
	for _, f := range opts {
		f(&Setup{Config: cfg, Server: &o})
	}
	if cfg.DatabasePath == filepath.Join(dir, "cp.db") {
		if err := os.WriteFile(cfg.DatabasePath, migrated(t), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	core, err := server.Open(context.Background(), cfg, o)
	if err != nil {
		t.Fatal(err)
	}
	cp := httptest.NewServer(core)
	h := &Harness{T: t, Clock: clock, IdP: idp, Other: other, GitHub: gh, Core: core, CP: cp, Dir: dir}
	runCtx, stop := context.WithCancel(context.Background())
	running := make(chan struct{})
	go func() { core.Hub.Run(runCtx); close(running) }()
	t.Cleanup(func() {
		stop()
		<-running
		core.Hub.Close()
		cp.CloseClientConnections()
		cp.Close()
		core.Close()
		idp.Close()
		other.Close()
		gh.Close()
	})
	return h
}

// schema is the bytes of a database file with every migration applied and
// nothing else, made once per test process. Migrating a new database is
// SQLite parsing a few hundred statements, about a second of CPU under the
// race detector (whose checkptr instruments the transpiled SQLite), and was
// a third of a harness's CPU: internal/cp/live ran past go test's
// 10-minute limit on a busy machine. Each harness starts from its own copy;
// server.Open still runs the migrations over it, finds each applied and
// checks its checksum. The store's own tests migrate from nothing.
var schema struct {
	once sync.Once
	b    []byte
	err  error
}

func migrated(t testing.TB) []byte {
	t.Helper()
	schema.once.Do(func() {
		dir, err := os.MkdirTemp("", "cptest-schema-")
		if err != nil {
			schema.err = err
			return
		}
		defer os.RemoveAll(dir)
		p := filepath.Join(dir, "cp.db")
		db, err := store.Open(context.Background(), p)
		if err != nil {
			schema.err = err
			return
		}
		// Closing the last connection checkpoints the WAL into the file.
		if err := db.Close(); err != nil {
			schema.err = err
			return
		}
		schema.b, schema.err = os.ReadFile(p)
	})
	if schema.err != nil {
		t.Fatalf("cptest: the migrated database: %v", schema.err)
	}
	return schema.b
}

// Response is a finished request.
type Response struct {
	Status   int
	Body     []byte
	Header   http.Header
	Location string
}

// JSON decodes a body the wire contract does not define (GET /v1/me).
func (r *Response) JSON(t testing.TB, v any) {
	t.Helper()
	if err := json.Unmarshal(r.Body, v); err != nil {
		t.Fatalf("decode %q: %v", r.Body, err)
	}
}

// Body decodes the response as the wire body name, strictly, and fails
// the test if it does not conform.
func Body[T any](t testing.TB, r *Response, name string) T {
	t.Helper()
	v, err := wire.Decode(wire.ChanHTTP, name, r.Body)
	if err != nil {
		t.Fatalf("%s: %d %q: %v", name, r.Status, r.Body, err)
	}
	p, ok := v.(*T)
	if !ok {
		t.Fatalf("%s decodes to %T", name, v)
	}
	return *p
}

// Error is the problem code of an error response ("" otherwise). A body
// that is not a conforming wire problem gives "not-a-problem".
func (r *Response) Error() string {
	if r.Status < 400 {
		return ""
	}
	v, err := wire.Decode(wire.ChanHTTP, "problem", r.Body)
	if err != nil {
		return "not-a-problem"
	}
	p := v.(*wire.Problem)
	if p.Status != r.Status || r.Header.Get("Content-Type") != "application/problem+json" {
		return "problem-mismatch"
	}
	return p.Code
}

var noRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

// Request is one request to the CP, as a browser or engine would send it.
type Request struct {
	Method  string
	Path    string // path and query
	Body    any    // JSON-encoded unless []byte
	Header  http.Header
	Cookies map[string]string
	// Context, if set, is the request's: cancelling it abandons the
	// request, and Do then returns a Response with Status 0.
	Context context.Context
	// Host, if set, is the Host header instead of the public host's (a
	// label host's, say).
	Host string
}

// Do sends r to the CP with Host set to the public host.
func (h *Harness) Do(r Request) *Response {
	h.T.Helper()
	var body io.Reader
	switch b := r.Body.(type) {
	case nil:
	case []byte:
		body = bytes.NewReader(b)
	default:
		raw, err := json.Marshal(b)
		if err != nil {
			h.T.Fatal(err)
		}
		body = bytes.NewReader(raw)
	}
	ctx := r.Context
	if ctx == nil {
		ctx = context.Background()
	}
	req, err := http.NewRequestWithContext(ctx, r.Method, h.CP.URL+r.Path, body)
	if err != nil {
		h.T.Fatal(err)
	}
	req.Host = Host
	if r.Host != "" {
		req.Host = r.Host
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, vs := range r.Header {
		req.Header.Del(k)
		for _, v := range vs {
			req.Header.Add(k, v)
		}
	}
	for name, v := range r.Cookies {
		req.AddCookie(&http.Cookie{Name: name, Value: v})
	}
	c := &http.Client{CheckRedirect: noRedirect}
	resp, err := c.Do(req)
	if err != nil && r.Context != nil && r.Context.Err() != nil {
		return &Response{} // abandoned, as asked
	}
	if err != nil {
		h.T.Fatal(err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		h.T.Fatal(err)
	}
	return &Response{Status: resp.StatusCode, Body: b, Header: resp.Header, Location: resp.Header.Get("Location")}
}

// Browser is a user agent with a cookie jar for the public host. Its
// requests come from a dashboard page built for the session's own user,
// unless As or NoUser says otherwise.
type Browser struct {
	H      *Harness
	Jar    map[string]string
	Origin string // sent as Origin on unsafe requests; "" sends none
	// As is the user the page names (Lem-User, ?user= on an upgrade); ""
	// names the session's user, as GET /v1/me gives it.
	As string
	// NoUser names no user at all, as a page older than the rule.
	NoUser bool
	users  map[string]string // session cookie -> its user, from GET /v1/me
}

// SessionCookie is the CP's session cookie.
const SessionCookie = "__Host-lem_session"

// PageUser is the user the browser's requests name: As, or the session's
// user (read once per session cookie from GET /v1/me), or "" with no
// session or NoUser.
func (b *Browser) PageUser() string {
	b.H.T.Helper()
	if b.NoUser {
		return ""
	}
	if b.As != "" {
		return b.As
	}
	cookie := b.Jar[SessionCookie]
	if cookie == "" {
		return ""
	}
	if u, ok := b.users[cookie]; ok {
		return u
	}
	resp := b.H.Do(Request{Method: http.MethodGet, Path: "/v1/me", Cookies: b.Jar})
	if resp.Status != http.StatusOK {
		return ""
	}
	var me struct {
		User struct{ ID string } `json:"user"`
	}
	resp.JSON(b.H.T, &me)
	if b.users == nil {
		b.users = map[string]string{}
	}
	b.users[cookie] = me.User.ID
	return me.User.ID
}

// UserHeader names the user a dashboard request's page was built for.
const UserHeader = server.UserHeader

// NewBrowser returns a browser with an empty jar.
func (h *Harness) NewBrowser() *Browser {
	return &Browser{H: h, Jar: map[string]string{}, Origin: Origin}
}

// Do sends a request with the jar's cookies, an Origin header on unsafe
// methods, and records Set-Cookie.
func (b *Browser) Do(method, path string, body any) *Response {
	b.H.T.Helper()
	hdr := http.Header{}
	if method != http.MethodGet && method != http.MethodHead && b.Origin != "" {
		hdr.Set("Origin", b.Origin)
	}
	return b.DoHeader(method, path, body, hdr)
}

// DoContext is Do with a context: cancelling it abandons the request (the
// Response's Status is then 0).
func (b *Browser) DoContext(ctx context.Context, method, path string, body any) *Response {
	b.H.T.Helper()
	hdr := http.Header{}
	if method != http.MethodGet && method != http.MethodHead && b.Origin != "" {
		hdr.Set("Origin", b.Origin)
	}
	if u := b.PageUser(); u != "" {
		hdr.Set(UserHeader, u)
	}
	resp := b.H.Do(Request{Method: method, Path: path, Body: body, Header: hdr, Cookies: b.Jar, Context: ctx})
	b.store(resp.Header)
	return resp
}

// DoHeader is Do with explicit headers (no automatic Origin). Lem-User is
// added, as the page names it, unless hdr has one.
func (b *Browser) DoHeader(method, path string, body any, hdr http.Header) *Response {
	b.H.T.Helper()
	if hdr == nil {
		hdr = http.Header{}
	}
	if _, set := hdr[UserHeader]; !set {
		if u := b.PageUser(); u != "" {
			hdr.Set(UserHeader, u)
		}
	}
	resp := b.H.Do(Request{Method: method, Path: path, Body: body, Header: hdr, Cookies: b.Jar})
	b.store(resp.Header)
	return resp
}

func (b *Browser) store(h http.Header) {
	for _, c := range (&http.Response{Header: h}).Cookies() {
		if c.MaxAge < 0 || c.Value == "" {
			delete(b.Jar, c.Name)
			continue
		}
		b.Jar[c.Name] = c.Value
	}
}

// StartLogin follows GET /auth/login and returns the provider's
// authorization URL.
func (b *Browser) StartLogin(issuer, returnTo string) string {
	b.H.T.Helper()
	q := url.Values{"issuer": {issuer}}
	if returnTo != "" {
		q.Set("return_to", returnTo)
	}
	// A navigation the user made: typed, or a link on this origin.
	resp := b.DoHeader(http.MethodGet, "/auth/login?"+q.Encode(), nil, http.Header{"Sec-Fetch-Site": {"none"}})
	if resp.Status != http.StatusFound {
		b.H.T.Fatalf("login: %d %s", resp.Status, resp.Body)
	}
	return resp.Location
}

// StartStepUp follows GET /auth/step-up.
func (b *Browser) StartStepUp() string {
	b.H.T.Helper()
	resp := b.DoHeader(http.MethodGet, "/auth/step-up?return_to=/enroll", nil, http.Header{"Sec-Fetch-Site": {"same-origin"}})
	if resp.Status != http.StatusFound {
		b.H.T.Fatalf("step-up: %d %s", resp.Status, resp.Body)
	}
	return resp.Location
}

// Authorize signs sub in at the provider behind authorizeURL and returns
// the CP callback path and query the provider redirected to.
func (b *Browser) Authorize(authorizeURL string, sub string) string {
	b.H.T.Helper()
	u, err := url.Parse(authorizeURL)
	if err != nil {
		b.H.T.Fatal(err)
	}
	q := u.Query()
	q.Set("login_hint", sub)
	u.RawQuery = q.Encode()
	c := *b.H.IdP.Client() // a copy: the CP uses the original (it trusts every test server)
	c.CheckRedirect = noRedirect
	resp, err := c.Get(u.String())
	if err != nil {
		b.H.T.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusFound {
		b.H.T.Fatalf("authorize: %d", resp.StatusCode)
	}
	loc, err := url.Parse(resp.Header.Get("Location"))
	if err != nil {
		b.H.T.Fatal(err)
	}
	if loc.Scheme+"://"+loc.Host != Origin {
		b.H.T.Fatalf("provider redirected to %s", loc)
	}
	return loc.RequestURI()
}

// Callback delivers the provider's redirect to the CP.
func (b *Browser) Callback(pathQuery string) *Response {
	b.H.T.Helper()
	return b.Do(http.MethodGet, pathQuery, nil)
}

// Login signs sub in at issuer and fails the test unless a session results.
func (b *Browser) Login(issuer, sub string) {
	b.H.T.Helper()
	resp := b.Callback(b.Authorize(b.StartLogin(issuer, ""), sub))
	if resp.Status != http.StatusFound || b.Jar["__Host-lem_session"] == "" {
		b.H.T.Fatalf("login as %s at %s: %d %s", sub, issuer, resp.Status, resp.Body)
	}
}

// StepUp re-authenticates the current session as sub and fails the test
// unless it succeeds.
func (b *Browser) StepUp(sub string) {
	b.H.T.Helper()
	if resp := b.Callback(b.Authorize(b.StartStepUp(), sub)); resp.Status != http.StatusFound {
		b.H.T.Fatalf("step-up as %s: %d %s", sub, resp.Status, resp.Body)
	}
}

// Principal authenticates the browser's session cookie the way a handler
// does, for tests that call authorize() or the issuer directly.
func (b *Browser) Principal() auth.Principal {
	b.H.T.Helper()
	r := httptest.NewRequest(http.MethodGet, "/v1/me", nil)
	for name, v := range b.Jar {
		r.AddCookie(&http.Cookie{Name: name, Value: v})
	}
	p, err := b.H.Core.Auth.Authenticate(r)
	if err != nil {
		b.H.T.Fatalf("authenticate: %v", err)
	}
	return p
}

// Me returns GET /v1/me.
func (b *Browser) Me() (status int, tenantID, userID string) {
	b.H.T.Helper()
	resp := b.Do(http.MethodGet, "/v1/me", nil)
	var me struct {
		User   struct{ ID string } `json:"user"`
		Tenant struct{ ID string } `json:"tenant"`
	}
	if resp.Status == http.StatusOK {
		resp.JSON(b.H.T, &me)
	}
	return resp.Status, me.Tenant.ID, me.User.ID
}

// Engine is an enrolling engine: a device key and an address.
type Engine struct {
	H    *Harness
	Pub  ed25519.PublicKey
	Priv ed25519.PrivateKey
	IP   string // sent as X-Real-IP (the harness trusts proxy headers)
}

// NewEngine makes an engine with a fresh key.
func (h *Harness) NewEngine(ip string) *Engine {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		h.T.Fatal(err)
	}
	return &Engine{H: h, Pub: pub, Priv: priv, IP: ip}
}

// Post sends an engine request (no cookie, no Origin).
func (a *Engine) Post(path string, body any) *Response {
	a.H.T.Helper()
	hdr := http.Header{}
	if a.IP != "" {
		hdr.Set("X-Real-IP", a.IP)
	}
	return a.H.Do(Request{Method: http.MethodPost, Path: path, Body: body, Header: hdr})
}

// StartWith starts an enrollment with a given public key.
func (a *Engine) StartWith(pub []byte) *Response {
	a.H.T.Helper()
	return a.Post("/v1/enrollments", map[string]any{
		"device_pub": protocol.EncodeBase64URL(pub),
		"hints":      map[string]string{"hostname": "box", "os": "linux", "engine_version": "0.1.0"},
	})
}

// Start starts an enrollment with the engine's key and fails unless 201.
func (a *Engine) Start() wire.EnrollmentStartResponse {
	a.H.T.Helper()
	resp := a.StartWith(a.Pub)
	if resp.Status != http.StatusCreated {
		a.H.T.Fatalf("start: %d %s", resp.Status, resp.Body)
	}
	return Body[wire.EnrollmentStartResponse](a.H.T, resp, "enrollment.start.response")
}

// Exchange polls once.
func (a *Engine) Exchange(deviceCode string) *Response {
	a.H.T.Helper()
	return a.Post("/v1/enrollments/exchange", map[string]string{"device_code": deviceCode})
}

// Approved polls (advancing the clock past the interval) until approved.
func (a *Engine) Approved(deviceCode string) wire.EnrollmentExchangeResponse {
	a.H.T.Helper()
	a.H.Clock.Advance(enroll.PollInterval + time.Second)
	resp := a.Exchange(deviceCode)
	if resp.Status != http.StatusOK {
		a.H.T.Fatalf("exchange: %d %s", resp.Status, resp.Body)
	}
	return Body[wire.EnrollmentExchangeResponse](a.H.T, resp, "enrollment.exchange.response")
}

// SignConfirm signs M_confirm with key.
func SignConfirm(t testing.TB, key ed25519.PrivateKey, start wire.EnrollmentStartResponse, devicePub []byte, decision, tenantID, ownerID string) string {
	t.Helper()
	challenge, err := protocol.DecodeBase64URL(start.EnrollChallenge)
	if err != nil {
		t.Fatal(err)
	}
	msg, err := protocol.EnrollConfirm{
		CPOrigin: Origin, EnrollmentID: start.EnrollmentID, DevicePub: [32]byte(devicePub),
		EnrollChallenge: [32]byte(challenge), Decision: decision, TenantID: tenantID, OwnerUserID: ownerID,
	}.Encode()
	if err != nil {
		t.Fatal(err)
	}
	return protocol.EncodeBase64URL(ed25519.Sign(key, msg))
}

// Confirm sends a signed decision.
func (a *Engine) Confirm(deviceCode, decision, sig string) *Response {
	a.H.T.Helper()
	return a.Post("/v1/enrollments/confirm", map[string]string{
		"device_code": deviceCode, "decision": decision, "sig": sig,
	})
}

// Lookup is POST /v1/enrollments/lookup.
func (b *Browser) Lookup(userCode string) *Response {
	b.H.T.Helper()
	return b.Do(http.MethodPost, "/v1/enrollments/lookup", map[string]string{"user_code": userCode})
}

// Approve approves a user code into a tenant as the approval page does:
// a lookup first, whose enrollment_id the approval echoes (a failed lookup
// is returned as is). extra adds or overrides members (alias defaults to
// "box", then "box 2", "box 3", ... in the harness, as aliases are unique
// among a tenant's machines; "enrollment_id" skips the lookup).
func (b *Browser) Approve(userCode, tenantID string, extra map[string]string) *Response {
	b.H.T.Helper()
	body := map[string]string{"user_code": userCode, "tenant_id": tenantID}
	if _, replacing := extra["replaces_machine_id"]; !replacing {
		// A replacement keeps its alias and sends none.
		if n := b.H.approvals.Add(1); n == 1 {
			body["alias"] = "box"
		} else {
			body["alias"] = fmt.Sprintf("box %d", n)
		}
	}
	for k, v := range extra {
		body[k] = v
	}
	if _, given := body["enrollment_id"]; !given {
		lk := b.Lookup(userCode)
		if lk.Status != http.StatusOK {
			return lk
		}
		body["enrollment_id"] = Body[wire.EnrollmentLookupResponse](b.H.T, lk, "enrollment.lookup.response").EnrollmentID
	}
	return b.Do(http.MethodPost, "/v1/enrollments/approve", body)
}

// Enroll runs the whole flow for a signed-in browser and returns the
// confirm response.
func Enroll(t testing.TB, b *Browser, a *Engine, extra map[string]string) wire.EnrollmentConfirmResponse {
	t.Helper()
	_, tenant, _ := b.Me()
	s := a.Start()
	if resp := b.Approve(s.UserCode, tenant, extra); resp.Status != http.StatusNoContent {
		t.Fatalf("approve: %d %s", resp.Status, resp.Body)
	}
	ex := a.Approved(s.DeviceCode)
	sig := SignConfirm(t, a.Priv, s, a.Pub, protocol.DecisionAccept, ex.Tenant.ID, ex.OwnerUserID)
	resp := a.Confirm(s.DeviceCode, protocol.DecisionAccept, sig)
	if resp.Status != http.StatusOK {
		t.Fatalf("confirm: %d %s", resp.Status, resp.Body)
	}
	return Body[wire.EnrollmentConfirmResponse](t, resp, "enrollment.confirm.response")
}

// MachineCount counts machines in the database.
func (h *Harness) MachineCount() int {
	h.T.Helper()
	var n int
	if err := h.Core.DB.SQL().QueryRow(`SELECT count(*) FROM machines`).Scan(&n); err != nil {
		h.T.Fatal(err)
	}
	return n
}

// StoredWhere names every table and column whose value holds text, in any
// row, as "table.column". Text inside a stored JSON document counts.
func (h *Harness) StoredWhere(text string) []string {
	h.T.Helper()
	db := h.Core.DB.SQL()
	rows, err := db.Query(`SELECT name FROM sqlite_master WHERE type = 'table'`)
	if err != nil {
		h.T.Fatal(err)
	}
	var tables []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			h.T.Fatal(err)
		}
		tables = append(tables, name)
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		h.T.Fatal(err)
	}
	var found []string
	for _, table := range tables {
		rows, err := db.Query(`SELECT * FROM "` + table + `"`)
		if err != nil {
			h.T.Fatal(err)
		}
		cols, err := rows.Columns()
		if err != nil {
			h.T.Fatal(err)
		}
		hit := make([]bool, len(cols))
		for rows.Next() {
			vals := make([]any, len(cols))
			ptrs := make([]any, len(cols))
			for i := range vals {
				ptrs[i] = &vals[i]
			}
			if err := rows.Scan(ptrs...); err != nil {
				h.T.Fatal(err)
			}
			for i, v := range vals {
				switch v := v.(type) {
				case string:
					hit[i] = hit[i] || strings.Contains(v, text)
				case []byte:
					hit[i] = hit[i] || bytes.Contains(v, []byte(text))
				}
			}
		}
		if err := errors.Join(rows.Err(), rows.Close()); err != nil {
			h.T.Fatal(err)
		}
		for i, c := range cols {
			if hit[i] {
				found = append(found, table+"."+c)
			}
		}
	}
	return found
}
