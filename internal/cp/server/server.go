// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Cookie routes refuse same-site and cross-site Sec-Fetch-Site and require an exact
// Origin on non-GET/HEAD; engine routes are never cookie-authenticated.
package server

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/authz"
	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/enroll"
	"github.com/lem-app/lem/internal/cp/entitlements"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/link"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/cp/relay"
	"github.com/lem-app/lem/internal/cp/reports"
	"github.com/lem-app/lem/internal/cp/sealed"
	"github.com/lem-app/lem/internal/cp/serve"
	"github.com/lem-app/lem/internal/cp/signing"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/cp/workspace"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

type CookieHandler = func(w http.ResponseWriter, r *http.Request, p auth.Principal)

type Core struct {
	Config       *config.Config
	DB           *store.DB
	Auth         *auth.Service
	Authz        authz.Authorizer
	Signer       signing.Service
	Enroll       *enroll.Handlers
	Link         *link.Handlers
	Hub          *live.Hub
	Relay        *relay.Ledger
	Serve        *serve.Server
	Entitlements *entitlements.Lookup
	Reports      *reports.Intake
	Workspace    *workspace.Service
	Sealed       *sealed.Service

	now          func() time.Time
	mux          *http.ServeMux
	labelRequest atomic.Pointer[func(*http.Request)]
}

type Options struct {
	HTTPClient       *http.Client
	ProviderTimeout  time.Duration
	Now              func() time.Time
	OnSessionRevoked auth.RevocationListener
	Enroll           enroll.Options
	Timing           *live.Timing
	Version          string
}

var releaseVersion = regexp.MustCompile(`^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$`)

func LatestEngineVersion(version string) string {
	if !releaseVersion.MatchString(version) {
		return ""
	}
	return "v" + version
}

