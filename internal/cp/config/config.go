// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"golang.org/x/net/publicsuffix"

	"github.com/lem-app/lem/internal/protocol"
)

const (
	DefaultSessionIdle     = 7 * 24 * time.Hour
	DefaultSessionAbsolute = 30 * 24 * time.Hour
	DefaultReauthWindow    = 10 * time.Minute
	// A short session: the browser is not one the person trusts.
	DefaultShortSessionAbsolute = 12 * time.Hour
	// Whether a new sign-in is short until the person trusts the browser.
	DefaultSignInShort = true
	// How long after a step-up the person can say so.
	TrustWindow     = 10 * time.Minute
	MinReauthWindow = time.Minute
	// Must match the dashboard's limit (lib/config.ts).
	MaxIssuers = 16
)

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
	EnvLock              = "LEM_LOCK"
	EnvSealedNames       = "LEM_SEALED_NAMES"
	EnvPanes             = "LEM_PANES"
)

var scalarEnv = []string{
	EnvConfig, EnvPublicOrigin, EnvOriginSuffix, EnvOriginPort, EnvOriginSuffixOwned, EnvDatabasePath,
	EnvPermitKeyFile, EnvSessionIdle, EnvSessionAbsolute, EnvTrustProxyHeaders,
	EnvListen, EnvLogLevel, EnvDashboardDir, EnvRuntimeDir, EnvTURNSecret, EnvSharingEnabled, EnvOwnTabs,
	EnvLock, EnvSealedNames,
}

// Accepted and ignored, so a deployment that still sets one starts.
var retiredEnv = []string{EnvPanes}

type Config struct {
	PublicOrigin string
	OriginSuffix string
	OriginPort   int
	// Without it a private-section public suffix is refused: on a platform's entry (github.io)
	// anyone may register a label's name.
	OriginSuffixOwned bool
	DatabasePath      string
	PermitKeyFile     string
	SessionIdle       time.Duration
	SessionAbsolute   time.Duration
	// Not configurable: here so that a test can set them.
	ShortSessionAbsolute time.Duration
	SignInShort          bool
	ReauthWindow         time.Duration
	// Enable only behind a proxy that overwrites X-Real-IP.
	TrustProxyHeaders bool
	Listen            string
	LogLevel          string
	DashboardDir      string
	RuntimeDir        string
	TURN              TURN
	Issuers           []Issuer
	SignUp            string
	Admin             Admin
	// nil: no sharing or publishing limit is enforced. The relay allowance is never here.
	Plans          map[string]map[string]string
	Sharing        Sharing
	OwnTabsEnabled bool
	LockEnabled    bool
	// Whether the dashboard seals machine names, workspace names and the layout of an account that has
	// not begun to. One that has goes on whatever it says.
	SealedNames  bool
	AbuseContact string
	Staging      *Staging
	// The engine release, vX.Y.Z, the dashboard offers machines to update to. Empty: the
	// release this control plane was built as, if it was built as one.
	EngineRelease string
	// The file deploy/bin/lem-offer-release keeps that release in, read while EngineRelease is
	// empty. Empty: none.
	EngineReleaseFile string
}

type Staging struct {
	Commit string
	Image  string
	// The file in which staging's deploy script keeps its record of the builds it ran, served
	// at /staging-runs for production's lem-promote. Empty: none.
	Runs string
}

var (
	stagingCommitRE = regexp.MustCompile(`^([0-9a-f]{40})?$`)
	stagingImageRE  = regexp.MustCompile(`^(sha256:[0-9a-f]{64})?$`)
)

type Sharing struct {
	Enabled bool
}

var engineReleaseRE = regexp.MustCompile(`^(v(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8}))?$`)

var abuseContactRE = regexp.MustCompile(`^[^@\s<>"]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$`)

type Admin struct {
	Socket      string
	UIDir       string
	RelayBudget int64
}

// sun_path holds 108 bytes on Linux and 104 on macOS, the terminating NUL included.
const MaxAdminSocketPath = 100

func (a Admin) Enabled() bool { return a.Socket != "" }

const PlanFree = "free"

const (
	SignUpAllowlist = "allowlist"
	SignUpOpen      = "open"
)

