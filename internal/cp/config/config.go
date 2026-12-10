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

// Package config is the control plane's one configuration struct
// (ADR-0002 §4, ADR-0003 §8.4), loaded from a JSON file named by
// LEM_CONFIG plus LEM_* environment variables. example.json beside this
// file is a complete example: Google and GitHub, both marked authoritative
// for email (ADR-0007 §3.1).
//
// An issuer is OIDC (kind "oidc", the default: Google, Microsoft, a
// self-hoster's IdP) or GitHub (kind "github": OAuth 2.0 through a GitHub
// App, not OIDC). A github issuer at https://github.com uses GitHub's own
// endpoints, fixed in code; endpoint overrides are accepted only with
// another issuer URL (a fake in tests, or a GitHub Enterprise Server), so
// no configuration can point github.com's identity at other endpoints.
//
// signup is required and has no default (ADR-0006 §7.2): "allowlist" admits
// only identities an operator allowed with `lem-control admin allow`; "open"
// admits anyone who can sign in at a configured issuer. The hosted service
// runs "allowlist".
//
// email_verified_trusted: mark an issuer only if its verified-email claim
// is the provider's own word about a mailbox it checked. Never mark a
// single-tenant Microsoft Entra issuer: its email claim is controlled by
// that tenant's administrators (ADR-0007 §3.1). Microsoft personal accounts
// send no email_verified at all. A GitHub address stays "verified" after
// its owner loses the mailbox; marking GitHub (as the example does) accepts
// that, including for engines' --expect-account matching.
//
// public_origin must be https (ADR-0002 §5 D2: it is cp_origin in every
// signed layout, and internal/protocol refuses anything else). ADR-0003
// §8.4's development profile, http://lem.localhost, therefore cannot run
// the core; use https://lem.localhost with a local CA instead, as the
// end-to-end harness does with lem.test.
//
// Nothing has a hard-coded domain or a default URL: every origin, issuer and
// path comes from the operator, so a self-hoster never silently depends on a
// Lem-hosted service. Loading fails closed: a missing required value, a
// malformed one, or one given in both the file and the environment with
// different values is an error, never a fallback.
package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"golang.org/x/net/publicsuffix"

	"github.com/lem-app/lem/internal/protocol"
)

// Default session lifetimes, ADR-0002 §4 and Q3 (provisional there).
const (
	DefaultSessionIdle     = 7 * 24 * time.Hour
	DefaultSessionAbsolute = 30 * 24 * time.Hour
	// DefaultReauthWindow is how recent a session's last sign-in or step-up
	// must be to approve or replace a machine (ADR-0007 §3.3, Q3: 10
	// minutes). It may be configured shorter, never longer (MinReauthWindow).
	DefaultReauthWindow = 10 * time.Minute
	MinReauthWindow     = time.Minute
	// MaxIssuers is the most sign-in providers configured; the dashboard
	// refuses a longer list (lib/config.ts).
	MaxIssuers = 16
)

// Environment variable names. EnvConfig names the JSON file; the others
// set one field each.
const (
	EnvConfig            = "LEM_CONFIG"
	EnvPublicOrigin      = "LEM_PUBLIC_ORIGIN"
	EnvOriginSuffix      = "LEM_ORIGIN_SUFFIX"
	EnvOriginPort        = "LEM_ORIGIN_PORT"
	EnvOriginSuffixOwned = "LEM_ORIGIN_SUFFIX_OWNED"
	EnvDatabasePath      = "LEM_DATABASE_PATH"
	EnvPermitKeyFile     = "LEM_PERMIT_KEY_FILE"
	EnvSessionIdle       = "LEM_SESSION_IDLE"
	EnvSessionAbsolute   = "LEM_SESSION_ABSOLUTE"
	EnvTrustProxyHeaders = "LEM_TRUST_PROXY_HEADERS"
	EnvListen            = "LEM_LISTEN"
	EnvLogLevel          = "LEM_LOG_LEVEL"
	EnvDashboardDir      = "LEM_DASHBOARD_DIR"
	EnvRuntimeDir        = "LEM_RUNTIME_DIR"
	EnvTURNSecret        = "LEM_TURN_SECRET"
	EnvSharingEnabled    = "LEM_SHARING_ENABLED"
	EnvOwnTabs           = "LEM_OWN_TABS"
	EnvPanes             = "LEM_PANES"
)

// scalarEnv lists the variables that, when any is set, switch the control
// plane on (Enabled).
var scalarEnv = []string{
	EnvConfig, EnvPublicOrigin, EnvOriginSuffix, EnvOriginPort, EnvOriginSuffixOwned, EnvDatabasePath,
	EnvPermitKeyFile, EnvSessionIdle, EnvSessionAbsolute, EnvTrustProxyHeaders,
	EnvListen, EnvLogLevel, EnvDashboardDir, EnvRuntimeDir, EnvTURNSecret, EnvSharingEnabled, EnvOwnTabs,
	EnvPanes,
}

