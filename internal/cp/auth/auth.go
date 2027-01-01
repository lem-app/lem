// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package auth

import (
	"cmp"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"sync"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The __Host- prefix makes the browser refuse these unless Secure, Path=/ and host-only.
const (
	SessionCookie = "__Host-lem_session"
	PreauthCookie = "__Host-lem_preauth"
)

const (
	StepUpMaxAge           = config.DefaultReauthWindow
	LoginAttemptLifetime   = 10 * time.Minute
	MaxLoginAttemptsPerNet = 20
	touchEvery             = time.Minute
)

// Only Authenticate makes an Authenticated Principal: the unexported proof binds user,
// tenant and sid, so one built from request input or altered later authorises nothing.
type Principal struct {
	User    store.User
	Tenant  store.Tenant
	Session store.Session

	proof *proof
}

type proof struct{ userID, tenantID, sid string }

func (p Principal) Authenticated() bool {
	return p.proof != nil && p.User.ID != "" && p.proof.userID == p.User.ID &&
		p.proof.tenantID == p.Tenant.ID && p.proof.sid == p.Session.SID
}

var ErrUnauthenticated = errors.New("auth: no live session")

type SessionAuthenticator interface {
	Authenticate(r *http.Request) (Principal, error)
}

type RevocationListener func(ctx context.Context, s store.Session)

type Options struct {
	Config              *config.Config
	DB                  *store.DB
	HTTPClient          *http.Client
	ProviderTimeout     time.Duration
	Now                 func() time.Time
	OnSessionRevoked    RevocationListener
	OnTabsEnded         func([]store.TabSession)
	LatestEngineVersion func() string
	// nil: off for everyone.
	AgentView func(ctx context.Context, userID string) bool
	// A session's half of the key its browser keeps the last screens of terminals under; nil: none is served.
	ScreenHalf func(sid string) ([]byte, error)
	// The dashboard's font files by weight, for the sign-in pages; none for the system face.
	Fonts map[int]string
}

type Service struct {
	cfg         *config.Config
	db          *store.DB
	client      *http.Client
	now         func() time.Time
	onRevoked   RevocationListener
	onTabsEnded func([]store.TabSession)
	latest      func() string
	agentView   func(ctx context.Context, userID string) bool
	screenHalf  func(sid string) ([]byte, error)
	pages       pageStyle

	failures *failures

	mu        sync.Mutex
	providers map[string]*provider

	// A variable so a test can swap in a permissive stub and show that Lem's own checks
	// refuse each bad token by themselves.
	libVerify func(ctx context.Context, p *provider, raw string) error
}

var _ SessionAuthenticator = (*Service)(nil)

type provider struct {
	iss      config.Issuer
	oauth    oauth2.Config
	verifier *oidc.IDTokenVerifier
	// The authorization server's issuer identifier, which a callback's iss parameter must equal:
	// the issuer itself for OIDC, GitHub's OAuth server for GitHub.
	issParam         string
	issParamRequired bool
}

func (p *provider) github() bool { return p.iss.Kind == config.KindGitHub }

// Providers are discovered on first use, so an unreachable one fails its sign-in, not the server's start.
func New(o Options) *Service {
	s := &Service{
		cfg:         o.Config,
		db:          o.DB,
		client:      providerClient(o.HTTPClient, o.ProviderTimeout),
		now:         o.Now,
		onRevoked:   o.OnSessionRevoked,
		onTabsEnded: o.OnTabsEnded,
		latest:      o.LatestEngineVersion,
		agentView:   o.AgentView,
		screenHalf:  o.ScreenHalf,
		providers:   map[string]*provider{},
		failures:    newFailures(),
		pages:       newPageStyle(o.Config.PublicOrigin, o.Fonts),
	}
	if s.now == nil {
		s.now = time.Now
	}
	s.libVerify = func(ctx context.Context, p *provider, raw string) error {
		_, err := p.verifier.Verify(oidc.ClientContext(ctx, s.client), raw)
		return err
	}
	return s
}

func (s *Service) provider(ctx context.Context, slug string) (*provider, error) {
	s.mu.Lock()
	p := s.providers[slug]
	s.mu.Unlock()
	if p != nil {
		return p, nil
	}
	iss, ok := s.cfg.Issuer(slug)
	if !ok {
		return nil, fmt.Errorf("auth: unknown issuer %q", slug)
	}
	if iss.Kind == config.KindGitHub {
		// GitHub sends iss on every authorization response and advertises it in its metadata.
		p = &provider{iss: iss, oauth: gitHubOAuth(iss, s.cfg.RedirectURI(slug)),
			issParam: iss.GitHub().AuthIssuer(), issParamRequired: true}
		s.mu.Lock()
		defer s.mu.Unlock()
		if existing := s.providers[slug]; existing != nil {
			return existing, nil
		}
		s.providers[slug] = p
		return p, nil
	}
	op, err := oidc.NewProvider(oidc.ClientContext(ctx, s.client), iss.URL)
	if err != nil {
		return nil, fmt.Errorf("auth: discover %s: %w", iss.URL, err)
	}
	var meta struct {
		IssParam bool `json:"authorization_response_iss_parameter_supported"`
	}
	if err := op.Claims(&meta); err != nil {
		return nil, fmt.Errorf("auth: discovery document of %s: %w", iss.URL, err)
	}
	p = &provider{
		iss: iss,
		oauth: oauth2.Config{
			ClientID:     iss.ClientID,
			ClientSecret: iss.ClientSecret,
			Endpoint:     op.Endpoint(),
			RedirectURL:  s.cfg.RedirectURI(slug),
			Scopes:       []string{oidc.ScopeOpenID, "email", "profile"},
		},
		verifier: op.Verifier(&oidc.Config{
			ClientID:             iss.ClientID,
			SupportedSigningAlgs: []string{oidc.RS256, oidc.ES256, oidc.EdDSA},
			Now:                  s.now,
		}),
		issParam:         iss.URL,
		issParamRequired: meta.IssParam,
	}
	s.mu.Lock()
	if existing := s.providers[slug]; existing != nil {
		p = existing
	} else {
		s.providers[slug] = p
	}
	s.mu.Unlock()
	return p, nil
}

func setCookie(w http.ResponseWriter, name, value string, maxAge time.Duration) {
	http.SetCookie(w, &http.Cookie{
		Name: name, Value: value, Path: "/", Secure: true, HttpOnly: true,
		SameSite: http.SameSiteLaxMode, MaxAge: int(maxAge / time.Second),
	})
}

// A short session's cookie names no end, so the browser drops it when it closes. A browser may keep
// it all the same, which is why the server's own limits never depend on it.
func setSessionCookie(w http.ResponseWriter, value string, sess store.Session, now time.Time) {
	lasts := sess.AbsoluteExpireAt.Sub(now)
	if sess.Short {
		lasts = 0
	}
	setCookie(w, SessionCookie, value, lasts)
}

func clearCookie(w http.ResponseWriter, name string) {
	http.SetCookie(w, &http.Cookie{
		Name: name, Value: "", Path: "/", Secure: true, HttpOnly: true,
		SameSite: http.SameSiteLaxMode, MaxAge: -1,
	})
}

func cookieValue(r *http.Request, name string) (string, bool) {
	c, err := r.Cookie(name)
	if err != nil || c.Value == "" {
		return "", false
	}
	return c.Value, true
}

func (s *Service) Authenticate(r *http.Request) (Principal, error) {
	v, ok := cookieValue(r, SessionCookie)
	if !ok {
		return Principal{}, ErrUnauthenticated
	}
	ctx, now := r.Context(), s.now()
	sess, err := s.db.LiveSession(ctx, token.HashString(v), now)
	if errors.Is(err, store.ErrNotFound) {
		return Principal{}, ErrUnauthenticated
	}
	if err != nil {
		return Principal{}, err
	}
	u, err := s.db.UserByID(ctx, sess.UserID)
	if err != nil {
		return Principal{}, err
	}
	if !u.Active() {
		return Principal{}, ErrUnauthenticated
	}
	t, err := s.db.PersonalTenant(ctx, u.ID)
	if err != nil {
		return Principal{}, err
	}
	if now.Sub(sess.LastSeenAt) >= touchEvery {
		if err := s.db.TouchSession(ctx, sess.SID, now, s.cfg.SessionIdle); err != nil {
			return Principal{}, err
		}
	}
	return Principal{User: u, Tenant: t, Session: sess, proof: &proof{u.ID, t.ID, sess.SID}}, nil
}

func (s *Service) SessionPrincipal(ctx context.Context, sid, user string) (Principal, error) {
	if sid == "" || user == "" {
		return Principal{}, ErrUnauthenticated
	}
	sess, err := s.db.LiveSessionBySID(ctx, sid, s.now())
	if errors.Is(err, store.ErrNotFound) {
		return Principal{}, ErrUnauthenticated
	}
	if err != nil {
		return Principal{}, err
	}
	if sess.UserID != user {
		return Principal{}, ErrUnauthenticated
	}
	u, err := s.db.UserByID(ctx, sess.UserID)
	if err != nil {
		return Principal{}, err
	}
	if !u.Active() {
		return Principal{}, ErrUnauthenticated
	}
	t, err := s.db.PersonalTenant(ctx, u.ID)
	if err != nil {
		return Principal{}, err
	}
	return Principal{User: u, Tenant: t, Session: sess, proof: &proof{u.ID, t.ID, sess.SID}}, nil
}

// The provider's auth_time plays no part: the round trip itself proves a fresh sign-in.
func (s *Service) StepUpFresh(sess store.Session) bool {
	age := s.now().Sub(sess.LastAuthAt)
	// A last callback in the future (the clock stepped back) is not fresh, or it would stay
	// fresh for as long as the clock error.
	return age >= 0 && age <= s.cfg.ReauthWindow && VouchedFor(sess)
}

// VouchedFor is StepUpFresh without the time limit. A browser its person does not trust may be in
// other hands a minute after the sign-in: there only a step-up counts, which sets TrustUntil, and
// only until the next answer, which clears it.
func VouchedFor(sess store.Session) bool {
	return !sess.Short || sess.TrustUntil != nil
}

func StepUpURL(returnTo string) string {
	return "/auth/step-up?return_to=" + url.QueryEscape(SafeReturnTo(returnTo))
}

func (s *Service) Login(w http.ResponseWriter, r *http.Request) {
	slug := r.URL.Query().Get("issuer")
	if slug == "" && len(s.cfg.Issuers) == 1 {
		slug = s.cfg.Issuers[0].Slug
	}
	if _, ok := s.cfg.Issuer(slug); !ok {
		s.ProblemOr(w, r, "bad_request", Page{Title: "Couldn’t start signing in",
			Body: []string{"That way of signing in isn’t available here."}, Primary: toSignIn})
		return
	}
	s.startAuthorization(w, r, slug, SafeReturnTo(r.URL.Query().Get("return_to")), "", "")
}

// A step-up goes back to the provider the session signed in with.
// When that provider has left the configuration, the oldest identity the user has at a configured one.
func (s *Service) StepUp(w http.ResponseWriter, r *http.Request, p Principal) {
	slug := s.slugOf(cmp.Or(p.Session.Issuer, p.User.Issuer))
	if slug == "" {
		ids, err := s.db.IdentitiesOfUser(r.Context(), p.User.ID)
		if err != nil {
			s.internalOr(w, r, err, stepUpFailedPage)
			return
		}
		for _, id := range ids {
			if slug = s.slugOf(id.Issuer); slug != "" {
				break
			}
		}
	}
	if slug == "" {
		s.ProblemOr(w, r, "unavailable", Page{Title: "Couldn’t confirm it’s you", Body: []string{
			"None of the ways this account signs in is available here. Nothing was changed."}, Primary: toLem})
		return
	}
	s.startAuthorization(w, r, slug, SafeReturnTo(r.URL.Query().Get("return_to")), p.Session.SID, "")
}

func (s *Service) slugOf(issuer string) string {
	for _, iss := range s.cfg.Issuers {
		if iss.URL == issuer {
			return iss.Slug
		}
	}
	return ""
}

// Starts a sign-in at another provider whose identity is attached to the signed-in user on
// return. The attempt names this session: the callback attaches only in it.
func (s *Service) Link(w http.ResponseWriter, r *http.Request, p Principal) {
	slug := r.URL.Query().Get("issuer")
	iss, ok := s.cfg.Issuer(slug)
	if !ok || !p.Authenticated() {
		s.ProblemOr(w, r, "bad_request", Page{Title: "Couldn’t connect", Body: []string{
			"That way of signing in isn’t available here. Nothing was connected."}, Primary: toSettings})
		return
	}
	// A new way to sign in to the account: a stolen cookie alone must not add one. The step-up
	// comes back to its page of Settings, not here: its last redirect arrives cross-site, which a link start
	// refuses.
	if !s.StepUpFresh(p.Session) {
		http.Redirect(w, r, StepUpURL("/settings/account"), http.StatusFound)
		return
	}
	ids, err := s.db.IdentitiesOfUser(r.Context(), p.User.ID)
	if err != nil {
		s.internalOr(w, r, err, linkFailedPage(iss.DisplayName))
		return
	}
	for _, id := range ids {
		if id.Issuer == iss.URL {
			s.ProblemOr(w, r, "conflict", Page{Title: iss.DisplayName + " is already connected", Body: []string{
				"This Lem account already has a " + iss.DisplayName + " account connected."}, Primary: toSettings})
			return
		}
	}
	s.startAuthorization(w, r, slug, SafeReturnTo(r.URL.Query().Get("return_to")), "", p.Session.SID)
}

func (s *Service) startAuthorization(w http.ResponseWriter, r *http.Request, slug, returnTo, stepUpSID, linkSID string) {
	ctx, now := r.Context(), s.now()
	f := flowSignIn
	switch {
	case stepUpSID != "":
		f = flowStepUp
	case linkSID != "":
		f = flowLink
	}
	name, known := s.pageProvider(slug)
	p, err := s.provider(ctx, slug)
	if err != nil {
		slog.Warn("cp: OIDC provider unavailable", "issuer", slug, "err", err)
		s.ProblemOr(w, r, "unavailable", unavailablePage(f, name, known).steppingUp(f, returnTo))
		return
	}
	cookie, state, nonce := token.Secret(), token.Secret(), token.Secret()
	verifier := oauth2.GenerateVerifier()
	_, netKey := httpx.ClientAddr(r, s.cfg.TrustProxyHeaders)
	err = s.db.CreateLoginAttempt(ctx, store.LoginAttempt{
		CookieHash:   token.HashString(cookie),
		StateHash:    token.HashString(state),
		NonceHash:    token.HashString(nonce),
		PKCEVerifier: verifier,
		IssuerSlug:   slug,
		ReturnTo:     returnTo,
		StepUpSID:    stepUpSID,
		LinkSID:      linkSID,
		ClientNet:    netKey,
		CreatedAt:    now,
		ExpiresAt:    now.Add(LoginAttemptLifetime),
	}, MaxLoginAttemptsPerNet)
	if errors.Is(err, store.ErrTooManyPending) {
		s.ProblemOr(w, r, "rate_limited", rateLimitedPage())
		return
	}
	if err != nil {
		s.internalOr(w, r, err, callbackPage(f, name, known, "", "").steppingUp(f, returnTo))
		return
	}
	// A nonce and max_age=0 are OIDC's; GitHub has neither.
	opts := []oauth2.AuthCodeOption{oauth2.S256ChallengeOption(verifier)}
	if !p.github() {
		opts = append(opts, oidc.Nonce(nonce))
		if stepUpSID != "" {
			opts = append(opts, oauth2.SetAuthURLParam("max_age", "0"))
		}
	}
	setCookie(w, PreauthCookie, cookie, LoginAttemptLifetime)
	http.Redirect(w, r, p.oauth.AuthCodeURL(state, opts...), http.StatusFound)
}

func (s *Service) Callback(w http.ResponseWriter, r *http.Request) {
	slug := r.PathValue("slug")
	ctx, now := r.Context(), s.now()
	ipAddr, _ := httpx.ClientAddr(r, s.cfg.TrustProxyHeaders)

	// Until the attempt is read, a sign-in at the provider of the path.
	f, returnTo := flowSignIn, "/"
	name, known := s.pageProvider(slug)
	fail := func(typ audit.Type, reason string, actor, sid string) {
		if typ == audit.SignInFailed {
			s.recordSignInFailed(ctx, reason, ipAddr)
		} else if err := s.db.Record(ctx, audit.Event{Type: typ, Reason: reason, ActorID: actor, SessionSID: sid, ClientIP: ipAddr}); err != nil {
			slog.Error("cp: audit", "err", err)
		}
		s.ProblemOr(w, r, "bad_request", callbackPage(f, name, known, reason, r.URL.Query().Get("error")).steppingUp(f, returnTo))
	}

	clearCookie(w, PreauthCookie)
	pre, ok := cookieValue(r, PreauthCookie)
	if !ok {
		fail(audit.SignInFailed, "preauth.missing", "", "")
		return
	}
	// Single use: the row is deleted now, whatever happens next.
	a, err := s.db.ConsumeLoginAttempt(ctx, token.HashString(pre), now)
	if errors.Is(err, store.ErrNotFound) {
		fail(audit.SignInFailed, "preauth.unknown", "", "")
		return
	}
	if err != nil {
		s.internalOr(w, r, err, callbackPage(f, name, known, "", ""))
		return
	}
	returnTo = a.ReturnTo
	failType, failSID := audit.SignInFailed, a.StepUpSID
	switch {
	case a.StepUpSID != "":
		failType, f = audit.StepUpFailed, flowStepUp
	case a.LinkSID != "":
		failType, failSID, f = audit.IdentityLinkFailed, a.LinkSID, flowLink
	}
	q := r.URL.Query()
	// One redirect_uri per issuer, against mix-up.
	if a.IssuerSlug != slug {
		fail(failType, "issuer.path", "", failSID)
		return
	}
	if subtle.ConstantTimeCompare(token.HashString(q.Get("state")), a.StateHash) != 1 {
		fail(failType, "state", "", failSID)
		return
	}
	if q.Get("error") != "" {
		fail(failType, "provider_error", "", failSID)
		return
	}
	// Before the code is spent: a link completes only in the session that started it, so a
	// callback carried into another session (another user signed in meanwhile) attaches nothing, and
	// neither does one whose browser its person has since said they do not trust.
	var linker Principal
	if a.LinkSID != "" {
		lp, err := s.Authenticate(r)
		if err != nil || !linkSessionMatches(lp, a.LinkSID) || !VouchedFor(lp.Session) {
			fail(failType, "session", "", failSID)
			return
		}
		linker = lp
	}
	p, err := s.provider(ctx, slug)
	if err != nil {
		slog.Warn("cp: OIDC provider unavailable", "issuer", slug, "err", err)
		s.ProblemOr(w, r, "unavailable", unavailablePage(f, name, known).steppingUp(f, returnTo))
		return
	}
	// RFC 9207: an iss parameter must equal the authorization server's issuer, and is required when
	// the provider advertises it.
	if iss, present := q["iss"]; present {
		if len(iss) != 1 || p.issParam == "" || iss[0] != p.issParam {
			fail(failType, "issuer.param", "", failSID)
			return
		}
	} else if p.issParamRequired {
		fail(failType, "issuer.param_missing", "", failSID)
		return
	}
	code := q.Get("code")
	if code == "" {
		fail(failType, "code.missing", "", failSID)
		return
	}
	var claims idClaims
	if p.github() {
		claims, err = s.gitHubIdentity(ctx, p, code, a.PKCEVerifier)
	} else {
		claims, err = s.oidcIdentity(ctx, p, code, a, now)
	}
	if err != nil {
		fail(failType, reasonOf(err), "", failSID)
		return
	}
	claims = sanitiseClaims(claims)
	// Provider tokens are discarded here: nothing of them is kept.
	if a.StepUpSID != "" {
		s.finishStepUp(w, r, a, claims, ipAddr, fail)
		return
	}
	if a.LinkSID != "" {
		s.finishLink(w, r, linker, a, claims, ipAddr, fail)
		return
	}
	s.finishLogin(w, r, a, claims, ipAddr, fail)
}

// An email the sanitising changes is no longer the address the provider verified, so it is not verified.
func sanitiseClaims(c idClaims) idClaims {
	email := wire.SanitizeText(c.Email, 254)
	if email != c.Email {
		c.EmailVerified = false
	}
	c.Email = email
	c.Name = wire.SanitizeText(c.Name, 128)
	return c
}

func (s *Service) oidcIdentity(ctx context.Context, p *provider, code string, a store.LoginAttempt, now time.Time) (idClaims, error) {
	tok, err := p.oauth.Exchange(context.WithValue(ctx, oauth2.HTTPClient, s.client), code,
		oauth2.VerifierOption(a.PKCEVerifier))
	if err != nil {
		slog.Info("cp: code exchange failed", "issuer", p.iss.Slug, "err", err)
		return idClaims{}, refuse("code.exchange")
	}
	raw, _ := tok.Extra("id_token").(string)
	if raw == "" {
		return idClaims{}, refuse("id_token.missing")
	}
	s.mu.Lock()
	libVerify := s.libVerify
	s.mu.Unlock()
	if err := libVerify(ctx, p, raw); err != nil {
		slog.Info("cp: id_token refused by the OIDC library", "issuer", p.iss.Slug, "err", err)
		return idClaims{}, refuse("id_token.library")
	}
	return checkIDToken(raw, tokenExpect{
		Issuer: p.iss.URL, ClientID: p.iss.ClientID, NonceHash: a.NonceHash, Now: now,
	})
}

func (s *Service) finishLogin(w http.ResponseWriter, r *http.Request, a store.LoginAttempt, c idClaims, ip string,
	fail func(audit.Type, string, string, string)) {
	ctx, now := r.Context(), s.now()
	iss, _ := s.cfg.Issuer(a.IssuerSlug)
	// Inside the transaction that would create the user, so a refusal writes nothing and changes no cookie.
	u, _, _, err := s.db.SignInUser(ctx, store.Identity{
		Issuer: c.Issuer, Subject: c.Subject, Email: c.Email, EmailVerified: c.EmailVerified, DisplayName: c.Name,
	}, store.Admission{Open: s.cfg.SignUp == config.SignUpOpen, EmailTrusted: iss.EmailVerifiedTrusted,
		EmailTrustedIssuers: s.emailTrustedIssuers()},
		token.NewID("u", now), token.NewID("t", now), "Personal", now)
	if errors.Is(err, store.ErrAccountExists) {
		s.recordSignInFailed(ctx, "account_exists", ip)
		s.accountExists(w, iss.DisplayName)
		return
	}
	if errors.Is(err, store.ErrNotInvited) {
		if err := s.db.RecordSignUpRefused(ctx, audit.Event{Type: audit.SignUpRefused, Reason: "not_invited", ClientIP: ip},
			audit.MaxSignUpRefusals); err != nil {
			slog.Error("cp: audit", "err", err)
		}
		slog.Info("cp: sign-up refused, no allowlist entry; to admit it: lem-control admin allow PROVIDER ISSUER SUBJECT",
			"provider", iss.Slug, "issuer", c.Issuer, "subject", c.Subject, "email_verified", c.EmailVerified)
		s.noAccess(w, iss.DisplayName, false)
		return
	}
	if err != nil {
		s.internalOr(w, r, err, callbackPage(flowSignIn, iss.DisplayName, iss.Slug, "", ""))
		return
	}
	if !u.Active() {
		if err := s.db.Record(ctx, audit.Event{Type: audit.SignInFailed, Reason: "user.disabled", ActorID: u.ID, ClientIP: ip}); err != nil {
			slog.Error("cp: audit", "err", err)
		}
		s.noAccess(w, iss.DisplayName, true)
		return
	}
	// A presented live session is revoked only if it is someone else's: revoking the same user's
	// would let any site that can send the browser through the provider end that user's connections.
	if old, ok := cookieValue(r, SessionCookie); ok {
		prev, err := s.db.LiveSession(ctx, token.HashString(old), now)
		switch {
		case errors.Is(err, store.ErrNotFound):
		case err != nil:
			s.internalOr(w, r, err, callbackPage(flowSignIn, iss.DisplayName, iss.Slug, "", ""))
			return
		case prev.UserID != u.ID:
			if err := s.revoke(ctx, token.HashString(old), now, ip, "replaced"); err != nil {
				s.internalOr(w, r, err, callbackPage(flowSignIn, iss.DisplayName, iss.Slug, "", ""))
				return
			}
		}
	}
	absolute := s.cfg.SessionAbsolute
	if s.cfg.SignInShort {
		absolute = s.shortAbsolute()
	}
	value := token.Secret()
	sess := store.Session{
		SID: token.RandomID16(), UserID: u.ID, AuthTime: c.AuthTime, LastAuthAt: now, CreatedAt: now, LastSeenAt: now,
		IdleExpiresAt:    now.Add(s.cfg.SessionIdle),
		AbsoluteExpireAt: now.Add(absolute),
		CreatedNetwork:   httpx.Network(ip, 24, 48),
		CreatedAgent:     AgentSummary(r.UserAgent()),
		Issuer:           c.Issuer,
		Short:            s.cfg.SignInShort,
	}
	if sess.IdleExpiresAt.After(sess.AbsoluteExpireAt) {
		sess.IdleExpiresAt = sess.AbsoluteExpireAt
	}
	if err := s.db.CreateSession(ctx, token.HashString(value), sess, audit.Event{
		Type: audit.SignInSucceeded, ActorID: u.ID, SessionSID: sess.SID, ClientIP: ip,
	}); err != nil {
		s.internalOr(w, r, err, callbackPage(flowSignIn, iss.DisplayName, iss.Slug, "", ""))
		return
	}
	setSessionCookie(w, value, sess, now)
	http.Redirect(w, r, a.ReturnTo, http.StatusFound)
}

func (s *Service) finishStepUp(w http.ResponseWriter, r *http.Request, a store.LoginAttempt, c idClaims, ip string,
	fail func(audit.Type, string, string, string)) {
	ctx, now := r.Context(), s.now()
	// The step-up must return to the session that asked, for the same (iss, sub). Its freshness
	// is this callback's time; the provider's auth_time is for display and audit only.
	p, err := s.Authenticate(r)
	if err != nil || p.Session.SID != a.StepUpSID {
		fail(audit.StepUpFailed, "session", "", a.StepUpSID)
		return
	}
	// The identity must be this user's, at the provider the step-up went to (the session's).
	// and connected before the step-up began: an identity attached since cannot vouch for it.
	if owner, connected, err := s.db.IdentityOwner(ctx, c.Issuer, c.Subject); err != nil || owner != p.User.ID ||
		connected.After(a.CreatedAt) {
		fail(audit.StepUpFailed, "identity_mismatch", p.User.ID, a.StepUpSID)
		return
	}
	reason := "auth_time.fresh"
	switch {
	case c.AuthTime == nil:
		reason = "auth_time.absent"
	case now.Sub(*c.AuthTime) > s.cfg.ReauthWindow:
		reason = "auth_time.stale"
	}
	// Same sid (leases are tied to it), new cookie value: a privilege change rotates the bearer.
	value := token.Secret()
	sess, err := s.db.StepUpSession(ctx, a.StepUpSID, token.HashString(value), c.AuthTime, now, s.trustUntil(now), audit.Event{
		Type: audit.StepUpSucceeded, ActorID: p.User.ID, SessionSID: a.StepUpSID, ClientIP: ip, Reason: reason,
	})
	if err != nil {
		fail(audit.StepUpFailed, "session", p.User.ID, a.StepUpSID)
		return
	}
	setSessionCookie(w, value, sess, now)
	http.Redirect(w, r, a.ReturnTo, http.StatusFound)
}

// A ?session= other than the cookie's live session means a sign-in happened since the logout
// was decided: nothing is revoked (409), or a delayed or retried logout could end the newer session.
func (s *Service) Logout(w http.ResponseWriter, r *http.Request) {
	ipAddr, _ := httpx.ClientAddr(r, s.cfg.TrustProxyHeaders)
	q := r.URL.Query()
	want, bound := q.Get("session"), q.Has("session")
	if bound && !discriminatorFormat.MatchString(want) || len(q) > 1 || len(q) == 1 && !bound {
		httpx.Problem(w, "bad_request")
		return
	}
	if v, ok := cookieValue(r, SessionCookie); ok && bound {
		cur, err := s.db.LiveSession(r.Context(), token.HashString(v), s.now())
		switch {
		case errors.Is(err, store.ErrNotFound):
		case err != nil:
			httpx.Internal(w, r, err)
			return
		case subtle.ConstantTimeCompare([]byte(SessionDiscriminator(cur.SID)), []byte(want)) != 1:
			httpx.Problem(w, "conflict")
			return
		}
	}
	if v, ok := cookieValue(r, SessionCookie); ok {
		if err := s.revoke(r.Context(), token.HashString(v), s.now(), ipAddr, "sign_out"); err != nil {
			httpx.Internal(w, r, err)
			return
		}
	}
	// No Set-Cookie: the request's cookie may no longer be the browser's, and clearing it would
	// end a newer sign-in. The cookie it carried is revoked, so what stays of it is inert.
	if !bound {
		clearCookie(w, SessionCookie)
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Service) revoke(ctx context.Context, tokenHash []byte, now time.Time, ip, reason string) error {
	sess, err := s.db.RevokeSession(ctx, tokenHash, now, audit.Event{
		Type: audit.SessionRevoked, ClientIP: ip, Reason: reason,
	})
	if errors.Is(err, store.ErrNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	if s.onRevoked != nil {
		s.onRevoked(ctx, sess)
	}
	return nil
}

func (s *Service) SweepSessions(ctx context.Context) (int, error) {
	ended, err := s.db.EndStaleSessions(ctx, s.now())
	if err != nil {
		return 0, err
	}
	if s.onRevoked != nil {
		for _, sess := range ended {
			s.onRevoked(ctx, sess)
		}
	}
	return len(ended), nil
}

func (s *Service) Me(w http.ResponseWriter, r *http.Request, p Principal) {
	email := p.User.Email
	if len(email) < 3 {
		email = ""
	}
	notices, more, err := s.notices(r.Context(), p)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	screenHalf, err := s.screenHalfFor(r.Context(), p.Session)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	sealedNames := s.cfg.SealedNames
	if !sealedNames {
		if sealedNames, err = s.db.HasSealed(r.Context(), store.SealedOwner{TenantID: p.Tenant.ID, UserID: p.User.ID}); err != nil {
			httpx.Internal(w, r, err)
			return
		}
	}
	httpx.Reply(w, r, http.StatusOK, "me.response", wire.MeResponse{
		User:                wire.MeUser{ID: p.User.ID, Issuer: p.User.Issuer, Email: email, Name: p.User.Name()},
		Tenant:              wire.Tenant{ID: p.Tenant.ID, Name: p.Tenant.Name},
		StepUpFresh:         s.StepUpFresh(p.Session),
		CPOrigin:            s.cfg.PublicOrigin,
		SessionID:           SessionDiscriminator(p.Session.SID),
		Notices:             notices,
		NoticesMore:         more,
		LatestEngineVersion: s.latest(),
		Sharing:             s.cfg.Sharing.Enabled,
		AppSharing:          s.cfg.AppSharing(),
		OwnTab:              s.cfg.OwnTabs(),
		Lock:                s.cfg.Lock(),
		AgentView:           s.agentView != nil && s.agentView(r.Context(), p.User.ID),
		// Always true: a dashboard loaded before panes became the only view would refuse a stored version 2 without it.
		Panes:        true,
		ShortSession: shortSession(p.Session),
		CanTrust:     canTrust(p.Session, s.now()),
		ScreenHalf:   screenHalf,
		SealedNames:  sealedNames,
	})
}

func (s *Service) screenHalfFor(ctx context.Context, sess store.Session) (string, error) {
	if s.screenHalf == nil || sess.SID == "" || shortSession(sess) != nil {
		return "", nil
	}
	// A trusted session's life counts from the step-up that let its person answer (TrustSession).
	steppedUp := sess.AbsoluteExpireAt.Add(-s.cfg.SessionAbsolute)
	if given, err := s.db.TrustGiven(ctx, sess.SID, steppedUp, steppedUp.Add(config.TrustWindow)); err != nil || !given {
		return "", err
	}
	half, err := s.screenHalf(sess.SID)
	if err != nil {
		return "", err
	}
	return protocol.EncodeBase64URL(half), nil
}

// Not a secret (anyone holding a permit's SID can compute it), never derived from the cookie,
// and nothing looks a session up by it.
var discriminatorFormat = regexp.MustCompile(`^sd_[A-Za-z0-9_-]{20}$`)

func SessionDiscriminator(sid string) string {
	sum := sha256.Sum256(append([]byte("lem-session-discriminator-v1\x00"), sid...))
	return "sd_" + base64.RawURLEncoding.EncodeToString(sum[:15])
}
