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
// permit-signing key, builds the services, and routes every host: the API
// (/auth/, /v1/, /__lem/) and the dashboard on the public host, the
// resource-frame runtime on label hosts (internal/cp/serve).
//
// Routing is where the browser rules are enforced, once, for every route:
//
//   - every route answers only on the configured public host;
//   - a cookie-authenticated route (HandleCookie) refuses Sec-Fetch-Site
//     same-site and cross-site (ADR-0003 §8.1), requires Origin to equal the
//     public origin exactly on any method other than GET and HEAD
//     (ADR-0002 §4, N-04), and then requires a live session;
//   - an engine route (HandleEngine) is never cookie-authenticated and so is
//     exempt from the Origin rule;
//   - GET routes have no side effects beyond starting a sign-in.
package server

import (
	"context"
	"errors"
	"fmt"
	"html"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/authz"
	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/enroll"
	"github.com/lem-app/lem/internal/cp/entitlements"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/cp/relay"
	"github.com/lem-app/lem/internal/cp/reports"
	"github.com/lem-app/lem/internal/cp/serve"
	"github.com/lem-app/lem/internal/cp/signing"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/cp/workspace"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// CookieHandler is a handler for a signed-in browser.
type CookieHandler = func(w http.ResponseWriter, r *http.Request, p auth.Principal)

// Core is the assembled control core.
type Core struct {
	Config *config.Config
	DB     *store.DB
	Auth   *auth.Service
	Authz  authz.Authorizer
	Signer signing.Service
	Enroll *enroll.Handlers
	Hub    *live.Hub
	Relay  *relay.Ledger
	Serve  *serve.Server
	// Entitlements is every user's limits (ADR-0011 §10.3).
	Entitlements *entitlements.Lookup
	// Reports is the abuse-report intake (ADR-0010 §9, ADR-0011 §12.3):
	// every report is filed through it, within its limits. With sharing on,
	// a report may name a share its reporter is a party to
	// (reportableShare); with it off, a report naming a grant is refused
	// (no GrantExists).
	Reports *reports.Intake
	// Workspace serves the user's workspace document.
	Workspace *workspace.Service

	now func() time.Time
	mux *http.ServeMux
	// labelRequest, if set (tests), sees each label host's request as it
	// is handed on.
	labelRequest atomic.Pointer[func(*http.Request)]
}

// Options are Open's optional inputs.
type Options struct {
	// HTTPClient is the base for reaching the providers; nil means a fresh
	// one (auth adds a deadline and a body cap either way).
	HTTPClient *http.Client
	// ProviderTimeout bounds each provider call (tests); 0 is the default.
	ProviderTimeout time.Duration
	// Now is the wall clock; nil means time.Now.
	Now func() time.Time
	// OnSessionRevoked is passed to auth (ADR-0002 §10 fan-out).
	OnSessionRevoked auth.RevocationListener
	// Enroll tunes the enrollment limits (tests).
	Enroll enroll.Options
	// Timing tunes the live side (tests); nil = live.DefaultTiming.
	Timing *live.Timing
	// Version is the version lem-control was built as (its -X main.version:
	// "0.1.4" for the release v0.1.4, "dev" otherwise). A release's version
	// is me.response's latest_engine_version (LatestEngineVersion).
	Version string
}

// releaseVersion is a release's version as the release build stamps it
// (scripts/release/package.sh), without its pre-release form.
var releaseVersion = regexp.MustCompile(`^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$`)

// LatestEngineVersion is the engine release the dashboard compares machines
// with: "v" and the control plane's own version when it was built as a
// release, "" for any other build (dev, untagged, a pre-release). A release
// ships lem and lem-control at one version, so this version's engine is
// published by construction; `lem update` takes the latest release, which
// is this one or newer. Nothing is fetched to learn it.
func LatestEngineVersion(version string) string {
	if !releaseVersion.MatchString(version) {
		return ""
	}
	return "v" + version
}

// Open opens the database (running migrations) and the signing key, and
// builds the core. Every failure is fatal for the caller: the control
// plane does not start half-configured.
func Open(ctx context.Context, cfg *config.Config, o Options) (*Core, error) {
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	// The plans block's keys and values are the entitlements' to read
	// (config cannot import them): one it cannot apply stops the start.
	if err := entitlements.CheckConfig(cfg); err != nil {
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
	db.SetClock(now)
	signer, withdrawn, err := signing.Load(ctx, cfg.PermitKeyFile, cfg.PublicOrigin, db, now())
	if err != nil {
		db.Close()
		return nil, err
	}
	for _, kid := range withdrawn {
		slog.Warn("cp: permit-signing key withdrawn; every machine's epoch was raised", "kid", kid)
	}
	providers := make([]serve.Provider, 0, len(cfg.Issuers))
	for _, iss := range cfg.Issuers {
		providers = append(providers, serve.Provider{Slug: iss.Slug, Name: iss.DisplayName})
	}
	srv, err := serve.New(serve.Options{PublicOrigin: cfg.PublicOrigin, Suffix: cfg.OriginSuffix, Port: cfg.OriginPort,
		DashboardDir: cfg.DashboardDir, RuntimeDir: cfg.RuntimeDir, Providers: providers,
		// The runtime's switch is the CP's one switch (ADR-0014 §11): off
		// unless turned on and the frames are cross-site with D.
		OwnTab: cfg.OwnTabs(), Staging: stagingMeta(cfg, now())})
	if err != nil {
		db.Close()
		return nil, err
	}
	az := authz.Owner{DB: db}
	ents, err := entitlements.New(db, cfg)
	if err != nil {
		db.Close()
		return nil, err
	}
	if !ents.Configured() {
		// Self-hosted means unlimited (ADR-0011 §10.3), but a hosted
		// deployment whose control.json lost its plans block would run
		// unlimited too: say so at every start.
		slog.Warn(NoPlansWarning)
	}
	if cfg.Sharing.Enabled && !cfg.AppSharing() {
		// ADR-0013 §7.1: a shared app would run same-site with the guest's
		// dashboard, so this deployment shares terminals only.
		slog.Info("cp: sharing apps is off: the resource frames are on the dashboard's site (put origin_suffix on another registrable domain to turn it on)",
			"public_origin", cfg.PublicOrigin, "origin_suffix", cfg.OriginSuffix)
	}
	if cfg.OwnTabsEnabled && !cfg.OwnTabs() {
		// ADR-0014 §11: a tab shell would sit same-site with the dashboard's
		// session, and gain nothing there.
		slog.Info("cp: own tabs are off: the resource frames are on the dashboard's site (put origin_suffix on another registrable domain to turn them on)",
			"public_origin", cfg.PublicOrigin, "origin_suffix", cfg.OriginSuffix)
	}
	ledger, err := relay.New(ctx, relay.Options{Metered: cfg.TURN.Allowance > 0, Entitlements: ents,
		Secret: cfg.TURN.Secret, DB: db, Now: now})
	if err != nil {
		db.Close()
		return nil, err
	}
	intake := reports.New(reports.Options{DB: db, Now: now, AbuseContact: cfg.AbuseContact,
		GrantExists: reportableShare(cfg, db, now)})
	// auth is built after the hub (its revocation listener is the hub's);
	// the hub reads the re-authentication rule through this.
	var a *auth.Service
	hub := live.New(live.Options{Config: cfg, DB: db, Authz: az, Signer: signer, Now: now, Timing: o.Timing,
		TURN: turn.New(turn.Config{URLs: cfg.TURN.URLs, Secret: cfg.TURN.Secret, TTL: cfg.TURN.TTL}, now), Relay: ledger,
		Entitlements: ents, Reports: intake, StepUpFresh: func(s store.Session) bool { return a.StepUpFresh(s) },
		SessionPrincipal: func(ctx context.Context, sid, user string) (auth.Principal, error) {
			return a.SessionPrincipal(ctx, sid, user)
		}})
	// Revocation fans out to the live side first, then to the caller's
	// listener; neither blocks on a socket.
	listener := func(ctx context.Context, s store.Session) {
		hub.SessionRevoked(ctx, s)
		if o.OnSessionRevoked != nil {
			o.OnSessionRevoked(ctx, s)
		}
	}
	a = auth.New(auth.Options{
		Config: cfg, DB: db, HTTPClient: o.HTTPClient, ProviderTimeout: o.ProviderTimeout, Now: now, OnSessionRevoked: listener,
		LatestEngineVersion: LatestEngineVersion(o.Version),
	})
	eo := o.Enroll
	eo.OnMachineChanged = hub.MachineChanged
	c := &Core{
		Config: cfg, DB: db, Auth: a, Authz: az, Signer: signer,
		Enroll:       enroll.New(cfg, db, az, a, signer, now, eo),
		Hub:          hub,
		Relay:        ledger,
		Entitlements: ents,
		Reports:      intake,
		Workspace:    workspace.New(db, now),
		Serve:        srv,
		now:          now,
		mux:          http.NewServeMux(),
	}
	c.routes()
	hub.Mount(c)
	slog.Info("cp: control core ready", "origin", cfg.PublicOrigin, "kid", signer.KID(),
		"issuers", len(cfg.Issuers))
	return c, nil
}

// reportableShare is the report intake's grant check with sharing on: the
// share exists and the reporter is its owner, its grantee, the invitee it
// is addressed to by a verified email at an email-trusted issuer, or one
// holding its unspent, unexpired link (linkHash) who could accept with it
// (store.DB.ShareReportable). nil with sharing off.
func reportableShare(cfg *config.Config, db *store.DB, now func() time.Time) reports.GrantCheck {
	if !cfg.Sharing.Enabled {
		return nil
	}
	return func(ctx context.Context, grantID, reporter string, linkHash []byte) (bool, error) {
		if reporter == "" {
			return false, nil
		}
		u, err := db.UserByID(ctx, reporter)
		if errors.Is(err, store.ErrNotFound) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		return db.ShareReportable(ctx, grantID, reporter, cfg.TrustedEmail(u.Issuer, u.Email, u.EmailVerified), linkHash, now())
	}
}

// Close ends the live sockets and closes the database.
func (c *Core) Close() error {
	c.Hub.Close()
	return c.DB.Close()
}

// NoPlansWarning is logged at start when control.json has no plans block:
// sharing and publishing are then not limited (ADR-0011 §10.3). A
// deployment that enables sharing must have one.
const NoPlansWarning = "cp: no plans block in the configuration: sharing and publishing are not limited (ADR-0011 §10.3)"

// SweepInterval is how often Run ends expired sessions.
const SweepInterval = time.Minute

// ReportPruneInterval is how often Run deletes reports past their
// retention (store.ReportRetention, ADR-0011 §12.4): a year's limit has no
// use for a finer step.
const ReportPruneInterval = time.Hour

// PruneReports deletes the abuse reports older than store.ReportRetention
// (ADR-0011 §12.4) and returns how many went; Run calls it every
// ReportPruneInterval.
func (c *Core) PruneReports(ctx context.Context) (int64, error) {
	return c.DB.PruneReports(ctx, c.now().Add(-store.ReportRetention))
}

// Run ends expired and disabled users' sessions every SweepInterval, so
// that OnSessionRevoked hears of expiry too (ADR-0002 §10), and deletes
// abuse reports past their retention every ReportPruneInterval, until ctx
// ends.
func (c *Core) Run(ctx context.Context) {
	go c.Hub.Run(ctx)
	go c.Relay.Run(ctx)
	go c.Reports.Run(ctx)
	t := time.NewTicker(SweepInterval)
	defer t.Stop()
	var pruned time.Time
	for {
		if _, err := c.Auth.SweepSessions(ctx); err != nil && ctx.Err() == nil {
			slog.Error("cp: session sweep", "err", err)
		}
		if _, err := c.DB.PruneEnrollments(ctx, c.now()); err != nil && ctx.Err() == nil {
			slog.Error("cp: enrollment prune", "err", err)
		}
		if now := c.now(); pruned.IsZero() || now.Sub(pruned) >= ReportPruneInterval {
			if n, err := c.PruneReports(ctx); err != nil && ctx.Err() == nil {
				slog.Error("cp: report prune", "err", err)
			} else if err == nil {
				pruned = now
				if n > 0 {
					slog.Info("cp: reports past their retention deleted", "count", n)
				}
			}
			// Ended tab sessions are kept 30 days, so a tab loaded later
			// learns why (ADR-0014 §5.1).
			if _, err := c.DB.PruneTabs(ctx, now.Add(-store.TabRetention)); err != nil && ctx.Err() == nil {
				slog.Error("cp: tab session prune", "err", err)
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

func (c *Core) routes() {
	// Starting a sign-in or a step-up is a navigation this origin must have
	// made itself (review R5): a foreign page must not be able to send the
	// browser through the provider.
	c.mux.HandleFunc("GET /auth/login", func(w http.ResponseWriter, r *http.Request) {
		if c.ownNavigation(w, r) {
			c.Auth.Login(w, r)
		}
	})
	// The provider's redirect is cross-site by nature; state, the preauth
	// cookie and PKCE bind it instead.
	c.mux.HandleFunc("GET /auth/callback/{slug}", c.Auth.Callback)
	c.mux.HandleFunc("GET /auth/step-up", func(w http.ResponseWriter, r *http.Request) {
		if !c.ownNavigation(w, r) {
			return
		}
		if p, ok := c.session(w, r); ok {
			c.Auth.StepUp(w, r, p)
		}
	})
	// Sign-out needs the Origin rule but not a live session: it must
	// succeed (and clear the cookie) when the session is already gone.
	c.mux.HandleFunc("POST /auth/logout", func(w http.ResponseWriter, r *http.Request) {
		if c.browserChecks(w, r) && httpx.EmptyBody(w, r, "auth.logout.request") {
			c.Auth.Logout(w, r)
		}
	})

	// Sign out everywhere (ADR-0007 §3.4) needs a live session and the
	// Origin rule; the list of sign-ins is read-only.
	c.HandleCookie("POST /auth/logout-all", func(w http.ResponseWriter, r *http.Request, p auth.Principal) {
		if httpx.EmptyBody(w, r, "auth.logout_all.request") {
			c.Auth.LogoutAll(w, r, p)
		}
	})
	c.HandleCookie("GET /v1/sessions", c.Auth.Sessions)
	// Dismissing the machine-notices banner: a live session and the Origin
	// rule, as every cookie route that changes state.
	c.HandleCookie("POST /v1/notices/ack", c.Auth.AckNotices)
	c.HandleCookie("GET /v1/me", c.Auth.Me)
	// The workspace, one document per user (docs/design/dashboard-workspace.md
	// §4): a live session for both; PUT also under the Origin rule.
	c.HandleCookie("GET /v1/workspace", c.Workspace.Get)
	c.HandleCookie("PUT /v1/workspace", c.Workspace.Put)
	c.mux.HandleFunc("GET /__lem/clear-cookies", c.clearCookiesPage)
	c.mux.HandleFunc("POST /__lem/clear-cookies", c.clearCookies)
	c.HandleCookie("POST /v1/enrollments/lookup", c.Enroll.Lookup)
	c.HandleCookie("POST /v1/enrollments/approve", c.Enroll.Approve)

	c.HandleEngine("POST /v1/enrollments", c.Enroll.Start)
	c.HandleEngine("POST /v1/enrollments/exchange", c.Enroll.Exchange)
	c.HandleEngine("POST /v1/enrollments/confirm", c.Enroll.Confirm)

	// The engine's endpoint before v0.1.4 (ADR-0002 §7.1): an engine still
	// on v0.1.3 is told it is gone, not that nothing is there. A plain
	// handler: no upgrade, no authentication, no audit row, any method.
	// Delete after v0.2, with the installer's legacy.go.
	c.mux.HandleFunc(retiredEnginePath, retiredEngine)

	// Anything else under an API prefix, a wrong method included, gets the
	// problem body rather than the mux's plain-text 404 (review
	// control-live 1, N4). More specific patterns win over these.
	for _, prefix := range []string{"/auth/", "/v1/", "/__lem/"} {
		c.mux.HandleFunc(prefix, func(w http.ResponseWriter, _ *http.Request) { httpx.NotFound(w) })
	}
}

// retiredEnginePath is the engine's control endpoint before v0.1.4, when
// Lem Engine was called the agent.
const retiredEnginePath = "/v1/agent/control"

// retiredEngine answers 410 Gone with one line a person reading the
// engine's log or a curl can act on.
func retiredEngine(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusGone)
	_, _ = w.Write([]byte("Lem Engine's control endpoint is /v1/engine/control since v0.1.4: run the Lem installer on this machine to upgrade it\n"))
}

// HealthPath answers 200 "ok" on any host and reveals nothing else.
const HealthPath = "/healthz"

// ServeHTTP routes by Host first (ADR-0003 §8.4): the public host gets the
// API and the dashboard; a host matching the label regex under the suffix
// gets the resource-frame runtime for its role; anything else the refusal
// page. Nothing is derived from the first dot.
func (c *Core) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == HealthPath && (r.Method == http.MethodGet || r.Method == http.MethodHead) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write([]byte("ok\n"))
		return
	}
	if AdminPath(r.URL.Path) {
		// The admin dashboard is served on its own socket only (ADR-0012
		// §2.4): here, on every host, its paths are not found, before the
		// dashboard's fallback could answer them with its page.
		w.Header().Set("Cache-Control", "no-store")
		httpx.NotFound(w)
		return
	}
	switch {
	case strings.EqualFold(r.Host, c.Config.PublicHost()):
		if apiPath(r.URL.Path) {
			apiHeaders(w.Header())
			c.mux.ServeHTTP(w, r)
			return
		}
		c.Serve.Dashboard(w, r)
	case c.labelHost(r.Host):
		// No label host has a Lem cookie (ADR-0003 §8.3; ADR-0014 §4.3):
		// none is read there, whatever an edge passes.
		r.Header.Del("Cookie")
		if f := c.labelRequest.Load(); f != nil {
			(*f)(r)
		}
		if prefix := strings.ToLower(r.Host[:1]); prefix == protocol.TabPrefix {
			c.serveTab(w, r)
		} else {
			c.Serve.Label(w, r, prefix)
		}
	default:
		serve.Refusal(w)
	}
}

// apiHeaders are every API answer's headers, on the public host and the
// t hosts' tab API.
func apiHeaders(h http.Header) {
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Referrer-Policy", "no-referrer")
}

// serveTab serves a t host (ADR-0014 §3.2): the tab shell's document to a
// top-level navigation on any path, the tab API and the shell's own files
// under /__lem/tab/, and the refusal page for anything else (another
// method, a frame, a worker, /__bb/, the runtime). With own tabs off, or
// frames same-site with the dashboard (§11), a t host is as any unknown
// host: the API paths are not_found and everything else the refusal page.
func (c *Core) serveTab(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Path
	if !c.Config.OwnTabs() {
		if strings.HasPrefix(p, live.TabPathPrefix) && r.Header.Get("Sec-Fetch-Dest") != "document" {
			apiHeaders(w.Header())
			httpx.NotFound(w)
			return
		}
		serve.Refusal(w)
		return
	}
	get := r.Method == http.MethodGet || r.Method == http.MethodHead
	switch {
	case get && r.Header.Get("Sec-Fetch-Dest") == "document" && r.Header.Get("Sec-Fetch-Mode") == "navigate" &&
		r.Header.Get("Service-Worker") == "":
		host := strings.ToLower(r.Host)
		if i := strings.LastIndexByte(host, ':'); i >= 0 {
			host = host[:i]
		}
		c.Serve.TabShell(w, r, c.Hub.TabOrigin(host), c.Hub.TabFrameHost(r.Context(), host))
	case live.IsTabAPI(p):
		apiHeaders(w.Header())
		c.Hub.ServeTab(w, r)
	case get && strings.HasPrefix(p, live.TabPathPrefix) && r.Header.Get("Service-Worker") == "":
		c.Serve.TabFile(w, r, strings.TrimPrefix(p, live.TabPathPrefix))
	default:
		serve.Refusal(w)
	}
}

// AdminPath reports a path of the admin dashboard's (/admin, /admin/...),
// which the public listener never serves (ADR-0012 §2.4).
func AdminPath(p string) bool { return p == "/admin" || strings.HasPrefix(p, "/admin/") }

func apiPath(p string) bool {
	return strings.HasPrefix(p, "/auth/") || strings.HasPrefix(p, "/v1/") || strings.HasPrefix(p, "/__lem/")
}

// labelHost applies ADR-0003 §3's Host regex, and requires the configured
// origin port (none for 443).
func (c *Core) labelHost(host string) bool {
	if !protocol.IsOriginHost(host, c.Config.OriginSuffix) {
		return false
	}
	port := ""
	if i := strings.LastIndexByte(host, ':'); i >= 0 {
		port = host[i+1:]
	}
	if c.Config.OriginPort == 0 {
		return port == "" || port == "443"
	}
	return port == strconv.Itoa(c.Config.OriginPort)
}

// clearCookiesPage is the confirm page of ADR-0003 §8.1's cookie recovery
// (App. B): a GET changes nothing.
func (c *Core) clearCookiesPage(w http.ResponseWriter, _ *http.Request) {
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Content-Security-Policy", "default-src 'none'; form-action 'self'; frame-ancestors 'none'")
	_, _ = w.Write([]byte(`<!doctype html><meta charset="utf-8"><title>Clear cookies</title>` +
		`<p>If pages on this site fail to load, clearing this site's cookies signs you out and may fix it.</p>` +
		`<form method="post" action="/__lem/clear-cookies"><button>Clear cookies</button></form>` + "\n"))
}

// clearCookies answers the confirm page's POST, under the exact-Origin
// rule, with Clear-Site-Data: only this POST clears, so a cross-site
// navigation cannot sign anyone out.
func (c *Core) clearCookies(w http.ResponseWriter, r *http.Request) {
	if !c.browserChecks(w, r) {
		return
	}
	w.Header().Set("Clear-Site-Data", `"cookies"`)
	w.WriteHeader(http.StatusNoContent)
}

// HandleCookie registers a cookie-authenticated route. The next task's
// POST /v1/connections and signaling upgrade go through it too: a request
// carrying Upgrade: websocket needs the exact Origin whatever its method.
//
// Every such request also names the user its page was built for (the
// Lem-User header; for a WebSocket upgrade, whose headers a browser cannot
// set, the user query parameter), and is refused unless that is the
// session's user: the cookie is the browser's, shared by every tab, and a
// page built for one user must never act or read as another who signed in
// since in another tab (ADR-0003 implementation notes §H). The one route
// exempt is GET /v1/me, from which the page learns its user.
func (c *Core) HandleCookie(pattern string, h CookieHandler) {
	_, exempt := unboundRoutes[pattern]
	c.mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
		if !c.browserChecks(w, r) {
			return
		}
		p, ok := c.session(w, r)
		if !ok || (!exempt && !c.pageUserIs(w, r, p.User.ID)) {
			return
		}
		h(w, r, p)
	})
}

// UserHeader names the user a dashboard request's page was built for.
const UserHeader = "Lem-User"

// unboundRoutes are the cookie routes a page calls before it knows its
// user: GET /v1/me alone, which says who the user is and changes nothing.
var unboundRoutes = map[string]struct{}{"GET /v1/me": {}}

// pageUserIs reports whether the request names user as its page's user.
// Otherwise it answers: a request naming no user (one Lem-User header, or
// one user parameter on an upgrade, not empty) is a bad request, from a
// page older than the rule; one naming another user is user_mismatch. An
// upgrade is answered on the socket, whose close code a page can read
// (an HTTP status before the upgrade it cannot): 4002 and 4003.
func (c *Core) pageUserIs(w http.ResponseWriter, r *http.Request, user string) bool {
	vs := r.Header.Values(UserHeader)
	if httpx.IsUpgrade(r) {
		vs = r.URL.Query()["user"]
	}
	named := len(vs) == 1 && vs[0] != ""
	if named && vs[0] == user {
		return true
	}
	switch {
	case httpx.IsUpgrade(r) && named:
		c.closeUpgrade(w, r, wire.SignalingUserMismatch, "not this user")
	case httpx.IsUpgrade(r):
		c.closeUpgrade(w, r, wire.SignalingProtocol, "no user")
	case named:
		httpx.Problem(w, "user_mismatch")
	default:
		httpx.Problem(w, "bad_request")
	}
	return false
}

// closeUpgrade completes a WebSocket handshake (under the exact-Origin
// rule, already applied) only to close it at once with code.
func (c *Core) closeUpgrade(w http.ResponseWriter, r *http.Request, code int, reason string) {
	up := websocket.Upgrader{CheckOrigin: c.OriginAllowed}
	ws, err := up.Upgrade(w, r, nil)
	if err != nil {
		return // the upgrader answered
	}
	_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(time.Second))
	_ = ws.Close()
}

