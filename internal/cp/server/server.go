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

// Package server assembles the control core: it opens the database and the
// permit-signing key, builds the services, and routes /auth/ and /v1/.
//
// Routing is where the browser rules are enforced, once, for every route:
//
//   - every route answers only on the configured public host;
//   - a cookie-authenticated route (HandleCookie) refuses Sec-Fetch-Site
//     same-site and cross-site (ADR-0003 §8.1), requires Origin to equal the
//     public origin exactly on any method other than GET and HEAD
//     (ADR-0002 §4, N-04), and then requires a live session;
//   - an agent route (HandleAgent) is never cookie-authenticated and so is
//     exempt from the Origin rule;
//   - GET routes have no side effects beyond starting a sign-in.
package server

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/authz"
	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/enroll"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/signing"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol"
)

// Prefixes are the paths the core serves; cmd/lem-control mounts the core
// on each, beside the upstream handlers.
var Prefixes = []string{"/auth/", "/v1/"}

// CookieHandler is a handler for a signed-in browser.
type CookieHandler func(w http.ResponseWriter, r *http.Request, p auth.Principal)

// Core is the assembled control core.
type Core struct {
	Config *config.Config
	DB     *store.DB
	Auth   *auth.Service
	Authz  authz.Authorizer
	Signer signing.Service
	Enroll *enroll.Handlers

	now func() time.Time
	mux *http.ServeMux
}

// Options are Open's optional inputs.
type Options struct {
	// HTTPClient reaches the OIDC providers; nil means http.DefaultClient.
	HTTPClient *http.Client
	// Now is the wall clock; nil means time.Now.
	Now func() time.Time
	// OnSessionRevoked is passed to auth (ADR-0002 §10 fan-out).
	OnSessionRevoked auth.RevocationListener
}

// Open opens the database (running migrations) and the signing key, and
// builds the core. Every failure is fatal for the caller: the control
// plane does not start half-configured.
func Open(ctx context.Context, cfg *config.Config, o Options) (*Core, error) {
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	now := o.Now
	if now == nil {
		now = time.Now
	}
	db, err := store.Open(ctx, cfg.DatabasePath)
	if err != nil {
		return nil, err
	}
	signer, withdrawn, err := signing.Load(ctx, cfg.PermitKeyFile, cfg.PublicOrigin, db, now())
	if err != nil {
		db.Close()
		return nil, err
	}
	for _, kid := range withdrawn {
		slog.Warn("cp: permit-signing key withdrawn; every machine's epoch was raised", "kid", kid)
	}
	a := auth.New(auth.Options{
		Config: cfg, DB: db, HTTPClient: o.HTTPClient, Now: now, OnSessionRevoked: o.OnSessionRevoked,
	})
	az := authz.Owner{DB: db}
	c := &Core{
		Config: cfg, DB: db, Auth: a, Authz: az, Signer: signer,
		Enroll: enroll.New(cfg, db, az, a, signer, now),
		now:    now,
		mux:    http.NewServeMux(),
	}
	c.routes()
	slog.Info("cp: control core ready", "origin", cfg.PublicOrigin, "kid", signer.KID(),
		"issuers", len(cfg.Issuers))
	return c, nil
}

// Close closes the database.
func (c *Core) Close() error { return c.DB.Close() }

func (c *Core) routes() {
	c.mux.HandleFunc("GET /auth/login", c.Auth.Login)
	c.mux.HandleFunc("GET /auth/callback/{slug}", c.Auth.Callback)
	// A top-level navigation (a document), so no Sec-Fetch-Site rule; it
	// needs the session it re-authenticates.
	c.mux.HandleFunc("GET /auth/step-up", func(w http.ResponseWriter, r *http.Request) {
		p, ok := c.session(w, r)
		if ok {
			c.Auth.StepUp(w, r, p)
		}
	})
	// Sign-out needs the Origin rule but not a live session: it must
	// succeed (and clear the cookie) when the session is already gone.
	c.mux.HandleFunc("POST /auth/logout", func(w http.ResponseWriter, r *http.Request) {
		if c.browserChecks(w, r) {
			c.Auth.Logout(w, r)
		}
	})

	c.HandleCookie("GET /v1/me", c.Auth.Me)
	c.HandleCookie("GET /v1/machines", c.listMachines)
	c.HandleCookie("GET /v1/machines/{id}", c.getMachine)
	c.HandleCookie("POST /v1/enrollments/lookup", c.Enroll.Lookup)
	c.HandleCookie("POST /v1/enrollments/approve", c.Enroll.Approve)

	c.HandleAgent("POST /v1/enrollments", c.Enroll.Start)
	c.HandleAgent("POST /v1/enrollments/exchange", c.Enroll.Exchange)
	c.HandleAgent("POST /v1/enrollments/confirm", c.Enroll.Confirm)
}