type TURN struct {
	URLs   []string
	Secret string
	TTL    time.Duration
	// 0 means unlimited and no meter; otherwise the relay meter must run beside coturn.
	Allowance int64
	// A pool apart from Allowance, so a shared app cannot spend what the user's own machines need.
	SharedAllowance int64
	// Of what a user's machines relay to each other. 0: entitlements.MachineRelayBytes, under an Allowance.
	MachinesAllowance int64
}

// Under an allowance a credential outlives its user's last report by at most its TTL,
// and Lem never restarts ICE: hence the short cap.
const (
	DefaultTURNTTL    = 10 * time.Minute
	MaxTURNTTL        = time.Hour
	MaxMeteredTURNTTL = 2 * time.Minute
)

// Powers of ten, as Lightsail counts transfer.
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

type Issuer struct {
	Slug         string
	URL          string
	ClientID     string
	ClientSecret string
	// Never mark a single-tenant Microsoft Entra issuer: its tenant's admins control the email claim.
	// A GitHub address stays verified after its owner loses the mailbox.
	EmailVerifiedTrusted bool
	DisplayName          string
	Kind                 string
	// Only for an issuer other than github.com, so no configuration can point github.com's identity elsewhere.
	Endpoints GitHubEndpoints
}

const (
	KindOIDC   = "oidc"
	KindGitHub = "github"
)

const GitHubIssuer = "https://github.com"

type GitHubEndpoints struct {
	AuthorizeURL string
	TokenURL     string
	APIURL       string
}

var gitHubDotCom = GitHubEndpoints{
	AuthorizeURL: "https://github.com/login/oauth/authorize",
	TokenURL:     "https://github.com/login/oauth/access_token",
	APIURL:       "https://api.github.com",
}

// The authorization server's own issuer identifier (RFC 8414), which the callback's iss parameter
// must equal (RFC 9207): the authorize endpoint's directory, https://github.com/login/oauth for
// github.com. It is not the identity issuer: identities stay under the issuer URL.
func (e GitHubEndpoints) AuthIssuer() string {
	u, err := url.Parse(e.AuthorizeURL)
	if err != nil || u.Host == "" {
		return ""
	}
	u.Path = strings.TrimSuffix(path.Dir(u.Path), "/")
	u.RawPath, u.RawQuery, u.Fragment = "", "", ""
	return u.String()
}

func (i Issuer) GitHub() GitHubEndpoints {
	if i.URL == GitHubIssuer {
		return gitHubDotCom
	}
	return i.Endpoints
}

func (c *Config) RedirectURI(slug string) string {
	return c.PublicOrigin + "/auth/callback/" + slug
}

// GoogleIssuer is Google's OpenID Connect issuer.
const GoogleIssuer = "https://accounts.google.com"

// Mark names the platform mark the sign-in button may show: only for the platform's own issuer,
// never by a slug or display name an operator chose.
func (i Issuer) Mark() string {
	switch {
	case i.Kind == KindGitHub && i.URL == GitHubIssuer:
		return "github"
	case i.Kind != KindGitHub && i.URL == GoogleIssuer:
		return "google"
	}
	return ""
}

func (c *Config) Issuer(slug string) (Issuer, bool) {
	for _, iss := range c.Issuers {
		if iss.Slug == slug {
			return iss, true
		}
	}
	return Issuer{}, false
}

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

func (c *Config) PublicHost() string {
	return strings.TrimPrefix(c.PublicOrigin, "https://")
}

// Cross-site only if the registrable domains differ under the whole list and under its ICANN
// section alone: a browser's list may lack a private entry. Fails closed to same-site.
func (c *Config) FramesCrossSite() bool {
	return CrossSite(c.PublicOrigin, c.OriginSuffix)
}

func (c *Config) AppSharing() bool {
	return c != nil && c.Sharing.Enabled && c.FramesCrossSite()
}

// The host that the dashboard's passkeys are made for, their RP ID.
func (c *Config) PasskeyHost() string {
	host := c.PublicHost()
	if i := strings.LastIndexByte(host, ':'); i >= 0 {
		host = host[:i]
	}
	return strings.ToLower(strings.TrimSuffix(host, "."))
}

// Whether the dashboard offers Lock to a browser that knows none. Off never means that a lock is
// over: a browser that has one keeps its checks, and what it asks of its machines is still relayed
// (LockRelay).
func (c *Config) Lock() bool {
	return c != nil && c.LockEnabled && c.LockRelay()
}