// Config is everything ADR-0002 and ADR-0003 make configurable.
type Config struct {
	// PublicOrigin is cp_origin: the dashboard origin, the origin every
	// cookie-authenticated request's Origin header must equal, the permit
	// iss and the cp_origin of every signed layout (ADR-0002 §5).
	PublicOrigin string
	// OriginSuffix is the parent of the resource origins
	// (a<core>.<suffix>, r<core>.<suffix>; ADR-0003 §3).
	OriginSuffix string
	// OriginPort is the resource origins' explicit port, 0 for none.
	OriginPort int
	// OriginSuffixOwned (origin_suffix_owned) says that OriginSuffix,
	// when it is an entry of the public suffix list's private section, is
	// the operator's own listing (lemhosted.app, ADR-0013 Q4). Without it
	// such a suffix is refused: on a platform's entry (github.io) anyone
	// may register a label's name.
	OriginSuffixOwned bool
	// DatabasePath is the SQLite file.
	DatabasePath string
	// PermitKeyFile holds the permit-signing private key (PKCS#8 PEM,
	// mode 0600), outside the database (ADR-0002 §3, Q5).
	PermitKeyFile string
	// SessionIdle and SessionAbsolute bound a sign-in session.
	SessionIdle     time.Duration
	SessionAbsolute time.Duration
	// ReauthWindow is the re-authentication window (session.reauth_window):
	// DefaultReauthWindow unless set shorter. The harness shortens it so its
	// stale-session test does not wait 10 minutes.
	ReauthWindow time.Duration
	// TrustProxyHeaders makes X-Real-IP the client address for rate limits.
	// Enable only behind a proxy that overwrites it.
	TrustProxyHeaders bool
	// Listen is the address the HTTP server binds (behind the TLS
	// terminator). Default ":8082".
	Listen string
	// LogLevel is debug, info, warn or error. Default info.
	LogLevel string
	// DashboardDir is the dashboard's static build (web/dashboard), served
	// at the public origin; RuntimeDir is the resource-frame runtime
	// (internal/control/web), served on label hosts. Either may be empty:
	// that part is then not served.
	DashboardDir string
	RuntimeDir   string
	// TURN is the relay the control plane mints credentials for.
	TURN TURN
	// Issuers are the OIDC providers users can sign in with.
	Issuers []Issuer
	// SignUp is SignUpAllowlist or SignUpOpen: what a sign-in by an identity
	// that no allowlist entry matches gets (ADR-0006 §7.2). Required.
	SignUp string
	// Admin is the operator's read-only admin dashboard (ADR-0012): off
	// unless Admin.Socket is set.
	Admin Admin
	// Plans are the plans' limits (ADR-0011 §10.3): plan name → limit key →
	// value as written (a JSON whole number becomes its decimal text). Only
	// the shape is checked here; internal/cp/entitlements reads the keys
	// and values, and the control plane does not start on a block it
	// refuses (entitlements.CheckConfig). nil when the file has no "plans":
	// the deployment then enforces no sharing or publishing limit
	// ("self-hosted means unlimited", ADR-0011 §10.3). The relay allowance
	// is never here: it stays turn.allowance.
	Plans map[string]map[string]string
	// Sharing is sharing between Lem users (ADR-0010): off by default.
	// Off, the control plane offers engines no control version above 1,
	// so it never sends a share message, and every sharing route is
	// not_found; shares it already holds stay in the database.
	Sharing Sharing
	// OwnTabsEnabled is the deployment's switch for resources in their own
	// tab (ADR-0014; control.json's "own_tabs" block, LEM_OWN_TABS): off by
	// default. OwnTabs says whether they are on.
	OwnTabsEnabled bool
	// PanesEnabled is the deployment's switch for workspaces and panes
	// (ADR-0015 step 2; control.json's "panes" block, LEM_PANES): on, the
	// dashboard migrates the user's workspace document to version 2 and
	// writes version 2; off (the default), it keeps version 1 and refuses
	// a stored version 2. It only tells the dashboard (me.response's
	// panes): the control plane accepts and stores either version whatever
	// it says.
	PanesEnabled bool
	// AbuseContact is the deployment's abuse mailbox (ADR-0011 §12.3), an
	// email address: every refused report names it, so a reporter whose
	// report a limit turned away can still reach the operator. "" names
	// none.
	AbuseContact string
	// Staging marks a staging deployment (control.json's "staging" block,
	// which the bundle's lem-render writes when lem.env has LEM_STAGING=on;
	// docs/operations/staging.md): the dashboard says "Staging", and its
	// page names the commit and image it runs. Nil everywhere else.
	Staging *Staging
}

// Staging is control.json's "staging" block: what this staging deployment
// runs, each "" when unknown.
type Staging struct {
	// Commit is the full commit of main the image was built from.
	Commit string
	// Image is the image's registry digest (sha256:<64 hex>).
	Image string
}

var (
	stagingCommitRE = regexp.MustCompile(`^([0-9a-f]{40})?$`)
	stagingImageRE  = regexp.MustCompile(`^(sha256:[0-9a-f]{64})?$`)
)

// Sharing is control.json's "sharing" block (LEM_SHARING_ENABLED).
type Sharing struct {
	Enabled bool
}

// abuseContactRE is an email address, plainly: one @, no space or angle
// bracket, a dot in the domain.
var abuseContactRE = regexp.MustCompile(`^[^@\s<>"]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$`)

// Admin configures the admin dashboard's listener (ADR-0012 §2): a Unix
// socket on the host, never a TCP port, reached through an SSH forward.
type Admin struct {
	// Socket is the listener's path; "" turns the admin dashboard off.
	Socket string
	// UIDir is the admin UI's build (web/dashboard dist-admin); "" serves
	// the API alone.
	UIDir string
	// RelayBudget is the relay's monthly byte budget, for the pages'
	// projection only (the TURN host's byte stop); 0 when not set.
	RelayBudget int64
}

// MaxAdminSocketPath bounds admin.socket: sun_path holds 108 bytes on Linux
// and 104 on macOS, with its terminating NUL.
const MaxAdminSocketPath = 100

// Enabled reports whether the admin listener runs.
func (a Admin) Enabled() bool { return a.Socket != "" }

// PlanFree is the plan a plans block must hold, and the only one this
// release accepts (entitlements.KnownPlan).
const PlanFree = "free"

// Sign-up modes (ADR-0006 §7.2).
const (
	// SignUpAllowlist refuses every identity that no allowlist entry
	// matches: no user, no tenant, no session.
	SignUpAllowlist = "allowlist"
	// SignUpOpen admits any identity a configured issuer signs in.
	SignUpOpen = "open"
)

// TURN configures coturn's REST credentials (docs/operations/coturn.md and
// deploy/coturn/turnserver.conf: coturn runs with use-auth-secret and
// static-auth-secret set to Secret). TTL is configuration so that the
// integration run can measure coturn at credential expiry with a short one.
type TURN struct {
	URLs   []string      // stun:, turn: and turns: URLs handed to both ends
	Secret string        // shared with coturn; empty means no relay
	TTL    time.Duration // credential lifetime
	// Allowance is each user's relayed bytes per UTC month (ADR-0006
	// Appendix C), in and out at both ends; 0 means unlimited and no meter.
	// With one, the relay meter must run beside coturn, and TTL is at most
	// MaxMeteredTURNTTL.
	Allowance int64
	// SharedAllowance is each user's relayed bytes per UTC month for what
	// is shared with them (ADR-0015 §8.4), a pool apart from Allowance so
	// that a shared app cannot spend what the user's own machines need; 0
	// means the same as Allowance. It needs Allowance: without one nothing
	// is metered.
	SharedAllowance int64
}

// TURN credential lifetimes: ADR-0001 makes 24 h a defect; the harness
// caps it at 600 s. Under an allowance a credential outlives its user's
// last report by at most its TTL, and Lem never restarts ICE: ADR-0006
// Appendix C.1 caps it at 2 minutes.
const (
	DefaultTURNTTL    = 10 * time.Minute
	MaxTURNTTL        = time.Hour
	MaxMeteredTURNTTL = 2 * time.Minute
)

// ParseBytes reads a byte count: a decimal integer, optionally followed by
// MB or GB (powers of ten, as Lightsail and the ADR count transfer).
func ParseBytes(s string) (int64, error) {
	mult := int64(1)
	num := s
	switch {
	case strings.HasSuffix(s, "GB"):
		mult, num = 1_000_000_000, strings.TrimSuffix(s, "GB")
	case strings.HasSuffix(s, "MB"):
		mult, num = 1_000_000, strings.TrimSuffix(s, "MB")
	}
	n, err := strconv.ParseInt(num, 10, 64)
	if err != nil || n <= 0 || n > (1<<53)/mult {
		return 0, fmt.Errorf("%q is not a positive byte count (bytes, or a whole number of MB or GB)", s)
	}
	return n * mult, nil
}