// ServeHTTP implements http.Handler.
func (c *Core) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Referrer-Policy", "no-referrer")
	if !strings.EqualFold(r.Host, c.Config.PublicHost()) {
		httpx.NotFound(w)
		return
	}
	c.mux.ServeHTTP(w, r)
}

// HandleCookie registers a cookie-authenticated route. The next task's
// POST /v1/connections and signaling upgrade go through it too.
func (c *Core) HandleCookie(pattern string, h CookieHandler) {
	c.mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
		if !c.browserChecks(w, r) {
			return
		}
		if p, ok := c.session(w, r); ok {
			h(w, r, p)
		}
	})
}

// HandleAgent registers an agent route: no cookie, no Origin rule.
func (c *Core) HandleAgent(pattern string, h http.HandlerFunc) {
	c.mux.HandleFunc(pattern, h)
}

// browserChecks applies the Sec-Fetch-Site and Origin rules.
func (c *Core) browserChecks(w http.ResponseWriter, r *http.Request) bool {
	switch r.Header.Get("Sec-Fetch-Site") {
	case "", "same-origin", "none":
	default:
		httpx.Fail(w, http.StatusForbidden, "cross_site")
		return false
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead && !c.OriginAllowed(r) {
		httpx.Fail(w, http.StatusForbidden, "origin")
		return false
	}
	return true
}

// OriginAllowed is the exact-Origin rule: one Origin header, equal to the
// public origin. A missing Origin is refused. The next task's WSS upgrade
// calls it before upgrading.
func (c *Core) OriginAllowed(r *http.Request) bool {
	o := r.Header.Values("Origin")
	return len(o) == 1 && o[0] == c.Config.PublicOrigin
}

func (c *Core) session(w http.ResponseWriter, r *http.Request) (auth.Principal, bool) {
	p, err := c.Auth.Authenticate(r)
	if errors.Is(err, auth.ErrUnauthenticated) {
		httpx.Fail(w, http.StatusUnauthorized, "unauthenticated")
		return auth.Principal{}, false
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return auth.Principal{}, false
	}
	return p, true
}

// machineView is what the dashboard sees of a machine: no key material
// beyond the public fingerprint, no continuity state.
type machineView struct {
	ID             string    `json:"id"`
	Alias          string    `json:"alias"`
	Status         string    `json:"status"`
	KeyVersion     uint32    `json:"key_version"`
	KeyFingerprint string    `json:"key_fingerprint"`
	EnrolledAt     time.Time `json:"enrolled_at"`
}

func view(m store.Machine) (machineView, error) {
	fp, err := protocol.HumanFingerprint(m.PublicKey)
	if err != nil {
		return machineView{}, fmt.Errorf("machine %s: %w", m.ID, err)
	}
	return machineView{m.ID, m.Alias, m.Status, m.KeyVersion, fp, m.EnrolledAt}, nil
}

func (c *Core) listMachines(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	t, err := c.Authz.Authorize(r.Context(), p.User, authz.TenantRead, authz.Tenant(p.Tenant.ID))
	if errors.Is(err, authz.ErrNotFound) {
		httpx.NotFound(w)
		return
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	ms, err := c.DB.MachinesByTenant(r.Context(), t.Tenant.ID)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	out := make([]machineView, 0, len(ms))
	for _, m := range ms {
		v, err := view(m)
		if err != nil {
			httpx.Internal(w, r, err)
			return
		}
		out = append(out, v)
	}
	httpx.JSON(w, http.StatusOK, map[string]any{"machines": out})
}

func (c *Core) getMachine(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	t, err := c.Authz.Authorize(r.Context(), p.User, authz.MachineRead, authz.Machine(r.PathValue("id")))
	if errors.Is(err, authz.ErrNotFound) {
		httpx.NotFound(w)
		return
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	v, err := view(*t.Machine)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	httpx.JSON(w, http.StatusOK, v)
}