// HandleEngine registers an engine route: no cookie, no Origin rule.
func (c *Core) HandleEngine(pattern string, h http.HandlerFunc) {
	c.mux.HandleFunc(pattern, h)
}

// browserChecks applies the Sec-Fetch-Site and Origin rules.
func (c *Core) browserChecks(w http.ResponseWriter, r *http.Request) bool {
	switch r.Header.Get("Sec-Fetch-Site") {
	case "", "same-origin", "none":
	default:
		httpx.Problem(w, "forbidden_origin")
		return false
	}
	// ADR-0002 §4: every cookie-authenticated non-GET request and every
	// WebSocket upgrade carries the exact Origin. An upgrade is a GET, and
	// a missing Sec-Fetch-Site must not be what lets one through (R4).
	if (httpx.IsUpgrade(r) || (r.Method != http.MethodGet && r.Method != http.MethodHead)) && !c.OriginAllowed(r) {
		httpx.Problem(w, "forbidden_origin")
		return false
	}
	return true
}

// ownNavigation lets a sign-in or step-up start only from a navigation the
// user made on this origin: Sec-Fetch-Site same-origin or none (typed,
// bookmarked). Without Fetch Metadata it needs an Origin or Referer of this
// origin, and fails closed otherwise. Anything else gets a page whose one
// link restarts the flow from this origin, so a user who followed a
// foreign link loses nothing but a click.
func (c *Core) ownNavigation(w http.ResponseWriter, r *http.Request) bool {
	// The browser floor is where this is enforced: every browser with
	// WebCrypto Ed25519 (ADR-0002 Q4) sends Fetch Metadata, so a request
	// without it is refused, fail closed (review 2, N1). Such a client
	// cannot start a sign-in at all; the page below says so.
	switch r.Header.Get("Sec-Fetch-Site") {
	case "same-origin", "none":
		return true
	}
	q := url.Values{"return_to": {auth.SafeReturnTo(r.URL.Query().Get("return_to"))}}
	if iss := r.URL.Query().Get("issuer"); iss != "" {
		if _, known := c.Config.Issuer(iss); known {
			q.Set("issuer", iss)
		}
	}
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
	w.WriteHeader(http.StatusForbidden)
	fmt.Fprintf(w, `<!doctype html><meta charset="utf-8"><title>Sign in</title>`+
		`<p>Another site sent you here. <a href="%s">Continue to sign in</a></p>`+
		`<p>If this page comes back, your browser is too old for Lem: it does not send Fetch Metadata.</p>`+"\n",
		html.EscapeString(r.URL.Path+"?"+q.Encode()))
	return false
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
		httpx.Problem(w, "unauthenticated")
		return auth.Principal{}, false
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return auth.Principal{}, false
	}
	return p, true
}

// stagingMeta is index.html's lem-staging value: what a staging deployment
// runs (config.Staging, serve.StagingMeta), "" in production.
func stagingMeta(cfg *config.Config, started time.Time) string {
	if cfg.Staging == nil {
		return ""
	}
	return serve.StagingMeta(cfg.Staging.Commit, cfg.Staging.Image, started)
}