// Issuer is one OIDC provider.
type Issuer struct {
	// Slug names the issuer in its own redirect path,
	// /auth/callback/<slug> (ADR-0002 §4: one redirect_uri per issuer).
	Slug string
	// URL is the issuer identifier, compared exactly with iss.
	URL          string
	ClientID     string
	ClientSecret string
	// EmailVerifiedTrusted marks the issuer as authoritative for email:
	// only then does the CP report an approver's email as verified to an
	// enrolling engine (ADR-0002 §6). There is no default, for any issuer.
	EmailVerifiedTrusted bool
	// DisplayName is shown on the sign-in choice; defaults to the slug.
	DisplayName string
	// Kind is KindOIDC (the default; "" means it too) or KindGitHub.
	Kind string
	// Endpoints overrides a github issuer's endpoints. Allowed only when URL
	// is not GitHubIssuer, and then required (see the package comment).
	Endpoints GitHubEndpoints
}

// Issuer kinds (ADR-0007 §3.1).
const (
	KindOIDC   = "oidc"
	KindGitHub = "github"
)

// GitHubIssuer is the issuer identifier of github.com sign-ins: the iss of
// their (iss, sub), where sub is the account's numeric id.
const GitHubIssuer = "https://github.com"

// GitHubEndpoints are where a github issuer's flow goes.
type GitHubEndpoints struct {
	AuthorizeURL string // the browser's authorization request
	TokenURL     string // the CP's code exchange
	APIURL       string // the REST API's base: /user, /user/emails, /applications/{client_id}/token
}

// gitHubDotCom are github.com's own endpoints, fixed in code.
var gitHubDotCom = GitHubEndpoints{
	AuthorizeURL: "https://github.com/login/oauth/authorize",
	TokenURL:     "https://github.com/login/oauth/access_token",
	APIURL:       "https://api.github.com",
}

// GitHub returns a github issuer's endpoints: github.com's own for
// GitHubIssuer, else the configured overrides.
func (i Issuer) GitHub() GitHubEndpoints {
	if i.URL == GitHubIssuer {
		return gitHubDotCom
	}
	return i.Endpoints
}

// RedirectURI is this issuer's callback URL.
func (c *Config) RedirectURI(slug string) string {
	return c.PublicOrigin + "/auth/callback/" + slug
}

// Issuer returns the issuer with this slug.
func (c *Config) Issuer(slug string) (Issuer, bool) {
	for _, iss := range c.Issuers {
		if iss.Slug == slug {
			return iss, true
		}
	}
	return Issuer{}, false
}

// TrustedEmail is a user's email as sharing compares it (ADR-0010 §5.3,
// ADR-0007 §3.1): lower-cased, and only when the issuer that signed the
// user in is marked email_verified_trusted and asserted the email
// verified; "" otherwise (no email, unverified, or an issuer not trusted
// for email), which matches no invitation.
func (c *Config) TrustedEmail(issuer, email string, verified bool) string {
	if !verified || len(email) < 3 {
		return ""
	}
	for _, iss := range c.Issuers {
		if iss.URL == issuer && iss.EmailVerifiedTrusted {
			return strings.ToLower(email)
		}
	}
	return ""
}

// PublicHost is the host[:port] of PublicOrigin.
func (c *Config) PublicHost() string {
	return strings.TrimPrefix(c.PublicOrigin, "https://")
}

// FramesCrossSite reports whether the resource frames (labels under
// OriginSuffix) are on another site than the dashboard (PublicOrigin)
// (ADR-0013 §7.1, ADR-0003 §8.2). It compares the dashboard host's
// registrable domain with a label host's, by the public suffix list
// embedded in golang.org/x/net/publicsuffix, and says cross-site only if
// they differ both under the whole list and under its ICANN section alone:
// a browser whose list lacks a private-section entry, or that dropped it,
// joins what the binary's list splits, so the private section may only ever
// make the answer same-site. It fails closed: anything it cannot place on a
// registrable domain, an IP-literal dashboard, localhost (or a name under
// it), a single label, a host that is itself a public suffix, says
// same-site (false).
func (c *Config) FramesCrossSite() bool {
	return CrossSite(c.PublicOrigin, c.OriginSuffix)
}

// AppSharing reports whether apps can be shared on this deployment
// (me.response's app_sharing): sharing between users is on, and the frames
// are cross-site with the dashboard (ADR-0013 §7.1). A same-site
// deployment shares terminals only: creating a share of an app, confirming
// or repinning one, and a guest's connection to one are the uniform
// not_found. The one gate the routes and me.response read; false for a nil
// config.
func (c *Config) AppSharing() bool {
	return c != nil && c.Sharing.Enabled && c.FramesCrossSite()
}

// OwnTabs reports whether resources can be opened in their own tab
// (ADR-0014, me.response's own_tab): the deployment turned them on, and its
// frames are cross-site with the dashboard (§11, the check app sharing
// uses). Off, POST /v1/tabs and every t host API route are the uniform
// not_found and a t host document gets the refusal page. A guest's tab
// needs sharing on besides, as a guest's connection does. False for a nil
// config.
func (c *Config) OwnTabs() bool {
	return c != nil && c.OwnTabsEnabled && c.FramesCrossSite()
}

// sampleLabel is a label's first DNS label (ADR-0003 §3: a or r, then 20
// of [a-z2-7]). The site of a frame is a label host's, not the suffix's: a
// suffix that is itself on the list (an operator's own listing) puts every
// label on its own site, under the suffix.
const sampleLabel = "aaaaaaaaaaaaaaaaaaaaa"

// CrossSite is FramesCrossSite for a dashboard origin (https://host[:port])
// and an origin suffix.
func CrossSite(publicOrigin, suffix string) bool {
	host := strings.TrimPrefix(publicOrigin, "https://")
	if host == publicOrigin || host == "" {
		return false
	}
	// A suffix Validate refuses (a single label, an ICANN public suffix)
	// is no layout at all.
	suffix = strings.ToLower(strings.TrimSuffix(suffix, "."))
	if !strings.Contains(suffix, ".") {
		return false
	}
	if ps, icann := publicsuffix.PublicSuffix(suffix); ps == suffix && icann {
		return false
	}
	if strings.HasPrefix(host, "[") {
		return false // an IPv6 literal
	}
	if i := strings.LastIndexByte(host, ':'); i >= 0 {
		host = host[:i]
	}
	label := sampleLabel + "." + suffix
	for _, icannOnly := range []bool{false, true} {
		d, ok := registrableDomain(host, icannOnly)
		if !ok {
			return false
		}
		s, ok := registrableDomain(label, icannOnly)
		if !ok || d == s {
			return false
		}
	}
	return true
}

// registrableDomain is a DNS name's eTLD+1, lower-cased, under the whole
// public suffix list or (icannOnly) under its ICANN section alone; false
// for an IP literal, localhost or a name under it, a single label, and a
// name that is itself a public suffix.
func registrableDomain(name string, icannOnly bool) (string, bool) {
	name = strings.ToLower(strings.TrimSuffix(name, "."))
	if name == "" || net.ParseIP(name) != nil || !strings.Contains(name, ".") {
		return "", false
	}
	if name == "localhost" || strings.HasSuffix(name, ".localhost") {
		return "", false
	}
	if !icannOnly {
		d, err := publicsuffix.EffectiveTLDPlusOne(name)
		if err != nil || d == "" {
			return "", false
		}
		return d, true
	}
	ps := icannSuffix(name)
	if ps == "" || ps == name || !strings.HasSuffix(name, "."+ps) {
		return "", false
	}
	rest := name[:len(name)-len(ps)-1]
	return rest[strings.LastIndexByte(rest, '.')+1:] + "." + ps, true
}