// Whether what a browser and its machines say to each other of Lock is relayed, offered here or not:
// a locked browser has no other way to reach its machines, or to turn Lock off. A passkey made for the
// dashboard's host works on every host below it, so where frames are served there an app could ask for
// a touch of its own.
func (c *Config) LockRelay() bool {
	if c == nil {
		return false
	}
	host := c.PasskeyHost()
	suffix := strings.ToLower(strings.TrimSuffix(c.OriginSuffix, "."))
	return host != "" && suffix != host && !strings.HasSuffix(suffix, "."+host)
}

func (c *Config) OwnTabs() bool {
	return c != nil && c.OwnTabsEnabled && c.FramesCrossSite()
}

// The site of a frame is a label host's, not the suffix's: a suffix that is itself on the
// list puts every label on its own site.
const sampleLabel = "aaaaaaaaaaaaaaaaaaaaa"

func CrossSite(publicOrigin, suffix string) bool {
	host := strings.TrimPrefix(publicOrigin, "https://")
	if host == publicOrigin || host == "" {
		return false
	}
	suffix = strings.ToLower(strings.TrimSuffix(suffix, "."))
	if !strings.Contains(suffix, ".") {
		return false
	}
	if ps, icann := publicsuffix.PublicSuffix(suffix); ps == suffix && icann {
		return false
	}
	if strings.HasPrefix(host, "[") {
		return false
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

func icannSuffix(name string) string {
	ps, icann := publicsuffix.PublicSuffix(name)
	for !icann {
		i := strings.IndexByte(ps, '.')
		if i < 0 {
			break
		}
		ps, icann = publicsuffix.PublicSuffix(ps[i+1:])
	}
	return ps
}

var ErrDisabled = errors.New("config: no LEM_* control-plane setting present")

type Env func(name string) (string, bool)

func Enabled(env Env) bool {
	for _, n := range scalarEnv {
		if _, ok := env(n); ok {
			return true
		}
	}
	return false
}

var secretEnvRE = regexp.MustCompile(`^LEM_OIDC_[A-Z0-9_]+_CLIENT_SECRET$`)

func Unrecognised(environ []string) []string {
	known := map[string]bool{}
	for _, n := range append(scalarEnv, retiredEnv...) {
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

func FromOS() (*Config, error) { return Load(os.LookupEnv, os.ReadFile) }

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
	Lock *struct {
		Enabled *bool `json:"enabled"`
	} `json:"lock"`
	SealedNames *struct {
		Enabled *bool `json:"enabled"`
	} `json:"sealed_names"`
	// Retired: accepted so a file that has it loads, and ignored.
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
	// A pre-release is never offered: a machine on a stable release would refuse it anyway.
	EngineRelease     *string `json:"engine_release"`
	EngineReleaseFile string  `json:"engine_release_file"`
	Staging           *struct {
		Commit string `json:"commit"`
		Image  string `json:"image"`
		Runs   string `json:"runs"`
	} `json:"staging"`
	Admin *struct {
		Socket      string `json:"socket"`
		UIDir       string `json:"ui_dir"`
		RelayBudget string `json:"relay_budget"`
	} `json:"admin"`
	TURN *struct {
		URLs              []string `json:"urls"`
		Secret            string   `json:"secret"`
		SecretFile        string   `json:"secret_file"`
		TTL               string   `json:"ttl"`
		Allowance         string   `json:"allowance"`
		SharedAllowance   string   `json:"shared_allowance"`
		MachinesAllowance string   `json:"machines_allowance"`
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
	var lockFile *bool
	if f.Lock != nil {
		lockFile = f.Lock.Enabled
	}
	if s := pick(EnvLock, boolPtrString(lockFile)); s != "" {
		b, err := strconv.ParseBool(s)
		if err != nil {
			errs = append(errs, fmt.Errorf("config: lock enabled %q is not a boolean", s))
		}
		c.LockEnabled = b
	}
	var sealedNamesFile *bool
	if f.SealedNames != nil {
		sealedNamesFile = f.SealedNames.Enabled
	}
	if s := pick(EnvSealedNames, boolPtrString(sealedNamesFile)); s != "" {
		b, err := strconv.ParseBool(s)
		if err != nil {
			errs = append(errs, fmt.Errorf("config: sealed names enabled %q is not a boolean", s))
		}
		c.SealedNames = b
	}
	var idleFile, absFile *string
	if f.Session != nil {
		idleFile, absFile = f.Session.Idle, f.Session.Absolute
	}
	c.ShortSessionAbsolute = DefaultShortSessionAbsolute
	c.SignInShort = DefaultSignInShort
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
	if f.EngineRelease != nil {
		c.EngineRelease = *f.EngineRelease
		if !engineReleaseRE.MatchString(c.EngineRelease) {
			errs = append(errs, fmt.Errorf("config: engine_release %q is not a stable release vX.Y.Z, or empty (LEM_ENGINE_RELEASE in lem.env)", c.EngineRelease))
		}
	}
	c.EngineReleaseFile = f.EngineReleaseFile
	if p := c.EngineReleaseFile; p != "" && (!filepath.IsAbs(p) || filepath.Clean(p) != p) {
		errs = append(errs, fmt.Errorf("config: engine_release_file %q is not an absolute, clean path or empty", p))
	}
	if f.Staging != nil {
		c.Staging = &Staging{Commit: f.Staging.Commit, Image: f.Staging.Image, Runs: f.Staging.Runs}
		if r := c.Staging.Runs; r != "" && (!filepath.IsAbs(r) || filepath.Clean(r) != r) {
			errs = append(errs, fmt.Errorf("config: staging runs %q is not an absolute, clean path or empty", r))
		}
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
		if f.TURN.MachinesAllowance != "" {
			n, err := ParseBytes(f.TURN.MachinesAllowance)
			if err != nil {
				errs = append(errs, fmt.Errorf("config: turn machines_allowance: %w", err))
			}
			c.TURN.MachinesAllowance = n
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

var planValue = regexp.MustCompile(`^(0|[1-9][0-9]{0,17})$`)

// encoding/json matches keys case-insensitively and silently keeps the last of two,
// so a second "plans" (or "Plans") would replace the first unseen.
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

// encoding/json would silently apply whichever of two equal keys came last.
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
	iceURL    = regexp.MustCompile(`^(stun|turn|turns):[\x21-\x7e]{1,250}$`)
	slugRE    = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,31}$`)
	ldhHost   = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$`)
	printable = regexp.MustCompile(`^[\x20-\x7e]{1,64}$`)
)

func LabelHostPattern(suffix string) *regexp.Regexp {
	return regexp.MustCompile(`^[art][a-z2-7]{20}\.` + regexp.QuoteMeta(suffix) + `$`)
}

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
		// An ICANN public suffix (co.uk) is always refused; a private-section one is a platform's
		// (github.io: anyone may register a label) unless origin_suffix_owned says it is the operator's.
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
	if c.SessionIdle <= 0 || c.SessionAbsolute <= 0 || c.ShortSessionAbsolute <= 0 {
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
	if c.TURN.MachinesAllowance < 0 {
		bad("turn machines_allowance must be positive")
	}
	if c.TURN.MachinesAllowance > 0 && c.TURN.Allowance <= 0 {
		bad("a turn machines_allowance needs a turn allowance: without one nothing is metered")
	}
	if c.TURN.Allowance > 0 && c.TURN.TTL > MaxMeteredTURNTTL {
		bad("turn ttl %s must be at most %s under an allowance", c.TURN.TTL, MaxMeteredTURNTTL)
	}
	if c.Sharing.Enabled && c.Plans == nil {
		bad("sharing.enabled needs a plans block, chosen on purpose: the bundle's LEM_PLANS=free (the hosted service's limits) or LEM_PLANS=unlimited (every limit unlimited); without one every user's sharing is unlimited")
	}
	if c.Sharing.Enabled && c.AbuseContact == "" {
		bad("sharing.enabled needs abuse_contact (the bundle's LEM_ABUSE_CONTACT): the mailbox every refused report names")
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
			// One exact string is stored, compared and shown; this catches a Config built another way.
			bad("issuer %q: issuer URL %q is not canonical (%q)", iss.Slug, iss.URL, c)
		} else if gitHubHost(iss.URL) && (iss.Kind != KindGitHub || iss.URL != GitHubIssuer) {
			// github.com's identity is only ever https://github.com, kind github, on GitHub's own endpoints.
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
				// github.com's identity never comes from other endpoints.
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

// OIDC Discovery compares the issuer exactly, so an OIDC issuer's path is kept as written.
func CanonicalIssuerURL(s string, github bool) string {
	u, err := url.Parse(s)
	if err != nil || u.Host == "" {
		return s
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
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
