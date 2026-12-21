// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
	"github.com/lem-app/lem/internal/cp/entitlements"
	"github.com/lem-app/lem/internal/cp/oidctest"
	"github.com/lem-app/lem/internal/cp/server"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/devicetest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	Origin       = "https://app.lem.test"
	Host         = "app.lem.test"
	Suffix       = "u.lem.test"
	AppOrigin    = "https://aaaaaaaaaaaaaaaaaaaaa.u.lem.test"
	ClientID     = "lem-cp"
	ClientSecret = "test-secret"
)

var (
	Alice   = oidctest.User{Subject: "alice-sub", Email: "alice@example.test", EmailVerified: true, Name: "Alice"}
	Bob     = oidctest.User{Subject: "bob-sub", Email: "bob@example.test", EmailVerified: true, Name: "Bob"}
	Carol   = oidctest.User{Subject: "carol-sub", Email: "carol@example.test", Name: "Carol"}
	AliceGH = oidctest.GitHubUser{ID: 583231, Login: "alice-gh", Name: "Alice",
		Emails: []oidctest.GitHubEmail{{Email: "alice@example.test", Primary: true, Verified: true}}}
	BobGH = oidctest.GitHubUser{ID: 9001, Login: "bob-gh",
		Emails: []oidctest.GitHubEmail{{Email: "bob@old.example.test", Verified: true}, {Email: "bob@example.test", Primary: true, Verified: true}}}
)

const GitHubClientID = "Iv23liTESTCLIENT"

type Clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *Clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *Clock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

type Harness struct {
	T          testing.TB
	Clock      *Clock
	IdP, Other *oidctest.Server
	// Endpoint overrides need an issuer URL other than https://github.com.
	GitHub *oidctest.GitHubServer
	Core   *server.Core
	CP     *httptest.Server
	Dir    string

	approvals atomic.Int64
}

type Setup struct {
	Config *config.Config
	Server *server.Options
}

func WithAllowlist(s *Setup) { s.Config.SignUp = config.SignUpAllowlist }

func WithPlans(free map[string]string) func(*Setup) {
	return func(s *Setup) { s.Config.Plans = map[string]map[string]string{config.PlanFree: free} }
}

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

const CrossSiteSuffix = "u.lemhost.test"

func WithAppSharing(s *Setup) {
	WithSharing(s)
	s.Config.OriginSuffix = CrossSiteSuffix
}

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
		SignUp:            config.SignUpOpen,
		Issuers: []config.Issuer{
			{Slug: "idp", URL: idp.Issuer(), ClientID: ClientID, ClientSecret: ClientSecret, EmailVerifiedTrusted: true, DisplayName: "IdP"},
			{Slug: "other", URL: other.Issuer(), ClientID: ClientID, ClientSecret: ClientSecret, DisplayName: "Other"},
			{Slug: "gh", Kind: config.KindGitHub, URL: gh.URL(), ClientID: GitHubClientID, ClientSecret: ClientSecret,
				EmailVerifiedTrusted: true, DisplayName: "GitHub", Endpoints: config.GitHubEndpoints{
					AuthorizeURL: gh.URL() + "/login/oauth/authorize", TokenURL: gh.URL() + "/login/oauth/access_token",
					APIURL: gh.URL() + "/api"}},
		},
	}
	// httptest uses one certificate for every TLS server in the process.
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

// Migrating a new database costs about a second of CPU under -race, so each
// harness starts from a copy of one migrated file.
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

type Response struct {
	Status   int
	Body     []byte
	Header   http.Header
	Location string
}

func (r *Response) JSON(t testing.TB, v any) {
	t.Helper()
	if err := json.Unmarshal(r.Body, v); err != nil {
		t.Fatalf("decode %q: %v", r.Body, err)
	}
}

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

type Request struct {
	Method  string
	Path    string
	Body    any
	Header  http.Header
	Cookies map[string]string
	Context context.Context
	Host    string
}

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
		return &Response{}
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