// icannSuffix is name's public suffix by the ICANN section alone: a
// private-section match is dropped, label by label, until what matches is an
// ICANN rule or the single-label default.
func icannSuffix(name string) string {
	ps, icann := publicsuffix.PublicSuffix(name)
	for !icann {
		i := strings.IndexByte(ps, '.')
		if i < 0 {
			break // the default rule: the last label
		}
		ps, icann = publicsuffix.PublicSuffix(ps[i+1:])
	}
	return ps
}

// ErrDisabled is returned by Load when no control-plane setting is present
// at all, so the binary runs the upstream signaling server alone.
var ErrDisabled = errors.New("config: no LEM_* control-plane setting present")

// Env reads one environment variable; os.LookupEnv in production.
type Env func(name string) (string, bool)

// Enabled reports whether any control-plane variable is set.
func Enabled(env Env) bool {
	for _, n := range scalarEnv {
		if _, ok := env(n); ok {
			return true
		}
	}
	return false
}

var secretEnvRE = regexp.MustCompile(`^LEM_OIDC_[A-Z0-9_]+_CLIENT_SECRET$`)

// Unrecognised returns the LEM_* names in environ (KEY=value entries)
// that are not control-plane settings, so that a misspelt setting is
// reported rather than silently leaving the core off or a default in use.
func Unrecognised(environ []string) []string {
	known := map[string]bool{}
	for _, n := range scalarEnv {
		known[n] = true
	}
	var out []string
	for _, kv := range environ {
		name, _, _ := strings.Cut(kv, "=")
		if strings.HasPrefix(name, "LEM_") && !known[name] && !secretEnvRE.MatchString(name) {
			out = append(out, name)
		}
	}
	return out
}

// FromOS loads the configuration from the process environment.
func FromOS() (*Config, error) { return Load(os.LookupEnv, os.ReadFile) }

// fileConfig is the JSON file's shape. Unknown fields are refused.
type fileConfig struct {
	PublicOrigin      *string `json:"public_origin"`
	OriginSuffix      *string `json:"origin_suffix"`
	OriginPort        *int    `json:"origin_port"`
	OriginSuffixOwned *bool   `json:"origin_suffix_owned"`
	DatabasePath      *string `json:"database_path"`
	PermitKeyFile     *string `json:"permit_key_file"`
	TrustProxyHeaders *bool   `json:"trust_proxy_headers"`
	SignUp            *string `json:"signup"`
	Sharing           *struct {
		Enabled *bool `json:"enabled"`
	} `json:"sharing"`
	OwnTabs *struct {
		Enabled *bool `json:"enabled"`
	} `json:"own_tabs"`
	Panes *struct {
		Enabled *bool `json:"enabled"`
	} `json:"panes"`
	Session *struct {
		Idle     *string `json:"idle"`
		Absolute *string `json:"absolute"`
		Reauth   *string `json:"reauth_window"`
	} `json:"session"`
	Issuers      []fileIssuer    `json:"issuers"`
	Listen       *string         `json:"listen"`
	LogLevel     *string         `json:"log_level"`
	DashboardDir *string         `json:"dashboard_dir"`
	RuntimeDir   *string         `json:"runtime_dir"`
	Plans        json.RawMessage `json:"plans"` // read by decodePlans, which refuses duplicate keys
	AbuseContact *string         `json:"abuse_contact"`
	Staging      *struct {
		Commit string `json:"commit"`
		Image  string `json:"image"`
	} `json:"staging"`
	Admin        *struct {
		Socket      string `json:"socket"`
		UIDir       string `json:"ui_dir"`
		RelayBudget string `json:"relay_budget"`
	} `json:"admin"`
	TURN *struct {
		URLs       []string `json:"urls"`
		Secret     string   `json:"secret"`
		SecretFile string   `json:"secret_file"`
		TTL        string   `json:"ttl"`
		Allowance  string   `json:"allowance"`
		// SharedAllowance: "" (absent, or the bundle's empty
		// LEM_TURN_SHARED_ALLOWANCE) is the same as allowance.
		SharedAllowance string `json:"shared_allowance"`
	} `json:"turn"`
}

type fileIssuer struct {
	Slug                 string `json:"slug"`
	Kind                 string `json:"kind"`
	Issuer               string `json:"issuer"`
	ClientID             string `json:"client_id"`
	ClientSecret         string `json:"client_secret"`
	ClientSecretFile     string `json:"client_secret_file"`
	EmailVerifiedTrusted bool   `json:"email_verified_trusted"`
	DisplayName          string `json:"display_name"`
	Endpoints            *struct {
		Authorize string `json:"authorize"`
		Token     string `json:"token"`
		API       string `json:"api"`
	} `json:"endpoints"`
}

