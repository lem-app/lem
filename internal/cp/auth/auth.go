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

// Package auth is sign-in and sessions (ADR-0002 §4, ADR-0003 §9.4):
// OIDC Authorization Code with PKCE, state and nonce, the CP as a
// confidential client; a server-side session behind a __Host- cookie;
// idle and absolute lifetimes; step-up re-authentication, whose freshness
// is the time of Lem's own last callback for the session (ADR-0007 §3.3);
// sign-out that revokes the session server-side before anything else.
//
// Libraries: golang.org/x/oauth2 (BSD-3-Clause) for the authorization
// request, PKCE and the code exchange, and github.com/coreos/go-oidc/v3
// (Apache-2.0) for discovery, the provider's keys and id_token signature,
// issuer, audience and expiry checks. Both are the ADR's choice, widely
// used and maintained; Apache-2.0 is permissive and compatible with the
// AGPL. Lem runs its own claim checks on top (idtoken.go), so a library
// default never decides alone.
package auth

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"html"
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
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Cookie names (ADR-0002 §4). The __Host- prefix makes the browser refuse
// them unless Secure, Path=/ and host-only.
const (
	SessionCookie = "__Host-lem_session"
	PreauthCookie = "__Host-lem_preauth"
)

// Lifetimes and limits.
const (
	// StepUpMaxAge is the default re-authentication window: how recent the
	// session's last successful callback (its sign-in or a later step-up)
	// must be to approve or replace a machine (ADR-0007 §3.3, Q3). The
	// configuration may shorten it (config.ReauthWindow).
	StepUpMaxAge = config.DefaultReauthWindow
	// LoginAttemptLifetime is the preauth row's lifetime (§4).
	LoginAttemptLifetime = 10 * time.Minute
	// MaxLoginAttemptsPerNet caps live preauth rows per IPv4 address or
	// IPv6 /64 (§4 "capped per IP"; the number is this implementation's).
	MaxLoginAttemptsPerNet = 20
	// touchEvery throttles the idle-expiry write.
	touchEvery = time.Minute
)

// Principal is an authenticated browser request: the user, their personal
// tenant and the session.
//
// Only Authenticate makes a Principal that is Authenticated: the proof
// field is unexported and records the user, tenant and sid it was made
// for, so a Principal built from request input, or one whose fields were
// changed afterwards, authorises nothing (control-core review 2, I2).
type Principal struct {
	User    store.User
	Tenant  store.Tenant
	Session store.Session

	proof *proof
}

type proof struct{ userID, tenantID, sid string }

// Authenticated reports whether Authenticate made p and its identity
// fields are still the ones it was made with.
func (p Principal) Authenticated() bool {
	return p.proof != nil && p.User.ID != "" && p.proof.userID == p.User.ID &&
		p.proof.tenantID == p.Tenant.ID && p.proof.sid == p.Session.SID
}

// ErrUnauthenticated means no live session.
var ErrUnauthenticated = errors.New("auth: no live session")

// SessionAuthenticator turns a request's session cookie into a principal.
// The next task's signaling WSS and POST /v1/connections use it.
type SessionAuthenticator interface {
	Authenticate(r *http.Request) (Principal, error)
}

// RevocationListener hears about revoked sessions, to send
// policy.revoke{permit_ids} for that session's connections (ADR-0002 §10).
// It is called after the revocation is committed.
type RevocationListener func(ctx context.Context, s store.Session)

// Options configure a Service.
type Options struct {
	Config *config.Config
	DB     *store.DB
	// HTTPClient is the base for reaching providers (its transport is kept);
	// nil means a fresh one. Either way the Service adds a deadline and a
	// body cap (client.go).
	HTTPClient *http.Client
	// ProviderTimeout bounds each provider call; 0 means ProviderTimeout.
	ProviderTimeout time.Duration
	// Now is the wall clock; nil means time.Now.
	Now func() time.Time
	// OnSessionRevoked, if set, is called after a session is revoked.
	OnSessionRevoked RevocationListener
	// LatestEngineVersion is me.response's latest_engine_version: a release
	// version vX.Y.Z, or "" for none (server.LatestEngineVersion).
	LatestEngineVersion string
}