type Browser struct {
	H      *Harness
	Jar    map[string]string
	Origin string
	As     string
	NoUser bool
	users  map[string]string
}

const SessionCookie = "__Host-lem_session"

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

const UserHeader = server.UserHeader

func (h *Harness) NewBrowser() *Browser {
	return &Browser{H: h, Jar: map[string]string{}, Origin: Origin}
}

func (b *Browser) Do(method, path string, body any) *Response {
	b.H.T.Helper()
	hdr := http.Header{}
	if method != http.MethodGet && method != http.MethodHead && b.Origin != "" {
		hdr.Set("Origin", b.Origin)
	}
	return b.DoHeader(method, path, body, hdr)
}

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

func (b *Browser) StartLogin(issuer, returnTo string) string {
	b.H.T.Helper()
	q := url.Values{"issuer": {issuer}}
	if returnTo != "" {
		q.Set("return_to", returnTo)
	}
	resp := b.DoHeader(http.MethodGet, "/auth/login?"+q.Encode(), nil, http.Header{"Sec-Fetch-Site": {"none"}})
	if resp.Status != http.StatusFound {
		b.H.T.Fatalf("login: %d %s", resp.Status, resp.Body)
	}
	return resp.Location
}

func (b *Browser) StartStepUp() string {
	b.H.T.Helper()
	resp := b.DoHeader(http.MethodGet, "/auth/step-up?return_to=/add", nil, http.Header{"Sec-Fetch-Site": {"same-origin"}})
	if resp.Status != http.StatusFound {
		b.H.T.Fatalf("step-up: %d %s", resp.Status, resp.Body)
	}
	return resp.Location
}

func (b *Browser) Authorize(authorizeURL string, sub string) string {
	b.H.T.Helper()
	u, err := url.Parse(authorizeURL)
	if err != nil {
		b.H.T.Fatal(err)
	}
	q := u.Query()
	q.Set("login_hint", sub)
	u.RawQuery = q.Encode()
	c := *b.H.IdP.Client()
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

func (b *Browser) Callback(pathQuery string) *Response {
	b.H.T.Helper()
	return b.Do(http.MethodGet, pathQuery, nil)
}

func (b *Browser) Login(issuer, sub string) {
	b.H.T.Helper()
	resp := b.Callback(b.Authorize(b.StartLogin(issuer, ""), sub))
	if resp.Status != http.StatusFound || b.Jar["__Host-lem_session"] == "" {
		b.H.T.Fatalf("login as %s at %s: %d %s", sub, issuer, resp.Status, resp.Body)
	}
}

func (b *Browser) StepUp(sub string) {
	b.H.T.Helper()
	if resp := b.Callback(b.Authorize(b.StartStepUp(), sub)); resp.Status != http.StatusFound {
		b.H.T.Fatalf("step-up as %s: %d %s", sub, resp.Status, resp.Body)
	}
}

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

type Engine struct {
	H    *Harness
	Pub  ed25519.PublicKey
	Priv ed25519.PrivateKey
	IP   string
}

func (h *Harness) NewEngine(ip string) *Engine {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		h.T.Fatal(err)
	}
	return &Engine{H: h, Pub: pub, Priv: priv, IP: ip}
}

func (a *Engine) Post(path string, body any) *Response {
	a.H.T.Helper()
	hdr := http.Header{}
	if a.IP != "" {
		hdr.Set("X-Real-IP", a.IP)
	}
	return a.H.Do(Request{Method: http.MethodPost, Path: path, Body: body, Header: hdr})
}

// One machine's side of the ceremony: rid, the secret, and its first message.
type Ceremony struct {
	RID    string
	Link   protocol.LinkSecret
	Hello  protocol.LinkHello
	Shown  bool
	Engine *Engine
	Start  wire.EnrollmentStartResponse
}

func NewRID() ([16]byte, [16]byte) {
	var rid, secret [16]byte
	_, _ = rand.Read(rid[:])
	_, _ = rand.Read(secret[:])
	return rid, secret
}