// Load builds and validates the configuration. It returns ErrDisabled when
// no control-plane variable is set; any other error means the operator
// asked for the control plane and its settings are unusable.
func Load(env Env, readFile func(string) ([]byte, error)) (*Config, error) {
	if !Enabled(env) {
		return nil, ErrDisabled
	}
	var f fileConfig
	if path, ok := env(EnvConfig); ok {
		if !filepath.IsAbs(path) {
			return nil, fmt.Errorf("config: %s must be an absolute path", EnvConfig)
		}
		raw, err := readFile(path)
		if err != nil {
			return nil, fmt.Errorf("config: read %s: %w", path, err)
		}
		if err := noDuplicateKeys(raw); err != nil {
			return nil, fmt.Errorf("config: parse %s: %w", path, err)
		}
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&f); err != nil {
			return nil, fmt.Errorf("config: parse %s: %w", path, err)
		}
		if dec.More() {
			return nil, fmt.Errorf("config: parse %s: trailing data", path)
		}
	}

	c := &Config{}
	var errs []error
	pick := func(name string, file *string) string {
		v, err := merge(env, name, file)
		if err != nil {
			errs = append(errs, err)
		}
		return v
	}
	c.PublicOrigin = pick(EnvPublicOrigin, f.PublicOrigin)
	c.OriginSuffix = pick(EnvOriginSuffix, f.OriginSuffix)
	c.DatabasePath = pick(EnvDatabasePath, f.DatabasePath)
	c.PermitKeyFile = pick(EnvPermitKeyFile, f.PermitKeyFile)

	if s := pick(EnvOriginPort, intPtrString(f.OriginPort)); s != "" {
		n, err := strconv.Atoi(s)
		if err != nil {
			errs = append(errs, fmt.Errorf("config: origin port %q is not an integer", s))
		}
		c.OriginPort = n
	}
	if s := pick(EnvOriginSuffixOwned, boolPtrString(f.OriginSuffixOwned)); s != "" {
		b, err := strconv.ParseBool(s)
		if err != nil {
			errs = append(errs, fmt.Errorf("config: origin_suffix_owned %q is not a boolean", s))
		}
		c.OriginSuffixOwned = b
	}
	if s := pick(EnvTrustProxyHeaders, boolPtrString(f.TrustProxyHeaders)); s != "" {
		b, err := strconv.ParseBool(s)
		if err != nil {
			errs = append(errs, fmt.Errorf("config: trust_proxy_headers %q is not a boolean", s))
		}
		c.TrustProxyHeaders = b
	}
	var sharingFile *bool
	if f.Sharing != nil {
		sharingFile = f.Sharing.Enabled
	}
	if s := pick(EnvSharingEnabled, boolPtrString(sharingFile)); s != "" {
		b, err := strconv.ParseBool(s)
		if err != nil {
			errs = append(errs, fmt.Errorf("config: sharing enabled %q is not a boolean", s))
		}
		c.Sharing.Enabled = b
	}
	var ownTabsFile *bool
	if f.OwnTabs != nil {
		ownTabsFile = f.OwnTabs.Enabled
	}
	if s := pick(EnvOwnTabs, boolPtrString(ownTabsFile)); s != "" {
		b, err := strconv.ParseBool(s)
		if err != nil {
			errs = append(errs, fmt.Errorf("config: own tabs enabled %q is not a boolean", s))
		}
		c.OwnTabsEnabled = b
	}
	var panesFile *bool
	if f.Panes != nil {
		panesFile = f.Panes.Enabled
	}
	// LEM_PANES is on or off (lem.env's words), or a boolean; on and off
	// are read as true and false, so they agree with the file's.
	panesEnv := func(name string) (string, bool) {
		v, ok := env(name)
		if name == EnvPanes {
			switch v {
			case "on":
				v = "true"
			case "off":
				v = "false"
			}
		}
		return v, ok
	}
	if s, err := merge(panesEnv, EnvPanes, boolPtrString(panesFile)); err != nil {
		errs = append(errs, err)
	} else if s != "" {
		b, err := strconv.ParseBool(s)
		if err != nil {
			errs = append(errs, fmt.Errorf("config: %s %q is not on, off or a boolean", EnvPanes, s))
		}
		c.PanesEnabled = b
	}
	var idleFile, absFile *string
	if f.Session != nil {
		idleFile, absFile = f.Session.Idle, f.Session.Absolute
	}
	c.SessionIdle = DefaultSessionIdle
	if s := pick(EnvSessionIdle, idleFile); s != "" {
		d, err := time.ParseDuration(s)
		if err != nil {
			errs = append(errs, fmt.Errorf("config: session idle %q: %w", s, err))
		}
		c.SessionIdle = d
	}
	c.ReauthWindow = DefaultReauthWindow
	if f.Session != nil && f.Session.Reauth != nil {
		d, err := time.ParseDuration(*f.Session.Reauth)
		if err != nil {
			errs = append(errs, fmt.Errorf("config: session reauth_window %q: %w", *f.Session.Reauth, err))
		}
		c.ReauthWindow = d
	}
	c.SessionAbsolute = DefaultSessionAbsolute
	if s := pick(EnvSessionAbsolute, absFile); s != "" {
		d, err := time.ParseDuration(s)
		if err != nil {
			errs = append(errs, fmt.Errorf("config: session absolute %q: %w", s, err))
		}
		c.SessionAbsolute = d
	}

	c.Listen = pick(EnvListen, f.Listen)
	if c.Listen == "" {
		c.Listen = ":8082"
	}
	c.LogLevel = pick(EnvLogLevel, f.LogLevel)
	if c.LogLevel == "" {
		c.LogLevel = "info"
	}
	if f.SignUp != nil {
		c.SignUp = *f.SignUp
	}
	c.DashboardDir = pick(EnvDashboardDir, f.DashboardDir)
	c.RuntimeDir = pick(EnvRuntimeDir, f.RuntimeDir)
	if f.AbuseContact != nil {
		c.AbuseContact = *f.AbuseContact
		if !abuseContactRE.MatchString(c.AbuseContact) {
			errs = append(errs, fmt.Errorf("config: abuse_contact %q is not an email address", c.AbuseContact))
		}
	}
	if f.Staging != nil {
		c.Staging = &Staging{Commit: f.Staging.Commit, Image: f.Staging.Image}
		if !stagingCommitRE.MatchString(c.Staging.Commit) {
			errs = append(errs, fmt.Errorf("config: staging commit %q is not a full commit (40 hex digits) or empty", c.Staging.Commit))
		}
		if !stagingImageRE.MatchString(c.Staging.Image) {
			errs = append(errs, fmt.Errorf("config: staging image %q is not sha256:<64 hex digits> or empty", c.Staging.Image))
		}
	}
	c.TURN.TTL = DefaultTURNTTL
	sources := 0
	if f.TURN != nil {
		c.TURN.URLs = f.TURN.URLs
		if f.TURN.TTL != "" {
			d, err := time.ParseDuration(f.TURN.TTL)
			if err != nil {
				errs = append(errs, fmt.Errorf("config: turn ttl %q: %w", f.TURN.TTL, err))
			}
			c.TURN.TTL = d
		}
		if f.TURN.Allowance != "" {
			n, err := ParseBytes(f.TURN.Allowance)
			if err != nil {
				errs = append(errs, fmt.Errorf("config: turn allowance: %w", err))
			}
			c.TURN.Allowance = n
		}
		if f.TURN.SharedAllowance != "" {
			n, err := ParseBytes(f.TURN.SharedAllowance)
			if err != nil {
				errs = append(errs, fmt.Errorf("config: turn shared_allowance: %w", err))
			}
			c.TURN.SharedAllowance = n
		}
		if f.TURN.Secret != "" {
			sources++
			c.TURN.Secret = f.TURN.Secret
		}
		if f.TURN.SecretFile != "" {
			sources++
			raw, err := readFile(f.TURN.SecretFile)
			if err != nil || !filepath.IsAbs(f.TURN.SecretFile) {
				errs = append(errs, fmt.Errorf("config: turn secret_file must be a readable absolute path"))
			}
			c.TURN.Secret = strings.TrimRight(string(raw), "\r\n")
		}
	}
	if v, ok := env(EnvTURNSecret); ok {
		sources++
		c.TURN.Secret = v
	}
	if sources > 1 {
		errs = append(errs, fmt.Errorf("config: turn secret given more than once"))
	}
	if f.Admin != nil {
		c.Admin.Socket, c.Admin.UIDir = f.Admin.Socket, f.Admin.UIDir
		if f.Admin.Socket == "" {
			errs = append(errs, fmt.Errorf("config: admin.socket is required in an admin section (leave the section out to turn the admin dashboard off)"))
		}
		if f.Admin.RelayBudget != "" {
			n, err := ParseBytes(f.Admin.RelayBudget)
			if err != nil {
				errs = append(errs, fmt.Errorf("config: admin relay_budget: %w", err))
			}
			c.Admin.RelayBudget = n
		}
	}
	if raw := bytes.TrimSpace(f.Plans); len(raw) > 0 && string(raw) != "null" {
		in, err := decodePlans(raw)
		if err == nil {
			c.Plans, err = loadPlans(in)
		}
		if err != nil {
			errs = append(errs, err)
		}
	}
	for _, fi := range f.Issuers {
		iss, err := loadIssuer(env, readFile, fi)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		c.Issuers = append(c.Issuers, iss)
	}
	if len(errs) > 0 {
		return nil, errors.Join(errs...)
	}
	if err := c.Validate(); err != nil {
		return nil, err
	}
	return c, nil
}