// Service is sign-in, sessions and step-up.
type Service struct {
	cfg       *config.Config
	db        *store.DB
	client    *http.Client
	now       func() time.Time
	onRevoked RevocationListener
	latest    string

	mu        sync.Mutex
	providers map[string]*provider

	// libVerify is the OIDC library's id_token check (signature, iss, aud,
	// exp). A variable so that N-01 can swap in a permissive stub and show
	// that Lem's own checks refuse each bad token by themselves.
	libVerify func(ctx context.Context, p *provider, raw string) error
}

var _ SessionAuthenticator = (*Service)(nil)

type provider struct {
	iss              config.Issuer
	oauth            oauth2.Config
	verifier         *oidc.IDTokenVerifier // OIDC issuers only
	issParamRequired bool
}

func (p *provider) github() bool { return p.iss.Kind == config.KindGitHub }

// New returns a Service. Providers are discovered on first use, so an
// unreachable provider makes its sign-in fail, not the server's start.
func New(o Options) *Service {
	s := &Service{
		cfg:       o.Config,
		db:        o.DB,
		client:    providerClient(o.HTTPClient, o.ProviderTimeout),
		now:       o.Now,
		onRevoked: o.OnSessionRevoked,
		latest:    o.LatestEngineVersion,
		providers: map[string]*provider{},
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
		// No discovery: the endpoints are fixed (github.com) or configured.
		p = &provider{iss: iss, oauth: gitHubOAuth(iss, s.cfg.RedirectURI(slug))}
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

// ---- cookies ---------------------------------------------------------------

func setCookie(w http.ResponseWriter, name, value string, maxAge time.Duration) {
	http.SetCookie(w, &http.Cookie{
		Name: name, Value: value, Path: "/", Secure: true, HttpOnly: true,
		SameSite: http.SameSiteLaxMode, MaxAge: int(maxAge / time.Second),
	})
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

// ---- sessions --------------------------------------------------------------

// Authenticate implements SessionAuthenticator.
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

// SessionPrincipal is the principal of user's session sid, as Authenticate
// would make it for a request carrying that session's cookie, while the
// session is live now (not signed out, revoked or past either expiry) and
// the user active; ErrUnauthenticated otherwise. No request is
// authenticated by it: it is for the control plane carrying out what
// that session asked for earlier and recorded, and only that. Its one
// caller is an email invitation's acceptance, which gives access under
// the owner's session that made the invitation (ADR-0010 §18). It never
// touches the session (a later request of the owner's does).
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

// StepUpFresh reports whether the session's last successful callback, its
// sign-in or a later step-up, was within StepUpMaxAge (ADR-0007 §3.3). The
// provider's auth_time plays no part: a stale or absent one neither blocks
// nor grants, since the round trip proves the same thing whatever it says
// (that this browser can complete a sign-in at that issuer for that
// identity now). LastAuthAt is the CP's own clock, so no leeway applies.
func (s *Service) StepUpFresh(sess store.Session) bool {
	age := s.now().Sub(sess.LastAuthAt)
	// age >= 0: a last callback in the future (the clock stepped back) is
	// not fresh, or it would stay fresh for as long as the clock error.
	return age >= 0 && age <= s.cfg.ReauthWindow
}

// StepUpURL is where a browser goes to re-authenticate.
func StepUpURL(returnTo string) string {
	return "/auth/step-up?return_to=" + url.QueryEscape(SafeReturnTo(returnTo))
}

// ---- handlers --------------------------------------------------------------

// Login handles GET /auth/login?issuer=<slug>&return_to=<path>.
func (s *Service) Login(w http.ResponseWriter, r *http.Request) {
	slug := r.URL.Query().Get("issuer")
	if slug == "" && len(s.cfg.Issuers) == 1 {
		slug = s.cfg.Issuers[0].Slug
	}
	if _, ok := s.cfg.Issuer(slug); !ok {
		httpx.Problem(w, "bad_request")
		return
	}
	s.startAuthorization(w, r, slug, SafeReturnTo(r.URL.Query().Get("return_to")), "")
}

// StepUp handles GET /auth/step-up?return_to=<path> for a signed-in user:
// a new authorization request with max_age=0 at the user's own issuer.
func (s *Service) StepUp(w http.ResponseWriter, r *http.Request, p Principal) {
	slug := ""
	for _, iss := range s.cfg.Issuers {
		if iss.URL == p.User.Issuer {
			slug = iss.Slug
		}
	}
	if slug == "" {
		httpx.Problem(w, "unavailable")
		return
	}
	s.startAuthorization(w, r, slug, SafeReturnTo(r.URL.Query().Get("return_to")), p.Session.SID)
}

func (s *Service) startAuthorization(w http.ResponseWriter, r *http.Request, slug, returnTo, stepUpSID string) {
	ctx, now := r.Context(), s.now()
	p, err := s.provider(ctx, slug)
	if err != nil {
		slog.Warn("cp: OIDC provider unavailable", "issuer", slug, "err", err)
		httpx.Problem(w, "unavailable")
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
		ClientNet:    netKey,
		CreatedAt:    now,
		ExpiresAt:    now.Add(LoginAttemptLifetime),
	}, MaxLoginAttemptsPerNet)
	if errors.Is(err, store.ErrTooManyPending) {
		httpx.Problem(w, "rate_limited")
		return
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	// PKCE S256 for every issuer. A nonce and max_age=0 are OIDC's; GitHub
	// has neither (its round trip is a plain one, ADR-0007 §3.3).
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

// Callback handles GET /auth/callback/{slug}: the provider's redirect.
func (s *Service) Callback(w http.ResponseWriter, r *http.Request) {
	slug := r.PathValue("slug")
	ctx, now := r.Context(), s.now()
	ipAddr, _ := httpx.ClientAddr(r, s.cfg.TrustProxyHeaders)

	fail := func(typ audit.Type, reason string, actor, sid string) {
		if err := s.db.Record(ctx, audit.Event{Type: typ, Reason: reason, ActorID: actor, SessionSID: sid, ClientIP: ipAddr}); err != nil {
			slog.Error("cp: audit", "err", err)
		}
		httpx.Problem(w, "bad_request")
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
		httpx.Internal(w, r, err)
		return
	}
	failType := audit.SignInFailed
	if a.StepUpSID != "" {
		failType = audit.StepUpFailed
	}
	q := r.URL.Query()
	// The callback path names the issuer the attempt was started for
	// (one redirect_uri per issuer against mix-up).
	if a.IssuerSlug != slug {
		fail(failType, "issuer.path", "", a.StepUpSID)
		return
	}
	if subtle.ConstantTimeCompare(token.HashString(q.Get("state")), a.StateHash) != 1 {
		fail(failType, "state", "", a.StepUpSID)
		return
	}
	if q.Get("error") != "" {
		fail(failType, "provider_error", "", a.StepUpSID)
		return
	}
	p, err := s.provider(ctx, slug)
	if err != nil {
		slog.Warn("cp: OIDC provider unavailable", "issuer", slug, "err", err)
		httpx.Problem(w, "unavailable")
		return
	}
	// RFC 9207: an iss parameter must equal the issuer, and is required
	// when the provider advertises it.
	if iss, present := q["iss"]; present {
		if len(iss) != 1 || iss[0] != p.iss.URL {
			fail(failType, "issuer.param", "", a.StepUpSID)
			return
		}
	} else if p.issParamRequired {
		fail(failType, "issuer.param_missing", "", a.StepUpSID)
		return
	}
	code := q.Get("code")
	if code == "" {
		fail(failType, "code.missing", "", a.StepUpSID)
		return
	}
	var claims idClaims
	if p.github() {
		claims, err = s.gitHubIdentity(ctx, p, code, a.PKCEVerifier)
	} else {
		claims, err = s.oidcIdentity(ctx, p, code, a, now)
	}
	if err != nil {
		fail(failType, reasonOf(err), "", a.StepUpSID)
		return
	}
	claims = sanitiseClaims(claims)
	// Provider tokens are discarded here: nothing of them is kept.
	if a.StepUpSID != "" {
		s.finishStepUp(w, r, a, claims, ipAddr, fail)
		return
	}
	s.finishLogin(w, r, a, claims, ipAddr, fail)
}

// sanitiseClaims applies the wire contract's display-text rule to what a
// provider said (C0, C1, bidi and invisible characters stripped, length
// capped): provider text is sanitised, never refused. An email that this
// changes is no longer the address the provider verified, so it is not
// verified (review sign-in-1, S5).
func sanitiseClaims(c idClaims) idClaims {
	email := wire.SanitizeText(c.Email, 254)
	if email != c.Email {
		c.EmailVerified = false
	}
	c.Email = email
	c.Name = wire.SanitizeText(c.Name, 128)
	return c
}

// oidcIdentity exchanges the code (with the PKCE verifier and the client
// secret) and validates the id_token: the library's checks, then Lem's own.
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
	iss, _ := s.cfg.Issuer(a.IssuerSlug) // the callback path's issuer, checked in Callback
	// The sign-up gate (ADR-0006 §7.2): checked on every sign-in, inside
	// the transaction that would create the user, so a refusal writes no
	// user, tenant or binding. A refusal changes no cookie either: a session
	// the browser holds stays as it was.
	u, _, _, err := s.db.SignInUser(ctx, store.Identity{
		Issuer: c.Issuer, Subject: c.Subject, Email: c.Email, EmailVerified: c.EmailVerified, DisplayName: c.Name,
	}, store.Admission{Open: s.cfg.SignUp == config.SignUpOpen, EmailTrusted: iss.EmailVerifiedTrusted},
		token.NewID("u", now), token.NewID("t", now), "Personal", now)
	if errors.Is(err, store.ErrNotInvited) {
		// Bounded: the store keeps the newest audit.MaxSignUpRefusals.
		if err := s.db.RecordSignUpRefused(ctx, audit.Event{Type: audit.SignUpRefused, Reason: "not_invited", ClientIP: ip},
			audit.MaxSignUpRefusals); err != nil {
			slog.Error("cp: audit", "err", err)
		}
		// The (iss, sub) is what the operator copies into `admin allow`
		// (ADR-0006 §7.2: also how the owner bootstraps). No email: an
		// email entry is the operator's own knowledge.
		slog.Info("cp: sign-up refused, no allowlist entry; to admit it: lem-control admin allow PROVIDER ISSUER SUBJECT",
			"provider", iss.Slug, "issuer", c.Issuer, "subject", c.Subject, "email_verified", c.EmailVerified)
		noAccess(w, iss.DisplayName, false)
		return
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	if !u.Active() {
		if err := s.db.Record(ctx, audit.Event{Type: audit.SignInFailed, Reason: "user.disabled", ActorID: u.ID, ClientIP: ip}); err != nil {
			slog.Error("cp: audit", "err", err)
		}
		noAccess(w, iss.DisplayName, true)
		return
	}
	// A sign-in always gets a new session cookie (N-03). A live session
	// the browser still presents is revoked only if it belongs to someone
	// else: revoking the same user's would let any site that can send the
	// browser through the provider end that user's connections (R5).
	if old, ok := cookieValue(r, SessionCookie); ok {
		prev, err := s.db.LiveSession(ctx, token.HashString(old), now)
		switch {
		case errors.Is(err, store.ErrNotFound):
		case err != nil:
			httpx.Internal(w, r, err)
			return
		case prev.UserID != u.ID:
			if err := s.revoke(ctx, token.HashString(old), now, ip, "replaced"); err != nil {
				httpx.Internal(w, r, err)
				return
			}
		}
	}
	value := token.Secret()
	sess := store.Session{
		SID: token.RandomID16(), UserID: u.ID, AuthTime: c.AuthTime, LastAuthAt: now, CreatedAt: now, LastSeenAt: now,
		IdleExpiresAt:    now.Add(s.cfg.SessionIdle),
		AbsoluteExpireAt: now.Add(s.cfg.SessionAbsolute),
		CreatedNetwork:   httpx.Network(ip, 24, 48),
		CreatedAgent:     AgentSummary(r.UserAgent()),
	}
	if sess.IdleExpiresAt.After(sess.AbsoluteExpireAt) {
		sess.IdleExpiresAt = sess.AbsoluteExpireAt
	}
	if err := s.db.CreateSession(ctx, token.HashString(value), sess, audit.Event{
		Type: audit.SignInSucceeded, ActorID: u.ID, SessionSID: sess.SID, ClientIP: ip,
	}); err != nil {
		httpx.Internal(w, r, err)
		return
	}
	setCookie(w, SessionCookie, value, s.cfg.SessionAbsolute)
	http.Redirect(w, r, a.ReturnTo, http.StatusFound)
}

// noAccess is the page a refused sign-in ends on: plain HTML, with no
// script, style or other origin, and nothing of the provider's answer.
func noAccess(w http.ResponseWriter, provider string, disabled bool) {
	p := html.EscapeString(provider)
	// Only signup "allowlist" refuses a sign-up ("open" admits any identity
	// a provider signs in), so the page says what is true of an allowlist.
	title, body := "No access yet", "This Lem only admits accounts its operator has allowed, and the "+p+
		" account you signed in with is not one of them. Nothing was created for it. If you expected access, "+
		"ask the person who runs this Lem to allow your account, then sign in again."
	if disabled {
		title, body = "No access", "The "+p+" account you signed in with no longer has access to this Lem. "+
			"Ask the person who runs it if you think that is a mistake."
	}
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; form-action 'none'")
	w.WriteHeader(http.StatusForbidden)
	_, _ = w.Write([]byte(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">` +
		`<title>` + title + `</title><h1>` + title + `</h1><p>` + body + `</p>` +
		`<p><a href="/">Back to the sign-in page</a></p>` + "\n"))
}

func (s *Service) finishStepUp(w http.ResponseWriter, r *http.Request, a store.LoginAttempt, c idClaims, ip string,
	fail func(audit.Type, string, string, string)) {
	ctx, now := r.Context(), s.now()
	// The step-up must come back to the session that asked for it, for the
	// same (iss, sub) (R-02). Its freshness is this callback's time; the
	// provider's auth_time is recorded for display and audit only (R-03).
	p, err := s.Authenticate(r)
	if err != nil || p.Session.SID != a.StepUpSID {
		fail(audit.StepUpFailed, "session", "", a.StepUpSID)
		return
	}
	if p.User.Issuer != c.Issuer || p.User.Subject != c.Subject {
		fail(audit.StepUpFailed, "identity_mismatch", p.User.ID, a.StepUpSID)
		return
	}
	// The audit says whether the provider reported a fresh authentication:
	// an issuer that ignores max_age=0 (or never asks again, as GitHub)
	// shows here, without being refused.
	reason := "auth_time.fresh"
	switch {
	case c.AuthTime == nil:
		reason = "auth_time.absent"
	case now.Sub(*c.AuthTime) > s.cfg.ReauthWindow:
		reason = "auth_time.stale"
	}
	// The session keeps its sid (leases are tied to it) but gets a new
	// cookie value: a privilege change rotates the bearer (note L8).
	value := token.Secret()
	if err := s.db.StepUpSession(ctx, a.StepUpSID, token.HashString(value), c.AuthTime, now, audit.Event{
		Type: audit.StepUpSucceeded, ActorID: p.User.ID, SessionSID: a.StepUpSID, ClientIP: ip, Reason: reason,
	}); err != nil {
		fail(audit.StepUpFailed, "session", p.User.ID, a.StepUpSID)
		return
	}
	setCookie(w, SessionCookie, value, p.Session.AbsoluteExpireAt.Sub(now))
	http.Redirect(w, r, a.ReturnTo, http.StatusFound)
}

// Logout handles POST /auth/logout (the caller has checked Origin). It
// revokes the session server-side first, then clears the cookie; it is
// idempotent, so a re-sent logout (ADR-0003 §9.4's marker) succeeds.
//
// ?session= names the session the logout is for (me.response's
// session_id): when the cookie's live session is another one, a sign-in
// happened since the logout was decided, and nothing is revoked (409
// conflict). A bound logout never sends the clearing Set-Cookie. The cookie a request carries is the one in the
// jar when it leaves, so without this a delayed or retried logout could
// end the newer session (ADR-0003 §9.4).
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
	// A bound logout clears no cookie: the request's cookie may no longer
	// be the browser's (a sign-in since, while it was in flight), and a
	// Set-Cookie would end the newer sign-in in that browser. The cookie it
	// carried is revoked, so whatever stays of it in the jar is inert.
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

// SweepSessions ends the sessions that have expired or whose user is
// disabled, and tells the revocation listener of each (ADR-0002 §10's
// "session expiry" and "user disabled" rows). It returns how many ended.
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

// Me handles GET /v1/me (me.response).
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
	httpx.Reply(w, r, http.StatusOK, "me.response", wire.MeResponse{
		User:        wire.MeUser{ID: p.User.ID, Issuer: p.User.Issuer, Email: email, Name: p.User.Name()},
		Tenant:      wire.Tenant{ID: p.Tenant.ID, Name: p.Tenant.Name},
		StepUpFresh: s.StepUpFresh(p.Session),
		CPOrigin:    s.cfg.PublicOrigin,
		SessionID:   SessionDiscriminator(p.Session.SID),
		Notices:     notices,
		NoticesMore: more,
		// The release this control plane is: display only. Updating stays
		// the owner's lem update on the machine (ADR-0005 §8.5).
		LatestEngineVersion: s.latest,
		// Whether the sharing routes exist (ADR-0010), so the dashboard
		// need not probe them; absent with sharing off.
		Sharing: s.cfg.Sharing.Enabled,
		// Whether sharing apps may be on: sharing on, and the frames on
		// another registrable domain than the dashboard (ADR-0013 §7.1).
		// Absent on a same-site deployment, which shares terminals only.
		AppSharing: s.cfg.AppSharing(),
		// Whether resources open in their own tab (ADR-0014 §11): on, and
		// the frames cross-site with the dashboard.
		OwnTab: s.cfg.OwnTabs(),
		// Always true: workspaces and panes are the only Workspace view
		// (ADR-0015), and LEM_PANES is retired. Kept for a dashboard loaded
		// before that, which keeps version 1 without it and would then
		// refuse a stored version 2.
		Panes: true,
	})
}

// SessionDiscriminator is me.response's session_id: what tells one sign-in
// session of a user from another (the dashboard binds a pending logout to
// it, ADR-0003 §9.4). It is sd_ and a truncated hash of the session's SID
// under a domain tag: stable for the session (a step-up keeps the SID) and
// different across sessions. The SID is what the session's permits carry,
// so anyone holding one can compute it: it is not a secret. It is never
// the cookie nor derived from it, and nothing looks a session up by it, so
// it is useless as a credential.
var discriminatorFormat = regexp.MustCompile(`^sd_[A-Za-z0-9_-]{20}$`)

func SessionDiscriminator(sid string) string {
	sum := sha256.Sum256(append([]byte("lem-session-discriminator-v1\x00"), sid...))
	return "sd_" + base64.RawURLEncoding.EncodeToString(sum[:15])
}