// The machine's first message for rid, under the keys of a line's token or of a shown link.
func (a *Engine) Ceremony(rid, secret [16]byte, shown bool) *Ceremony {
	a.H.T.Helper()
	k, err := protocol.NewLinkSecret(rid, secret)
	if shown {
		k, err = protocol.NewShownLinkSecret(rid, secret)
	}
	if err != nil {
		a.H.T.Fatal(err)
	}
	hello, err := k.MachineHello(protocol.MachineKeys{Pub: [32]byte(a.Pub)}, "box")
	if err != nil {
		a.H.T.Fatal(err)
	}
	return &Ceremony{RID: protocol.EncodeBase64URL(rid[:]), Link: k, Hello: hello, Shown: shown, Engine: a}
}

func (a *Engine) StartBody(c *Ceremony, pub []byte) map[string]any {
	return map[string]any{
		"device_pub": protocol.EncodeBase64URL(pub), "rid": c.RID, "shown": c.Shown,
		"platform": map[string]string{"os": "linux", "engine_version": "0.1.0"},
		"mac":      protocol.EncodeBase64URL(c.Hello.MAC), "sealed": protocol.EncodeBase64URL(c.Hello.Sealed),
	}
}

func (a *Engine) StartWith(c *Ceremony, pub []byte) *Response {
	a.H.T.Helper()
	return a.Post("/v1/enrollments", a.StartBody(c, pub))
}

// A start with this key, as a machine that shows its own link sends it.
func (a *Engine) StartKey(pub []byte) *Response {
	a.H.T.Helper()
	rid, secret := NewRID()
	return a.StartWith(a.Ceremony(rid, secret, true), pub)
}

// Starts the enrollment of a machine that shows its own link.
func (a *Engine) StartShown() *Ceremony {
	a.H.T.Helper()
	rid, secret := NewRID()
	c := a.Ceremony(rid, secret, true)
	a.mustStart(c)
	return c
}

func (a *Engine) mustStart(c *Ceremony) {
	a.H.T.Helper()
	resp := a.StartWith(c, a.Pub)
	if resp.Status != http.StatusCreated {
		a.H.T.Fatalf("start: %d %s", resp.Status, resp.Body)
	}
	c.Start = Body[wire.EnrollmentStartResponse](a.H.T, resp, "enrollment.start.response")
}

// A line's token: the browser opens rid for enrollment, the machine starts with it.
func (b *Browser) OpenLine() ([16]byte, [16]byte, *Response) {
	b.H.T.Helper()
	rid, secret := NewRID()
	return rid, secret, b.Do(http.MethodPost, "/v1/links", map[string]any{"rid": protocol.EncodeBase64URL(rid[:]), "enrol": true})
}

func (a *Engine) StartLine(rid, secret [16]byte) *Ceremony {
	a.H.T.Helper()
	c := a.Ceremony(rid, secret, false)
	a.mustStart(c)
	return c
}

func (a *Engine) Reply(deviceCode string) *Response {
	a.H.T.Helper()
	return a.Post("/v1/enrollments/reply", map[string]string{"device_code": deviceCode})
}

func (b *Browser) Claim(rid, tenantID string) *Response {
	b.H.T.Helper()
	alias := "box"
	if n := b.H.approvals.Add(1); n > 1 {
		alias = fmt.Sprintf("box %d", n)
	}
	return b.ClaimAs(rid, tenantID, alias)
}

func (b *Browser) ClaimAs(rid, tenantID, alias string) *Response {
	b.H.T.Helper()
	return b.Do(http.MethodPost, "/v1/links/"+rid+"/claim", map[string]string{"tenant_id": tenantID, "alias": alias})
}