func Open(ctx context.Context, cfg *config.Config, o Options) (*Core, error) {
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	// config cannot import the entitlements, so the plans block is checked here;
	// one it cannot apply stops the start.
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
		providers = append(providers, serve.Provider{Slug: iss.Slug, Name: iss.DisplayName, Mark: iss.Mark()})
	}
	srv, err := serve.New(serve.Options{PublicOrigin: cfg.PublicOrigin, Suffix: cfg.OriginSuffix, Port: cfg.OriginPort,
		DashboardDir: cfg.DashboardDir, RuntimeDir: cfg.RuntimeDir, Providers: providers,
		// Off unless turned on and the frames are cross-site with the dashboard.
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
		// A hosted deployment that lost its plans block would run unlimited: say so at
		// every start.
		slog.Warn(NoPlansWarning)
	}
	if cfg.Sharing.Enabled && !cfg.AppSharing() {
		// A shared app would run same-site with the guest's dashboard.
		slog.Info("cp: sharing apps is off: the resource frames are on the dashboard's site (put origin_suffix on another registrable domain to turn it on)",
			"public_origin", cfg.PublicOrigin, "origin_suffix", cfg.OriginSuffix)
	}
	if cfg.OwnTabsEnabled && !cfg.OwnTabs() {
		// A tab shell would sit same-site with the dashboard's session.
		slog.Info("cp: own tabs are off: the resource frames are on the dashboard's site (put origin_suffix on another registrable domain to turn them on)",
			"public_origin", cfg.PublicOrigin, "origin_suffix", cfg.OriginSuffix)
	}
	if cfg.LockEnabled && !cfg.Lock() {
		// An app's page could use a passkey made for the dashboard.
		slog.Info("cp: Lock is off: the resource frames are on the dashboard's host or below it (put origin_suffix elsewhere to turn it on)",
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
	// auth is built after the hub (its revocation listener is the hub's).
	var a *auth.Service
	engineRelease := EngineRelease(cfg, o.Version)
	hub := live.New(live.Options{Config: cfg, DB: db, Authz: az, Signer: signer, Now: now, Timing: o.Timing,
		TURN: turn.New(turn.Config{URLs: cfg.TURN.URLs, Secret: cfg.TURN.Secret, TTL: cfg.TURN.TTL}, now), Relay: ledger,
		Entitlements: ents, Reports: intake, StepUpFresh: func(s store.Session) bool { return a.StepUpFresh(s) },
		SessionPrincipal: func(ctx context.Context, sid, user string) (auth.Principal, error) {
			return a.SessionPrincipal(ctx, sid, user)
		},
		EngineRelease: func() string { return strings.TrimPrefix(engineRelease(), "v") }})
	// Neither listener blocks on a socket.
	listener := func(ctx context.Context, s store.Session) {
		hub.SessionRevoked(ctx, s)
		if o.OnSessionRevoked != nil {
			o.OnSessionRevoked(ctx, s)
		}
	}
	a = auth.New(auth.Options{
		Config: cfg, DB: db, HTTPClient: o.HTTPClient, ProviderTimeout: o.ProviderTimeout, Now: now, OnSessionRevoked: listener,
		OnTabsEnded:         hub.TabsEnded,
		LatestEngineVersion: engineRelease, AgentView: ents.AgentView, ScreenHalf: signer.ScreenHalf, Fonts: srv.Fonts(),
	})
	links := link.New(now, cfg.TrustProxyHeaders, func(p auth.Principal) bool { return a.StepUpFresh(p.Session) },
		func(p auth.Principal) bool { return auth.VouchedFor(p.Session) })
	o.Enroll.OnEnrolled = hub.MachineAdded
	c := &Core{
		Config: cfg, DB: db, Auth: a, Authz: az, Signer: signer,
		Enroll:       enroll.New(cfg, db, az, a, signer, links, now, o.Enroll),
		Link:         links,
		Hub:          hub,
		Relay:        ledger,
		Entitlements: ents,
		Reports:      intake,
		Workspace:    workspace.New(db, now),
		Sealed:       sealed.New(db, now),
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

func (c *Core) Close() error {
	c.Hub.Close()
	return c.DB.Close()
}

const NoPlansWarning = "cp: no plans block in the configuration: sharing and publishing are not limited"

const SweepInterval = time.Minute

const ReportPruneInterval = time.Hour

func (c *Core) PruneReports(ctx context.Context) (int64, error) {
	return c.DB.PruneReports(ctx, c.now().Add(-store.ReportRetention))
}

// The sweep revokes expired sessions so that OnSessionRevoked hears of expiry too.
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
			// Ended tab sessions are kept 30 days, so a tab loaded later learns why.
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
	// A foreign page must not be able to send the browser through the provider.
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
		if p, ok := c.pageSession(w, r); ok {
			c.Auth.StepUp(w, r, p)
		}
	})
	// Connecting a provider is a navigation from the dashboard only, like a step-up: a foreign
	// page must not send a signed-in browser through a provider to attach its account.
	c.mux.HandleFunc("GET /auth/link", func(w http.ResponseWriter, r *http.Request) {
		if !c.ownNavigation(w, r) {
			return
		}
		if p, ok := c.pageSession(w, r); ok {
			c.Auth.Link(w, r, p)
		}
	})
	// Sign-out needs the Origin rule but not a live session: it must
	// succeed (and clear the cookie) when the session is already gone.
	c.mux.HandleFunc("POST /auth/logout", func(w http.ResponseWriter, r *http.Request) {
		if c.browserChecks(w, r) && httpx.EmptyBody(w, r, "auth.logout.request") {
			c.Auth.Logout(w, r)
		}
	})

	c.HandleCookie("POST /auth/logout-all", func(w http.ResponseWriter, r *http.Request, p auth.Principal) {
		if httpx.EmptyBody(w, r, "auth.logout_all.request") {
			c.Auth.LogoutAll(w, r, p)
		}
	})
	c.HandleCookie("POST /auth/logout-others", func(w http.ResponseWriter, r *http.Request, p auth.Principal) {
		if httpx.EmptyBody(w, r, "auth.logout_others.request") {
			c.Auth.LogoutOthers(w, r, p)
		}
	})
	c.HandleCookie("GET /v1/sessions", c.Auth.Sessions)
	c.HandleCookie("POST /v1/session/trust", func(w http.ResponseWriter, r *http.Request, p auth.Principal) {
		if httpx.EmptyBody(w, r, "session.trust.request") {
			c.Auth.Trust(w, r, p)
		}
	})
	c.HandleCookie("POST /v1/session/untrust", func(w http.ResponseWriter, r *http.Request, p auth.Principal) {
		if httpx.EmptyBody(w, r, "session.untrust.request") {
			c.Auth.Untrust(w, r, p)
		}
	})
	c.HandleCookie("POST /v1/identities/{provider}/disconnect", func(w http.ResponseWriter, r *http.Request, p auth.Principal) {
		if httpx.EmptyBody(w, r, "identity.disconnect.request") {
			c.Auth.Disconnect(w, r, p)
		}
	})
	c.HandleCookie("POST /v1/notices/ack", c.Auth.AckNotices)
	c.HandleCookie("GET /v1/me", c.Auth.Me)
	c.HandleCookie("GET /v1/workspace", c.Workspace.Get)
	c.HandleCookie("PUT /v1/workspace", c.Workspace.Put)
	c.HandleCookie("GET /v1/sealed", c.Sealed.Get)
	c.HandleCookie("PUT /v1/sealed", c.Sealed.Put)
	c.HandleCookie("GET /v1/sealed/replaced/{generation}", c.Sealed.GetReplaced)
	c.HandleCookie("POST /v1/sealed/replaced/{generation}/discard", c.Sealed.DiscardReplaced)
	c.mux.HandleFunc("GET /__lem/clear-cookies", c.clearCookiesPage)
	c.mux.HandleFunc("POST /__lem/clear-cookies", c.clearCookies)
	c.HandleEngine("POST /v1/enrollments", c.Enroll.Start)
	c.HandleEngine("POST /v1/enrollments/reply", c.Enroll.Reply)
	c.HandleEngine("POST /v1/enrollments/confirm", c.Enroll.Confirm)
	c.HandleCookie("POST /v1/links/{rid}/claim", c.Link.Claim)

	c.HandleCookie("POST /v1/links", c.Link.Open)
	c.HandleCookie("GET /v1/links/{rid}", c.Link.HelloFor)
	c.HandleCookie("POST /v1/links/{rid}/reply", c.Link.Reply)

	for _, prefix := range []string{"/auth/", "/v1/", "/__lem/"} {
		c.mux.HandleFunc(prefix, func(w http.ResponseWriter, _ *http.Request) { httpx.NotFound(w) })
	}
}

const HealthPath = "/healthz"

// StagingRunsPath serves staging's record of the builds it ran, the file its deploy script
// writes. Production has none, and answers not found rather than the dashboard's page.
const StagingRunsPath = "/staging-runs"

func (c *Core) stagingRuns(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	if c.Config.Staging == nil || c.Config.Staging.Runs == "" {
		httpx.NotFound(w)
		return
	}
	b, err := readCapped(c.Config.Staging.Runs, 1<<20)
	if err != nil {
		httpx.NotFound(w)
		return
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	_, _ = w.Write(b)
}

func readCapped(path string, n int64) ([]byte, error) {
	// O_NONBLOCK: opening a FIFO would wait for its writer.
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if fi, err := f.Stat(); err != nil || !fi.Mode().IsRegular() {
		return nil, fmt.Errorf("%s is not a regular file", path)
	}
	return io.ReadAll(io.LimitReader(f, n))
}

// Nothing is derived from the first dot of the Host.
func (c *Core) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// A label host's paths are its app's, these two as any other.
	label := c.labelHost(r.Host)
	if !label && r.URL.Path == HealthPath && (r.Method == http.MethodGet || r.Method == http.MethodHead) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write([]byte("ok\n"))
		return
	}
	if r.URL.Path == StagingRunsPath && (r.Method == http.MethodGet || r.Method == http.MethodHead) &&
		strings.EqualFold(r.Host, c.Config.PublicHost()) {
		c.stagingRuns(w)
		return
	}
	if r.URL.Path == serve.ManifestPath && (r.Method == http.MethodGet || r.Method == http.MethodHead) &&
		strings.EqualFold(r.Host, c.Config.PublicHost()) {
		c.Serve.Manifest(w, r)
		return
	}
	if !label && AdminPath(r.URL.Path) {
		// The admin dashboard is served on its own socket only; here its paths are not
		// found, before the dashboard's fallback could answer them with its page.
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
		if id, ok := strings.CutPrefix(r.URL.Path, serve.InvitationPrefix); ok && !strings.Contains(id, "/") {
			sentence := ""
			if r.Method == http.MethodGet || r.Method == http.MethodHead {
				sentence = c.Hub.InvitationPreview(r, id)
			}
			c.Serve.Invitation(w, r, sentence)
			return
		}
		c.Serve.Dashboard(w, r)
	case label:
		// No label host has a Lem cookie: none is read there, whatever an edge passes.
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

func apiHeaders(h http.Header) {
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Referrer-Policy", "no-referrer")
}

// With own tabs off, or frames same-site with the dashboard, a t host is as any
// unknown host.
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

func AdminPath(p string) bool { return p == "/admin" || strings.HasPrefix(p, "/admin/") }

func apiPath(p string) bool {
	return strings.HasPrefix(p, "/auth/") || strings.HasPrefix(p, "/v1/") || strings.HasPrefix(p, "/__lem/")
}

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

func (c *Core) clearCookiesPage(w http.ResponseWriter, _ *http.Request) {
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Content-Security-Policy", "default-src 'none'; form-action 'self'; frame-ancestors 'none'")
	_, _ = w.Write([]byte(`<!doctype html><meta charset="utf-8"><title>Clear cookies</title>` +
		`<p>If pages on this site fail to load, clearing this site's cookies signs you out and may fix it.</p>` +
		`<form method="post" action="/__lem/clear-cookies"><button>Clear cookies</button></form>` + "\n"))
}

// Only this POST clears, so a cross-site navigation cannot sign anyone out.
func (c *Core) clearCookies(w http.ResponseWriter, r *http.Request) {
	if !c.browserChecks(w, r) {
		return
	}
	w.Header().Set("Clear-Site-Data", `"cookies"`)
	w.WriteHeader(http.StatusNoContent)
}

// The cookie is shared by every tab: a page built for one user must never act as
// another who signed in since. A WebSocket upgrade cannot set headers, so it names
// the user in a query parameter.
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

const UserHeader = "Lem-User"

var unboundRoutes = map[string]struct{}{"GET /v1/me": {}}

// An upgrade is answered on the socket, whose close code a page can read
// (an HTTP status before the upgrade it cannot).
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

func (c *Core) closeUpgrade(w http.ResponseWriter, r *http.Request, code int, reason string) {
	up := websocket.Upgrader{CheckOrigin: c.OriginAllowed}
	ws, err := up.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(time.Second))
	_ = ws.Close()
}

func (c *Core) HandleEngine(pattern string, h http.HandlerFunc) {
	c.mux.HandleFunc(pattern, h)
}

func (c *Core) browserChecks(w http.ResponseWriter, r *http.Request) bool {
	switch r.Header.Get("Sec-Fetch-Site") {
	case "", "same-origin", "none":
	default:
		httpx.Problem(w, "forbidden_origin")
		return false
	}
	// An upgrade is a GET, and a missing Sec-Fetch-Site must not be what lets one through.
	if (httpx.IsUpgrade(r) || (r.Method != http.MethodGet && r.Method != http.MethodHead)) && !c.OriginAllowed(r) {
		httpx.Problem(w, "forbidden_origin")
		return false
	}
	return true
}

func (c *Core) ownNavigation(w http.ResponseWriter, r *http.Request) bool {
	// Every browser with WebCrypto Ed25519 sends Fetch Metadata, so a request
	// without it is refused, fail closed.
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
	tooOld := "If this page keeps coming back, your browser is too old for Lem: it does not send Fetch Metadata."
	// No link that continues: connecting a provider starts only from Settings.
	if r.URL.Path == "/auth/link" {
		c.Auth.WritePage(w, auth.Page{Status: http.StatusForbidden, Title: "Nothing was connected",
			Body:    []string{"Another site sent you here to connect a sign-in provider. To connect one, open Settings.", tooOld},
			Primary: auth.Action{Label: "Open Settings", Href: "/settings/account"}})
		return false
	}
	c.Auth.WritePage(w, auth.Page{Status: http.StatusForbidden, Title: "Continue to Lem?",
		Body:    []string{"Another site sent you here to sign in. Continue only if you meant to.", tooOld},
		Primary: auth.Action{Label: "Continue to sign in", Href: r.URL.Path + "?" + q.Encode()}})
	return false
}

func (c *Core) OriginAllowed(r *http.Request) bool {
	o := r.Header.Values("Origin")
	return len(o) == 1 && o[0] == c.Config.PublicOrigin
}

// A session for a route a person navigates to: without one, a page that leads to sign-in.
func (c *Core) pageSession(w http.ResponseWriter, r *http.Request) (auth.Principal, bool) {
	p, err := c.Auth.Authenticate(r)
	if errors.Is(err, auth.ErrUnauthenticated) {
		c.Auth.ProblemOr(w, r, "unauthenticated", auth.Page{Title: "You’re signed out",
			Body: []string{"Sign in again to go on."}, Primary: auth.Action{Label: "Sign in", Href: "/"}})
		return auth.Principal{}, false
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return auth.Principal{}, false
	}
	return p, true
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

func stagingMeta(cfg *config.Config, started time.Time) string {
	if cfg.Staging == nil {
		return ""
	}
	return serve.StagingMeta(cfg.Staging.Commit, cfg.Staging.Image, started)
}