// planValue is a plan's value written as a JSON number: a whole number,
// kept as its decimal text.
var planValue = regexp.MustCompile(`^(0|[1-9][0-9]{0,17})$`)

// noDuplicateKeys refuses a configuration in which any object holds a key
// twice, also when the two differ only in case. encoding/json matches keys
// to fields without regard to case and keeps the last of two without a
// word, so a second "plans" (or "Plans") after the first would replace it
// unseen. Every object in the file is one of fileConfig's structs (or the
// plans block, whose keys are lower-case names too), so no configuration
// has a reason to hold two keys that fold to one.
func noDuplicateKeys(raw []byte) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	var value func(path string) error
	value = func(path string) error {
		t, err := dec.Token()
		if err != nil {
			return err
		}
		switch t {
		case json.Delim('{'):
			seen := map[string]bool{}
			for dec.More() {
				kt, err := dec.Token()
				if err != nil {
					return err
				}
				k, _ := kt.(string)
				if seen[strings.ToLower(k)] {
					if path == "" {
						return fmt.Errorf("the configuration holds %q twice", k)
					}
					return fmt.Errorf("%s holds %q twice", path, k)
				}
				seen[strings.ToLower(k)] = true
				child := k
				if path != "" {
					child = path + "." + k
				}
				if err := value(child); err != nil {
					return err
				}
			}
			_, err = dec.Token()
			return err
		case json.Delim('['):
			for i := 0; dec.More(); i++ {
				if err := value(fmt.Sprintf("%s[%d]", path, i)); err != nil {
					return err
				}
			}
			_, err = dec.Token()
			return err
		}
		return nil
	}
	return value("")
}