// The browser's reply to the machine's first message, naming the enrollment the claim gave.
func (b *Browser) ReplyEnrol(c *Ceremony, d *devicetest.Device, e protocol.LinkEnrol) *Response {
	b.H.T.Helper()
	keys, err := protocol.MachineKeys{Pub: [32]byte(c.Engine.Pub)}.Encode()
	if err != nil {
		b.H.T.Fatal(err)
	}
	r, err := c.Link.EnrolReply(keys, "Firefox on Linux", d.ID, d.Chain, e)
	if err != nil {
		b.H.T.Fatal(err)
	}
	return b.Do(http.MethodPost, "/v1/links/"+c.RID+"/reply", map[string]string{
		"mac": protocol.EncodeBase64URL(r.MAC), "sealed": protocol.EncodeBase64URL(r.Sealed)})
}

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

func (a *Engine) Confirm(deviceCode, decision, sig string) *Response {
	a.H.T.Helper()
	return a.Post("/v1/enrollments/confirm", map[string]string{
		"device_code": deviceCode, "decision": decision, "sig": sig,
	})
}

// The machine's side after the claim: it reads the reply, checks it against its secret and
// confirms the owner the reply named.
func (c *Ceremony) Finish(t testing.TB) (protocol.LinkInitiator, *Response) {
	t.Helper()
	a := c.Engine
	resp := a.Reply(c.Start.DeviceCode)
	if resp.Status != http.StatusOK {
		t.Fatalf("reply: %d %s", resp.Status, resp.Body)
	}
	rr := Body[wire.LinkReplyResponse](t, resp, "link.reply.response")
	mac, _ := protocol.DecodeBase64URL(rr.MAC)
	sealed, _ := protocol.DecodeBase64URL(rr.Sealed)
	in, err := c.Link.OpenReply(c.Hello.Keys, protocol.LinkReply{MAC: mac, Sealed: sealed})
	if err != nil || in.Enrol == nil {
		t.Fatalf("the reply does not check out: %v", err)
	}
	sig := SignConfirm(t, a.Priv, c.Start, a.Pub, protocol.DecisionAccept, in.Enrol.Tenant, in.Enrol.Owner)
	return in, a.Confirm(c.Start.DeviceCode, protocol.DecisionAccept, sig)
}

// A machine added from the dashboard up to its confirmation: b opens a line, a starts with it,
// and b claims and replies as device d (a fresh one when nil).
func Claimed(t testing.TB, b *Browser, a *Engine, d *devicetest.Device) *Ceremony {
	t.Helper()
	_, tenant, user := b.Me()
	rid, secret, open := b.OpenLine()
	if open.Status != http.StatusNoContent {
		t.Fatalf("open: %d %s", open.Status, open.Body)
	}
	c := a.StartLine(rid, secret)
	claim := b.Claim(c.RID, tenant)
	if claim.Status != http.StatusOK {
		t.Fatalf("claim: %d %s", claim.Status, claim.Body)
	}
	cl := Body[wire.LinkClaimResponse](t, claim, "link.claim.response")
	if d == nil {
		d = devicetest.New()
	}
	if r := b.ReplyEnrol(c, d, protocol.LinkEnrol{MachineID: cl.MachineID, KeyVersion: cl.KeyVersion, Owner: user, Tenant: tenant}); r.Status != http.StatusNoContent {
		t.Fatalf("reply: %d %s", r.Status, r.Body)
	}
	return c
}

// A machine added from the dashboard, confirmed.
func EnrollAs(t testing.TB, b *Browser, a *Engine, d *devicetest.Device) wire.EnrollmentConfirmResponse {
	t.Helper()
	_, resp := Claimed(t, b, a, d).Finish(t)
	if resp.Status != http.StatusOK {
		t.Fatalf("confirm: %d %s", resp.Status, resp.Body)
	}
	return Body[wire.EnrollmentConfirmResponse](t, resp, "enrollment.confirm.response")
}

func Enroll(t testing.TB, b *Browser, a *Engine) wire.EnrollmentConfirmResponse {
	t.Helper()
	return EnrollAs(t, b, a, nil)
}

func (h *Harness) MachineCount() int {
	h.T.Helper()
	var n int
	if err := h.Core.DB.SQL().QueryRow(`SELECT count(*) FROM machines`).Scan(&n); err != nil {
		h.T.Fatal(err)
	}
	return n
}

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