// decodePlans reads the plans block, an object of plans each an object of
// limits, refusing a key written twice in either, also when the two differ
// only in case: encoding/json keeps the last of two equal keys without a
// word, so a limit written twice would be applied as whichever came last.
func decodePlans(raw []byte) (map[string]map[string]json.RawMessage, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	object := func(what, of string, each func(key string) error) error {
		if t, err := dec.Token(); err != nil || t != json.Delim('{') {
			return fmt.Errorf("config: %s must be an object%s", what, of)
		}
		seen := map[string]bool{}
		for dec.More() {
			t, err := dec.Token()
			if err != nil {
				return fmt.Errorf("config: %s: %w", what, err)
			}
			k, _ := t.(string)
			if seen[strings.ToLower(k)] {
				return fmt.Errorf("config: %s holds %q twice", what, k)
			}
			seen[strings.ToLower(k)] = true
			if err := each(k); err != nil {
				return err
			}
		}
		if _, err := dec.Token(); err != nil {
			return fmt.Errorf("config: %s: %w", what, err)
		}
		return nil
	}
	out := map[string]map[string]json.RawMessage{}
	err := object("plans", "", func(plan string) error {
		limits := map[string]json.RawMessage{}
		out[plan] = limits
		return object("plans."+plan, " of limits", func(k string) error {
			var v json.RawMessage
			if err := dec.Decode(&v); err != nil {
				return fmt.Errorf("config: plans.%s.%s: %w", plan, k, err)
			}
			limits[k] = v
			return nil
		})
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// loadPlans reads the plans block's values into text: a JSON string as
// it is, a whole number as its digits. The keys, and what each value
// means, are internal/cp/entitlements'.
func loadPlans(in map[string]map[string]json.RawMessage) (map[string]map[string]string, error) {
	out := make(map[string]map[string]string, len(in))
	for plan, limits := range in {
		if limits == nil {
			return nil, fmt.Errorf("config: plans.%s must be an object of limits", plan)
		}
		m := make(map[string]string, len(limits))
		for k, raw := range limits {
			var s string
			switch t := string(bytes.TrimSpace(raw)); {
			case strings.HasPrefix(t, `"`):
				if err := json.Unmarshal(raw, &s); err != nil {
					return nil, fmt.Errorf("config: plans.%s.%s: %w", plan, k, err)
				}
			case planValue.MatchString(t):
				s = t
			default:
				return nil, fmt.Errorf("config: plans.%s.%s must be a string or a whole number", plan, k)
			}
			m[k] = s
		}
		out[plan] = m
	}
	return out, nil
}

// merge returns the one value given by the file or the environment. Both
// present and different is contradictory and refused.
func merge(env Env, name string, file *string) (string, error) {
	ev, inEnv := env(name)
	switch {
	case inEnv && file != nil && ev != *file:
		return "", fmt.Errorf("config: %s and the config file disagree", name)
	case inEnv:
		return ev, nil
	case file != nil:
		return *file, nil
	}
	return "", nil
}

func intPtrString(p *int) *string {
	if p == nil {
		return nil
	}
	s := strconv.Itoa(*p)
	return &s
}

func boolPtrString(p *bool) *string {
	if p == nil {
		return nil
	}
	s := strconv.FormatBool(*p)
	return &s
}

// secretEnvName is the variable that may carry an issuer's client secret.
func secretEnvName(slug string) string {
	return "LEM_OIDC_" + strings.ToUpper(strings.ReplaceAll(slug, "-", "_")) + "_CLIENT_SECRET"
}

func loadIssuer(env Env, readFile func(string) ([]byte, error), fi fileIssuer) (Issuer, error) {
	iss := Issuer{
		Slug:                 fi.Slug,
		URL:                  CanonicalIssuerURL(fi.Issuer, fi.Kind == KindGitHub),
		ClientID:             fi.ClientID,
		EmailVerifiedTrusted: fi.EmailVerifiedTrusted,
		DisplayName:          fi.DisplayName,
		Kind:                 fi.Kind,
	}
	if iss.Kind == "" {
		iss.Kind = KindOIDC
	}
	if fi.Endpoints != nil {
		iss.Endpoints = GitHubEndpoints{AuthorizeURL: fi.Endpoints.Authorize, TokenURL: fi.Endpoints.Token, APIURL: fi.Endpoints.API}
	}
	sources := 0
	if fi.ClientSecret != "" {
		sources++
		iss.ClientSecret = fi.ClientSecret
	}
	if fi.ClientSecretFile != "" {
		sources++
		if !filepath.IsAbs(fi.ClientSecretFile) {
			return iss, fmt.Errorf("config: issuer %q: client_secret_file must be absolute", fi.Slug)
		}
		raw, err := readFile(fi.ClientSecretFile)
		if err != nil {
			return iss, fmt.Errorf("config: issuer %q: read client_secret_file: %w", fi.Slug, err)
		}
		iss.ClientSecret = strings.TrimRight(string(raw), "\r\n")
	}
	if v, ok := env(secretEnvName(fi.Slug)); ok {
		sources++
		iss.ClientSecret = v
	}
	if sources > 1 {
		return iss, fmt.Errorf("config: issuer %q: client secret given more than once", fi.Slug)
	}
	if iss.DisplayName == "" {
		iss.DisplayName = iss.Slug
	}
	return iss, nil
}

var (
	iceURL  = regexp.MustCompile(`^(stun|turn|turns):[\x21-\x7e]{1,250}$`)
	slugRE  = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,31}$`)
	ldhHost = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$`)
	// printable is display text the CP itself accepts from configuration.
	printable = regexp.MustCompile(`^[\x20-\x7e]{1,64}$`)
)

// LabelHostPattern returns ADR-0003 §3's Host regex for suffix, with
// ADR-0014's t hosts (a resource's own tab).
func LabelHostPattern(suffix string) *regexp.Regexp {
	return regexp.MustCompile(`^[art][a-z2-7]{20}\.` + regexp.QuoteMeta(suffix) + `$`)
}

// Validate checks every field, including the cross-field rules.
func (c *Config) Validate() error {
	var errs []error
	bad := func(format string, args ...any) { errs = append(errs, fmt.Errorf("config: "+format, args...)) }

	if c.PublicOrigin == "" {
		bad("public origin (%s) is required", EnvPublicOrigin)
	} else if err := protocol.ValidateOrigin(c.PublicOrigin); err != nil {
		bad("public origin %q is not a serialized https origin (lower case, no path, no :443)", c.PublicOrigin)
	}

	switch {
	case c.OriginSuffix == "":
		bad("origin suffix (%s) is required", EnvOriginSuffix)
	case len(c.OriginSuffix) > 200 || !ldhHost.MatchString(c.OriginSuffix):
		bad("origin suffix %q is not a lower-case DNS name of two or more labels", c.OriginSuffix)
	default:
		// ADR-0003 §8.4: refuse a suffix that is itself a public suffix.
		// One of the ICANN section (co.uk) no operator owns: always. One of
		// the private section is a platform's (github.io, where anyone may
		// register a label's name) unless the operator says it is their
		// own listing (origin_suffix_owned: lemhosted.app, ADR-0013 Q4). A
		// listing only puts every label on its own site, and
		// FramesCrossSite takes the site from a label host and asks the
		// ICANN section too, so it turns nothing on.
		if ps, icann := publicsuffix.PublicSuffix(c.OriginSuffix); ps == c.OriginSuffix {
			switch {
			case icann:
				bad("origin suffix %q is a public suffix", c.OriginSuffix)
			case !c.OriginSuffixOwned:
				bad("origin suffix %q is a public suffix (the list's private section): set origin_suffix_owned (%s) only if it is your own listing", c.OriginSuffix, EnvOriginSuffixOwned)
			}
		}
		host := c.PublicHost()
		if i := strings.LastIndexByte(host, ':'); i >= 0 {
			host = host[:i]
		}
		if c.PublicOrigin != "" && LabelHostPattern(c.OriginSuffix).MatchString(host) {
			bad("public origin host %q matches the resource-origin pattern", host)
		}
	}
	if c.OriginPort != 0 && (c.OriginPort < 1 || c.OriginPort > 65535 || c.OriginPort == 443) {
		bad("origin port %d must be 1-65535 and not 443 (leave it unset for 443)", c.OriginPort)
	}

	if c.DatabasePath == "" {
		bad("database path (%s) is required", EnvDatabasePath)
	} else if !filepath.IsAbs(c.DatabasePath) {
		bad("database path %q must be absolute", c.DatabasePath)
	}
	if c.PermitKeyFile == "" {
		bad("permit key file (%s) is required", EnvPermitKeyFile)
	} else if !filepath.IsAbs(c.PermitKeyFile) {
		bad("permit key file %q must be absolute", c.PermitKeyFile)
	}
	if c.DatabasePath != "" && c.DatabasePath == c.PermitKeyFile {
		bad("permit key file and database path are the same file")
	}

	switch c.SignUp {
	case SignUpAllowlist, SignUpOpen:
	case "":
		bad("signup is required: %q or %q (there is no default)", SignUpAllowlist, SignUpOpen)
	default:
		bad("signup %q must be %q or %q", c.SignUp, SignUpAllowlist, SignUpOpen)
	}
	if c.ReauthWindow < MinReauthWindow || c.ReauthWindow > DefaultReauthWindow {
		bad("session reauth_window %s must be between %s and %s (it can only be shortened)",
			c.ReauthWindow, MinReauthWindow, DefaultReauthWindow)
	}
	if c.SessionIdle <= 0 || c.SessionAbsolute <= 0 {
		bad("session lifetimes must be positive")
	} else if c.SessionIdle > c.SessionAbsolute {
		bad("session idle lifetime %s exceeds the absolute lifetime %s", c.SessionIdle, c.SessionAbsolute)
	}

	switch c.LogLevel {
	case "debug", "info", "warn", "error":
	default:
		bad("log level %q must be debug, info, warn or error", c.LogLevel)
	}
	for name, dir := range map[string]string{"dashboard_dir": c.DashboardDir, "runtime_dir": c.RuntimeDir} {
		if dir != "" && !filepath.IsAbs(dir) {
			bad("%s %q must be absolute", name, dir)
		}
	}
	if c.Admin.Socket != "" {
		switch {
		case !filepath.IsAbs(c.Admin.Socket) || filepath.Clean(c.Admin.Socket) != c.Admin.Socket:
			bad("admin socket %q must be a clean absolute path", c.Admin.Socket)
		case len(c.Admin.Socket) > MaxAdminSocketPath:
			bad("admin socket %q is longer than %d bytes", c.Admin.Socket, MaxAdminSocketPath)
		case c.Admin.Socket == c.DatabasePath || c.Admin.Socket == c.PermitKeyFile:
			bad("admin socket %q is the database or the permit key file", c.Admin.Socket)
		}
	}
	if c.Admin.UIDir != "" && !filepath.IsAbs(c.Admin.UIDir) {
		bad("admin ui_dir %q must be absolute", c.Admin.UIDir)
	}
	if c.Admin.RelayBudget < 0 {
		bad("admin relay_budget must be positive")
	}
	if c.Admin.Socket == "" && (c.Admin.UIDir != "" || c.Admin.RelayBudget != 0) {
		bad("admin ui_dir and relay_budget need admin.socket")
	}
	for _, u := range c.TURN.URLs {
		if !iceURL.MatchString(u) {
			bad("turn url %q must be stun:, turn: or turns: followed by 1-250 printable characters", u)
		}
	}
	if len(c.TURN.URLs) > 4 {
		bad("at most 4 turn urls (the wire contract's ice_server cap)")
	}
	if c.TURN.TTL < time.Minute || c.TURN.TTL > MaxTURNTTL {
		bad("turn ttl %s must be between 1m and %s", c.TURN.TTL, MaxTURNTTL)
	}
	hasRelay := false
	for _, u := range c.TURN.URLs {
		hasRelay = hasRelay || strings.HasPrefix(u, "turn:") || strings.HasPrefix(u, "turns:")
	}
	if hasRelay != (c.TURN.Secret != "") {
		bad("turn: urls and a turn secret go together")
	}
	if c.TURN.Allowance < 0 {
		bad("turn allowance must be positive")
	}
	if c.TURN.Allowance > 0 && !hasRelay {
		bad("a turn allowance needs a relay (turn: urls and a secret)")
	}
	if c.TURN.SharedAllowance < 0 {
		bad("turn shared_allowance must be positive")
	}
	if c.TURN.SharedAllowance > 0 && c.TURN.Allowance <= 0 {
		bad("a turn shared_allowance needs a turn allowance: without one nothing is metered")
	}
	if c.TURN.Allowance > 0 && c.TURN.TTL > MaxMeteredTURNTTL {
		bad("turn ttl %s must be at most %s under an allowance (ADR-0006 Appendix C.1)", c.TURN.TTL, MaxMeteredTURNTTL)
	}
	if c.Sharing.Enabled && c.Plans == nil {
		bad("sharing.enabled needs a plans block, chosen on purpose: the bundle's LEM_PLANS=free (the hosted service's limits) or LEM_PLANS=unlimited (every limit unlimited); without one every user's sharing is unlimited (ADR-0011 §10.3)")
	}
	if c.Sharing.Enabled && c.AbuseContact == "" {
		bad("sharing.enabled needs abuse_contact (the bundle's LEM_ABUSE_CONTACT): the mailbox every refused report names (ADR-0011 §12.3)")
	}
	if c.Plans != nil {
		if _, ok := c.Plans[PlanFree]; !ok {
			bad("plans must hold %q, the plan every user starts on", PlanFree)
		}
		for name := range c.Plans {
			if name != PlanFree {
				bad("plans.%s: this release knows one plan, %q", name, PlanFree)
			}
		}
	}
	if len(c.Issuers) > MaxIssuers {
		bad("at most %d issuers (the dashboard shows one button each)", MaxIssuers)
	}
	if len(c.Issuers) == 0 {
		bad("at least one OIDC issuer is required")
	}
	slugs := map[string]bool{}
	urls := map[string]bool{}
	for _, iss := range c.Issuers {
		if !slugRE.MatchString(iss.Slug) {
			bad("issuer slug %q must match %s", iss.Slug, slugRE)
		}
		if slugs[iss.Slug] {
			bad("issuer slug %q is listed twice", iss.Slug)
		}
		slugs[iss.Slug] = true
		if err := validIssuerURL(iss.URL); err != nil {
			bad("issuer %q: %v", iss.Slug, err)
		} else if c := CanonicalIssuerURL(iss.URL, iss.Kind == KindGitHub); c != iss.URL {
			// One exact string is stored, compared and shown (the file's
			// value is canonicalised at load; this catches a Config built
			// another way).
			bad("issuer %q: issuer URL %q is not canonical (%q)", iss.Slug, iss.URL, c)
		} else if gitHubHost(iss.URL) && (iss.Kind != KindGitHub || iss.URL != GitHubIssuer) {
			// github.com's identity is only ever https://github.com, kind
			// github, on GitHub's own endpoints (G-02 below): no other host
			// of github.com, path or kind can claim it.
			bad("issuer %q: an issuer at github.com must be exactly %s, kind %q", iss.Slug, GitHubIssuer, KindGitHub)
		}
		if urls[iss.URL] {
			bad("issuer URL %q is listed twice", iss.URL)
		}
		urls[iss.URL] = true
		if iss.ClientID == "" {
			bad("issuer %q: client_id is required", iss.Slug)
		}
		if iss.ClientSecret == "" {
			bad("issuer %q: a client secret is required (client_secret, client_secret_file or %s)",
				iss.Slug, secretEnvName(iss.Slug))
		}
		if !printable.MatchString(iss.DisplayName) {
			bad("issuer %q: display_name must be 1-64 printable ASCII characters", iss.Slug)
		}
		overrides := iss.Endpoints != GitHubEndpoints{}
		switch iss.Kind {
		case KindOIDC, "":
			if overrides {
				bad("issuer %q: endpoints are for a github issuer only (an OIDC issuer is discovered)", iss.Slug)
			}
		case KindGitHub:
			switch {
			case iss.URL == GitHubIssuer && overrides:
				// G-02: github.com's identity never comes from other endpoints.
				bad("issuer %q: a github issuer at %s uses GitHub's own endpoints; overrides need another issuer URL",
					iss.Slug, GitHubIssuer)
			case iss.URL != GitHubIssuer:
				for name, u := range map[string]string{"authorize": iss.Endpoints.AuthorizeURL,
					"token": iss.Endpoints.TokenURL, "api": iss.Endpoints.APIURL} {
					if err := validIssuerURL(u); err != nil {
						bad("issuer %q: a github issuer other than %s needs every endpoint: %s: %v",
							iss.Slug, GitHubIssuer, name, err)
					}
				}
			}
		default:
			bad("issuer %q: kind %q must be %q or %q", iss.Slug, iss.Kind, KindOIDC, KindGitHub)
		}
	}
	return errors.Join(errs...)
}

// validIssuerURL accepts an https URL with a host and no query, fragment or
// user info. OIDC Discovery §3 compares the issuer exactly, so the value is
// kept as written; a trailing slash is the operator's business.
// CanonicalIssuerURL is the one form an issuer URL is kept in: the host in
// lower case without a trailing dot or the default port 443. The path is
// kept as written for an OIDC issuer, whose iss is compared exactly with
// it; for a github issuer, whose identity is Lem's own, an empty or "/"
// path is dropped. A value that does not parse is returned as is (Validate
// refuses it).
func CanonicalIssuerURL(s string, github bool) string {
	u, err := url.Parse(s)
	if err != nil || u.Host == "" {
		return s
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	if strings.Contains(host, ":") {
		host = "[" + host + "]" // an IPv6 literal
	}
	if p := u.Port(); p != "" && p != "443" {
		host += ":" + p
	}
	u.Scheme, u.Host = strings.ToLower(u.Scheme), host
	if github && u.Path == "/" {
		u.Path = ""
	}
	return u.String()
}

// gitHubHost reports an issuer URL on github.com or any host below it.
func gitHubHost(s string) bool {
	u, err := url.Parse(s)
	if err != nil {
		return false
	}
	h := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	return h == "github.com" || strings.HasSuffix(h, ".github.com")
}

func validIssuerURL(s string) error {
	u, err := url.Parse(s)
	if err != nil {
		return fmt.Errorf("issuer URL %q does not parse", s)
	}
	if u.Scheme != "https" || u.Host == "" || u.User != nil || u.RawQuery != "" ||
		u.Fragment != "" || strings.ContainsAny(s, "?#") {
		return fmt.Errorf("issuer URL %q must be https with a host and no query or fragment", s)
	}
	return nil
}
