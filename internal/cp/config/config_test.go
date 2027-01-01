// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package config_test

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/cp/config"
)

const goodFile = `{
  "public_origin": "https://app.example.org",
  "origin_suffix": "u.example.org",
  "database_path": "/var/lib/lem/cp.db",
  "permit_key_file": "/var/lib/lem/permit.key",
  "signup": "allowlist",
  "session": {"idle": "24h", "absolute": "72h"},
  "issuers": [
    {"slug": "corp", "issuer": "https://idp.example.org", "client_id": "lem",
     "client_secret_file": "/run/secrets/corp", "email_verified_trusted": true}
  ]
}`

func seventeen(file string) string {
	var more []string
	for i := 2; i <= 17; i++ {
		more = append(more, fmt.Sprintf(`{"slug": "i%d", "issuer": "https://idp%d.example.org", "client_id": "lem", "client_secret": "s"}`, i, i))
	}
	return strings.Replace(file, `"email_verified_trusted": true}`, `"email_verified_trusted": true}, `+strings.Join(more, ", "), 1)
}

func load(env map[string]string, files map[string]string) (*config.Config, error) {
	return config.Load(
		func(k string) (string, bool) { v, ok := env[k]; return v, ok },
		func(p string) ([]byte, error) {
			if v, ok := files[p]; ok {
				return []byte(v), nil
			}
			return nil, fs.ErrNotExist
		})
}

func withFile(extra map[string]string, file string) (*config.Config, error) {
	env := map[string]string{config.EnvConfig: "/etc/lem/cp.json"}
	for k, v := range extra {
		env[k] = v
	}
	return load(env, map[string]string{"/etc/lem/cp.json": file, "/run/secrets/corp": "s3cret\n"})
}

func TestEnvOnlyAndDefaults(t *testing.T) {
	f := `{"signup":"open","issuers":[{"slug":"g","issuer":"https://accounts.example.com","client_id":"x"}]}`
	c, err := withFile(map[string]string{
		config.EnvPublicOrigin: "https://lem.example.net:8443", config.EnvOriginSuffix: "lem.example.net",
		config.EnvDatabasePath: "/d/cp.db", config.EnvPermitKeyFile: "/d/k.pem",
		"LEM_OIDC_G_CLIENT_SECRET": "from-env",
	}, f)
	if err != nil {
		t.Fatal(err)
	}
	if c.ShortSessionAbsolute != config.DefaultShortSessionAbsolute || !c.SignInShort {
		t.Fatalf("short sessions: %+v", c)
	}
	if c.SessionIdle != config.DefaultSessionIdle || c.SessionAbsolute != config.DefaultSessionAbsolute ||
		c.Issuers[0].ClientSecret != "from-env" || c.Issuers[0].EmailVerifiedTrusted || c.Plans != nil {
		t.Fatalf("%+v", c)
	}
}

// The one place Google and GitHub are marked authoritative for email: the binary
// marks no issuer by default.
func TestExampleConfiguration(t *testing.T) {
	raw, err := os.ReadFile("example.json")
	if err != nil {
		t.Fatal(err)
	}
	c, err := load(map[string]string{config.EnvConfig: "/etc/lem/cp.json"},
		map[string]string{"/etc/lem/cp.json": string(raw), "/run/secrets/lem-google-client-secret": "x",
			"/run/secrets/lem-github-client-secret": "y", "/run/secrets/lem-turn-secret": "t"})
	if err != nil {
		t.Fatal(err)
	}
	if len(c.Issuers) != 2 || !c.Issuers[0].EmailVerifiedTrusted || c.Issuers[0].URL != "https://accounts.google.com" ||
		c.Issuers[0].Kind != config.KindOIDC {
		t.Fatalf("%+v", c.Issuers)
	}
	// entitlements reads these (TestExamplePlansAreTheTable).
	if f := c.Plans[config.PlanFree]; len(c.Plans) != 1 || f["shares"] != "25" || f["visitor_relay"] != "5GB" ||
		f["warning_page"] != "on" || f["publication_days"] != "30" {
		t.Fatalf("plans %+v", c.Plans)
	}
	if c.Sharing.Enabled {
		t.Fatal("the example turns sharing on")
	}
	gh := c.Issuers[1]
	if gh.Kind != config.KindGitHub || gh.URL != config.GitHubIssuer || !gh.EmailVerifiedTrusted ||
		gh.GitHub().TokenURL != "https://github.com/login/oauth/access_token" || gh.GitHub().APIURL != "https://api.github.com" {
		t.Fatalf("%+v %+v", gh, gh.GitHub())
	}
}

// Refused at startup so no configuration can send github.com's identity elsewhere.
func TestGitHubEndpointOverrides(t *testing.T) {
	gh := func(issuer, endpoints string) string {
		return strings.Replace(goodFile, `"email_verified_trusted": true}`, `"email_verified_trusted": true},
    {"slug": "gh", "kind": "github", "issuer": "`+issuer+`", "client_id": "Iv1.x", "client_secret": "s"`+endpoints+`}`, 1)
	}
	all := `, "endpoints": {"authorize": "https://gh.test/login/oauth/authorize", "token": "https://gh.test/login/oauth/access_token", "api": "https://gh.test/api"}`
	for name, c := range map[string]struct{ file, want string }{
		"github.com with overrides": {gh(config.GitHubIssuer, all), "uses GitHub's own endpoints"},
		"github.com with one override": {gh(config.GitHubIssuer, `, "endpoints": {"token": "https://evil.test/t"}`),
			"uses GitHub's own endpoints"},
		"another issuer without endpoints": {gh("https://gh.test", ""), "needs every endpoint"},
		"another issuer, no api":           {gh("https://gh.test", strings.Replace(all, `"api": "https://gh.test/api"`, `"api": ""`, 1)), "api"},
		"an http endpoint":                 {gh("https://gh.test", strings.Replace(all, "https://gh.test/api", "http://gh.test/api", 1)), "api"},
		"an oidc issuer with endpoints": {strings.Replace(goodFile, `"email_verified_trusted": true}`,
			`"email_verified_trusted": true`+all+`}`, 1), "for a github issuer only"},
		"an unknown kind": {strings.Replace(goodFile, `"slug": "corp"`, `"slug": "corp", "kind": "saml"`, 1), "kind"},
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := withFile(nil, c.file); err == nil || !strings.Contains(err.Error(), c.want) {
				t.Fatalf("got %v, want an error containing %q", err, c.want)
			}
		})
	}
	for _, variant := range []string{"https://github.com/", "https://GitHub.com", "https://github.com:443",
		"https://www.github.com", "https://github.com.", "https://api.github.com", "https://GITHUB.COM:443/",
		"https://github.com/login"} {
		if _, err := withFile(nil, gh(variant, all)); err == nil {
			t.Errorf("a github issuer %q with endpoints elsewhere was accepted", variant)
		}
	}
	for _, variant := range []string{"https://www.github.com", "https://api.github.com", "https://github.com/login"} {
		if _, err := withFile(nil, gh(variant, "")); err == nil {
			t.Errorf("a github issuer %q was accepted", variant)
		}
	}
	oidcAtGitHub := strings.Replace(goodFile, `"https://idp.example.org"`, `"https://github.com"`, 1)
	if _, err := withFile(nil, oidcAtGitHub); err == nil || !strings.Contains(err.Error(), "must be exactly") {
		t.Errorf("an OIDC issuer at github.com: %v", err)
	}
	// Stored as one exact string.
	for _, variant := range []string{"https://github.com/", "https://GitHub.com", "https://github.com:443", "https://github.com."} {
		c, err := withFile(nil, gh(variant, ""))
		if err != nil {
			t.Fatalf("%s: %v", variant, err)
		}
		if c.Issuers[1].URL != config.GitHubIssuer {
			t.Errorf("%q is stored as %q", variant, c.Issuers[1].URL)
		}
	}
	c, err := withFile(nil, gh(config.GitHubIssuer, ""))
	if err != nil {
		t.Fatal(err)
	}
	c.Issuers[1].URL = "https://GitHub.com"
	if err := c.Validate(); err == nil || !strings.Contains(err.Error(), "not canonical") {
		t.Errorf("a non-canonical issuer URL validated: %v", err)
	}

	for _, file := range []string{gh(config.GitHubIssuer, ""), gh("https://gh.test", all)} {
		c, err := withFile(nil, file)
		if err != nil {
			t.Fatal(err)
		}
		if got := c.Issuers[1].GitHub(); got.AuthorizeURL == "" || got.TokenURL == "" || got.APIURL == "" {
			t.Fatalf("endpoints %+v", got)
		}
	}
}

// No default, so a configuration saying neither never admits anyone by accident.
func TestSignUpIsRequired(t *testing.T) {
	without := strings.Replace(goodFile, `  "signup": "allowlist",
`, "", 1)
	if without == goodFile {
		t.Fatal("fixture lacks signup")
	}
	if _, err := withFile(nil, without); err == nil || !strings.Contains(err.Error(), "signup is required") {
		t.Fatalf("a configuration without signup loaded: %v", err)
	}
	for mode, want := range map[string]string{"allowlist": config.SignUpAllowlist, "open": config.SignUpOpen} {
		c, err := withFile(nil, strings.Replace(goodFile, `"allowlist"`, `"`+mode+`"`, 1))
		if err != nil || c.SignUp != want {
			t.Fatalf("signup %s: %v %+v", mode, err, c)
		}
	}
	c, _ := withFile(nil, goodFile)
	c.SignUp = ""
	if err := c.Validate(); err == nil {
		t.Fatal("Validate accepted a configuration without signup")
	}
}

func TestUnrecognisedVariables(t *testing.T) {
	got := config.Unrecognised([]string{
		"LEM_PUBLIC_ORIGN=https://x", "LEM_PUBLIC_ORIGIN=https://y", "LEM_OIDC_CORP_CLIENT_SECRET=s",
		"PATH=/bin", "LEMON=1", "LEM_DATABASE_PATH=/d",
	})
	if len(got) != 1 || got[0] != "LEM_PUBLIC_ORIGN" {
		t.Fatalf("%v", got)
	}
}

func TestDisabledWithoutSettings(t *testing.T) {
	if _, err := load(map[string]string{"COTURN_HOST": "turn"}, nil); !errors.Is(err, config.ErrDisabled) {
		t.Fatalf("%v", err)
	}
	// Any one LEM_ variable switches it on, and then everything is required.
	if _, err := load(map[string]string{config.EnvPublicOrigin: "https://a.example.org"}, nil); err == nil || errors.Is(err, config.ErrDisabled) {
		t.Fatalf("partial settings: %v", err)
	}
}

func TestInvalidConfigRefused(t *testing.T) {
	edit := func(old, new string) string {
		if !strings.Contains(goodFile, old) {
			t.Fatalf("fixture lacks %q", old)
		}
		return strings.Replace(goodFile, old, new, 1)
	}
	cases := map[string]struct {
		env  map[string]string
		file string
		want string
	}{
		"http origin":            {file: edit(`"https://app.example.org"`, `"http://app.example.org"`), want: "public origin"},
		"origin with path":       {file: edit(`"https://app.example.org"`, `"https://app.example.org/"`), want: "public origin"},
		"origin upper case":      {file: edit(`"https://app.example.org"`, `"https://App.example.org"`), want: "public origin"},
		"suffix is a PSL entry":  {file: edit(`"u.example.org"`, `"github.io"`), want: "origin_suffix_owned"},
		"suffix is an ICANN one": {file: edit(`"u.example.org"`, `"com.au"`), want: "public suffix"},
		"suffix is a TLD":        {file: edit(`"u.example.org"`, `"co.uk"`), want: "public suffix"},
		"single-label suffix":    {file: edit(`"u.example.org"`, `"localhost"`), want: "origin suffix"},
		"dashboard is a label":   {file: edit(`"https://app.example.org"`, `"https://aabcdefghijklmnopqrst.u.example.org"`), want: "resource-origin pattern"},
		"relative db path":       {file: edit(`"/var/lib/lem/cp.db"`, `"cp.db"`), want: "absolute"},
		"key equals db":          {file: edit(`"/var/lib/lem/permit.key"`, `"/var/lib/lem/cp.db"`), want: "same file"},
		"idle above absolute":    {file: edit(`"24h"`, `"100h"`), want: "exceeds"},
		"zero idle":              {file: edit(`"24h"`, `"0s"`), want: "positive"},
		"reauth window longer":   {file: edit(`"absolute": "72h"`, `"absolute": "72h", "reauth_window": "11m"`), want: "reauth_window"},
		"reauth window zero":     {file: edit(`"absolute": "72h"`, `"absolute": "72h", "reauth_window": "0s"`), want: "reauth_window"},
		"seventeen issuers":      {file: seventeen(goodFile), want: "at most 16"},
		"no issuers": {file: goodFile[:strings.Index(goodFile, `,
  "issuers"`)] + "}", want: "at least one OIDC issuer"},
		"http issuer":          {file: edit(`"https://idp.example.org"`, `"http://idp.example.org"`), want: "https"},
		"issuer with query":    {file: edit(`"https://idp.example.org"`, `"https://idp.example.org?x=1"`), want: "https"},
		"bad slug":             {file: edit(`"corp"`, `"Corp/1"`), want: "slug"},
		"no client id":         {file: edit(`"client_id": "lem"`, `"client_id": ""`), want: "client_id"},
		"secret twice":         {file: edit(`"client_secret_file"`, `"client_secret": "x", "client_secret_file"`), want: "more than once"},
		"unknown field":        {file: edit(`"origin_suffix"`, `"orgin_suffix": "x", "origin_suffix"`), want: "unknown field"},
		"trailing data":        {file: goodFile + "{}", want: "trailing"},
		"env contradicts file": {env: map[string]string{config.EnvPublicOrigin: "https://other.example.org"}, file: goodFile, want: "disagree"},
		"bad duration":         {file: edit(`"24h"`, `"a day"`), want: "session idle"},
		"origin port 443":      {file: edit(`"origin_suffix"`, `"origin_port": 443, "origin_suffix"`), want: "origin port"},
		"signup unknown":       {file: edit(`"allowlist"`, `"invite"`), want: "signup"},
		"signup empty":         {file: edit(`"allowlist"`, `""`), want: "signup is required"},
		"duplicate issuer":     {file: edit(`"email_verified_trusted": true}`, `"email_verified_trusted": true}, {"slug": "corp", "issuer": "https://idp.example.org", "client_id": "lem", "client_secret": "y"}`), want: "twice"},
		// The plans block's shape.
		"plans without free":  {file: edit(`"signup"`, `"plans": {"pro": {"shares": 1}}, "signup"`), want: `must hold "free"`},
		"a second plan":       {file: edit(`"signup"`, `"plans": {"free": {"shares": 1}, "pro": {"shares": 1}}, "signup"`), want: "plans.pro"},
		"empty plans":         {file: edit(`"signup"`, `"plans": {}, "signup"`), want: `must hold "free"`},
		"plan not an object":  {file: edit(`"signup"`, `"plans": {"free": null}, "signup"`), want: "object of limits"},
		"plans not an object": {file: edit(`"signup"`, `"plans": [], "signup"`), want: "plans"},
		"value a fraction":    {file: edit(`"signup"`, `"plans": {"free": {"shares": 2.5}}, "signup"`), want: "whole number"},
		"value negative":      {file: edit(`"signup"`, `"plans": {"free": {"shares": -1}}, "signup"`), want: "whole number"},
		"value a boolean":     {file: edit(`"signup"`, `"plans": {"free": {"warning_page": true}}, "signup"`), want: "whole number"},
		"value an exponent":   {file: edit(`"signup"`, `"plans": {"free": {"shares": 1e3}}, "signup"`), want: "whole number"},
		// Refused, not applied as whichever came last.
		"a limit twice":       {file: edit(`"signup"`, `"plans": {"free": {"shares": 25, "shares": 1000}}, "signup"`), want: `"shares" twice`},
		"a limit twice, case": {file: edit(`"signup"`, `"plans": {"free": {"shares": 25, "Shares": 1000}}, "signup"`), want: `"Shares" twice`},
		"a plan twice":        {file: edit(`"signup"`, `"plans": {"free": {"shares": 1}, "free": {"shares": 2}}, "signup"`), want: `"free" twice`},
		// Refused, not applied as whichever came last; so is any other key written twice,
		// at any depth.
		"plans twice": {file: edit(`"signup"`, `"plans": {"free": {"shares": 25}}, "plans": {"free": {"shares": 1000}}, "signup"`),
			want: `the configuration holds "plans" twice`},
		"plans twice, case": {file: edit(`"signup"`, `"plans": {"free": {"shares": 25}}, "Plans": {"free": {"shares": 1000}}, "signup"`),
			want: `the configuration holds "Plans" twice`},
		"signup twice":             {file: edit(`"signup": "allowlist"`, `"signup": "allowlist", "SignUp": "open"`), want: `"SignUp" twice`},
		"nested twice":             {file: edit(`"idle": "24h"`, `"idle": "24h", "idle": "1h"`), want: `session holds "idle" twice`},
		"issuer twice":             {file: edit(`"client_id": "lem"`, `"client_id": "lem", "Client_ID": "x"`), want: `issuers[0] holds "Client_ID" twice`},
		"abuse contact":            {file: edit(`"signup"`, `"abuse_contact": "abuse at example.org", "signup"`), want: "abuse_contact"},
		"abuse contact2":           {file: edit(`"signup"`, `"abuse_contact": "Abuse <abuse@example.org>", "signup"`), want: "abuse_contact"},
		"staging commit":           {file: edit(`"signup"`, `"staging": {"commit": "abc123"}, "signup"`), want: "staging commit"},
		"staging image":            {file: edit(`"signup"`, `"staging": {"image": "ghcr.io/x@sha256:00"}, "signup"`), want: "staging image"},
		"staging other":            {file: edit(`"signup"`, `"staging": {"enabled": true}, "signup"`), want: "enabled"},
		"engine release rc":        {file: edit(`"signup"`, `"engine_release": "v0.2.2-rc.1", "signup"`), want: "engine_release"},
		"engine release no v":      {file: edit(`"signup"`, `"engine_release": "0.2.2", "signup"`), want: "engine_release"},
		"engine release short":     {file: edit(`"signup"`, `"engine_release": "v0.2", "signup"`), want: "engine_release"},
		"engine release zero lead": {file: edit(`"signup"`, `"engine_release": "v0.02.2", "signup"`), want: "engine_release"},
		"engine release latest":    {file: edit(`"signup"`, `"engine_release": "latest", "signup"`), want: "engine_release"},
		"engine release url":       {file: edit(`"signup"`, `"engine_release": "https://example.org/v0.2.2", "signup"`), want: "engine_release"},
		"engine release file":      {file: edit(`"signup"`, `"engine_release_file": "engine-release", "signup"`), want: "engine_release_file"},
		"engine release space":     {file: edit(`"signup"`, `"engine_release": "v0.2.2 ", "signup"`), want: "engine_release"},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := withFile(c.env, c.file)
			if err == nil || !strings.Contains(err.Error(), c.want) {
				t.Fatalf("got %v, want an error containing %q", err, c.want)
			}
		})
	}
	if _, err := withFile(map[string]string{config.EnvPublicOrigin: "https://app.example.org"}, goodFile); err != nil {
		t.Fatal(err)
	}
	if c, err := withFile(nil, strings.Replace(goodFile, `"signup"`, `"abuse_contact": "abuse@example.org", "signup"`, 1)); err != nil ||
		c.AbuseContact != "abuse@example.org" {
		t.Fatalf("abuse_contact: %+v %v", c, err)
	}
	if c, err := withFile(nil, goodFile); err != nil || c.Staging != nil {
		t.Fatalf("staging without the block: %+v %v", c.Staging, err)
	}
	commit, image := strings.Repeat("a", 40), "sha256:"+strings.Repeat("b", 64)
	st := `"staging": {"commit": "` + commit + `", "image": "` + image + `"}, "signup"`
	if c, err := withFile(nil, strings.Replace(goodFile, `"signup"`, st, 1)); err != nil ||
		c.Staging == nil || c.Staging.Commit != commit || c.Staging.Image != image {
		t.Fatalf("staging: %+v %v", c, err)
	}
	stRuns := `"staging": {"runs": "/etc/lem-control/staging-runs"}, "signup"`
	if c, err := withFile(nil, strings.Replace(goodFile, `"signup"`, stRuns, 1)); err != nil ||
		c.Staging == nil || c.Staging.Runs != "/etc/lem-control/staging-runs" {
		t.Fatalf("staging runs: %+v %v", c, err)
	}
	for _, bad := range []string{"staging-runs", "/etc/../etc/staging-runs"} {
		if _, err := withFile(nil, strings.Replace(goodFile, `"signup"`, `"staging": {"runs": "`+bad+`"}, "signup"`, 1)); err == nil {
			t.Fatalf("staging runs %q accepted", bad)
		}
	}
	if c, err := withFile(nil, strings.Replace(goodFile, `"signup"`, `"staging": {}, "signup"`, 1)); err != nil ||
		c.Staging == nil || c.Staging.Commit != "" {
		t.Fatalf("staging, nothing known: %+v %v", c, err)
	}
	for _, c := range []struct{ file, want string }{
		{goodFile, ""},
		{strings.Replace(goodFile, `"signup"`, `"engine_release": "", "signup"`, 1), ""},
		{strings.Replace(goodFile, `"signup"`, `"engine_release": "v0.2.2", "signup"`, 1), "v0.2.2"},
		{strings.Replace(goodFile, `"signup"`, `"engine_release": "v10.0.123", "signup"`, 1), "v10.0.123"},
	} {
		if c2, err := withFile(nil, c.file); err != nil || c2.EngineRelease != c.want {
			t.Fatalf("engine_release, want %q: %q %v", c.want, c2.EngineRelease, err)
		}
	}
	// An error, not a fallback.
	if _, err := load(map[string]string{config.EnvConfig: "/nope.json"}, nil); err == nil {
		t.Fatal("missing config file accepted")
	}
}

func TestSTUNOnly(t *testing.T) {
	stunOnly := strings.Replace(goodFile, `"signup": "allowlist",`, `"signup": "allowlist",
  "turn": {"urls": ["stun:stun.example.net:3478"]},`, 1)
	c, err := withFile(nil, stunOnly)
	if err != nil {
		t.Fatal(err)
	}
	if len(c.TURN.URLs) != 1 || c.TURN.URLs[0] != "stun:stun.example.net:3478" || c.TURN.Secret != "" {
		t.Fatalf("turn = %+v", c.TURN)
	}
	for name, section := range map[string]string{
		"turn without a secret":  `{"urls": ["stun:stun.example.net:3478", "turn:turn.example.org:3478"]}`,
		"a secret without turn:": `{"urls": ["stun:stun.example.net:3478"], "secret": "s"}`,
	} {
		f := strings.Replace(goodFile, `"signup": "allowlist",`, `"signup": "allowlist", "turn": `+section+`,`, 1)
		if _, err := withFile(nil, f); err == nil || !strings.Contains(err.Error(), "go together") {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestAdminSection(t *testing.T) {
	c, err := withFile(nil, goodFile)
	if err != nil {
		t.Fatal(err)
	}
	if c.Admin.Enabled() {
		t.Fatal("the admin dashboard is on without an admin section")
	}
	on := strings.Replace(goodFile, `"signup": "allowlist",`, `"signup": "allowlist",
  "admin": {"socket": "/run/lem-admin/admin.sock", "ui_dir": "/usr/share/lem-control/admin", "relay_budget": "900GB"},`, 1)
	c, err = withFile(nil, on)
	if err != nil {
		t.Fatal(err)
	}
	if !c.Admin.Enabled() || c.Admin.Socket != "/run/lem-admin/admin.sock" || c.Admin.UIDir != "/usr/share/lem-control/admin" ||
		c.Admin.RelayBudget != 900_000_000_000 {
		t.Fatalf("admin = %+v", c.Admin)
	}
	for name, section := range map[string]string{
		"relative socket":     `{"socket": "admin.sock"}`,
		"unclean socket":      `{"socket": "/run/../run/admin.sock"}`,
		"a TCP address":       `{"socket": "127.0.0.1:8445"}`,
		"long socket":         `{"socket": "/` + strings.Repeat("a", 120) + `"}`,
		"no socket":           `{"ui_dir": "/usr/share/lem-control/admin"}`,
		"relative ui_dir":     `{"socket": "/run/lem-admin/admin.sock", "ui_dir": "admin"}`,
		"bad budget":          `{"socket": "/run/lem-admin/admin.sock", "relay_budget": "lots"}`,
		"socket is the db":    `{"socket": "/var/lib/lem/cp.db"}`,
		"unknown admin field": `{"socket": "/run/lem-admin/admin.sock", "listen": "0.0.0.0:8445"}`,
	} {
		f := strings.Replace(goodFile, `"signup": "allowlist",`, `"signup": "allowlist", "admin": `+section+`,`, 1)
		if _, err := withFile(nil, f); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// Without a plans block every user's sharing would be unlimited.
// the bundle's two choices, and without an abuse mailbox for refused
// reports to name.
func TestSharingNeedsPlansAndAbuseContact(t *testing.T) {
	plans := `"plans": {"free": {"shares": 25}}, "abuse_contact": "abuse@example.test", "signup"`
	withPlans := strings.Replace(goodFile, `"signup"`, plans, 1)
	noContact := strings.Replace(goodFile, `"signup"`, `"plans": {"free": {"shares": 25}}, "signup"`, 1)
	c, err := withFile(nil, goodFile)
	if err != nil || c.Sharing.Enabled {
		t.Fatalf("off by default: %+v %v", c, err)
	}
	for name, tc := range map[string]struct {
		env  map[string]string
		file string
		on   bool
		want string
	}{
		"file on, plans":       {file: strings.Replace(withPlans, `"signup"`, `"sharing": {"enabled": true}, "signup"`, 1), on: true},
		"file off, no plans":   {file: strings.Replace(goodFile, `"signup"`, `"sharing": {"enabled": false}, "signup"`, 1)},
		"env on, plans":        {env: map[string]string{config.EnvSharingEnabled: "true"}, file: withPlans, on: true},
		"file on, no plans":    {file: strings.Replace(goodFile, `"signup"`, `"sharing": {"enabled": true}, "signup"`, 1), want: "needs a plans block"},
		"env on, no plans":     {env: map[string]string{config.EnvSharingEnabled: "true"}, file: goodFile, want: "needs a plans block"},
		"plans named":          {file: strings.Replace(goodFile, `"signup"`, `"sharing": {"enabled": true}, "signup"`, 1), want: "LEM_PLANS=free (the hosted service's limits) or LEM_PLANS=unlimited"},
		"no abuse contact":     {file: strings.Replace(noContact, `"signup"`, `"sharing": {"enabled": true}, "signup"`, 1), want: "needs abuse_contact"},
		"env on, no contact":   {env: map[string]string{config.EnvSharingEnabled: "true"}, file: noContact, want: "LEM_ABUSE_CONTACT"},
		"env not a boolean":    {env: map[string]string{config.EnvSharingEnabled: "maybe"}, file: withPlans, want: "not a boolean"},
		"unknown sharing key":  {file: strings.Replace(withPlans, `"signup"`, `"sharing": {"enabled": true, "public": true}, "signup"`, 1), want: "unknown field"},
		"env contradicts file": {env: map[string]string{config.EnvSharingEnabled: "false"}, file: strings.Replace(withPlans, `"signup"`, `"sharing": {"enabled": true}, "signup"`, 1), want: "disagree"},
	} {
		t.Run(name, func(t *testing.T) {
			c, err := withFile(tc.env, tc.file)
			if tc.want != "" {
				if err == nil || !strings.Contains(err.Error(), tc.want) {
					t.Fatalf("got %v, want an error containing %q", err, tc.want)
				}
				return
			}
			if err != nil || c.Sharing.Enabled != tc.on {
				t.Fatalf("%+v %v", c, err)
			}
		})
	}
}

func TestOwnTabsSwitch(t *testing.T) {
	c, err := withFile(nil, goodFile)
	if err != nil || c.OwnTabsEnabled {
		t.Fatalf("own tabs on by default: %+v %v", c, err)
	}
	for name, tc := range map[string]struct {
		env  map[string]string
		file string
		on   bool
		want string
	}{
		"file on":              {file: strings.Replace(goodFile, `"signup"`, `"own_tabs": {"enabled": true}, "signup"`, 1), on: true},
		"file off":             {file: strings.Replace(goodFile, `"signup"`, `"own_tabs": {"enabled": false}, "signup"`, 1)},
		"env on":               {env: map[string]string{config.EnvOwnTabs: "1"}, file: goodFile, on: true},
		"env not a boolean":    {env: map[string]string{config.EnvOwnTabs: "maybe"}, file: goodFile, want: "not a boolean"},
		"unknown key":          {file: strings.Replace(goodFile, `"signup"`, `"own_tabs": {"enabled": true, "x": 1}, "signup"`, 1), want: "unknown field"},
		"env contradicts file": {env: map[string]string{config.EnvOwnTabs: "false"}, file: strings.Replace(goodFile, `"signup"`, `"own_tabs": {"enabled": true}, "signup"`, 1), want: "disagree"},
	} {
		t.Run(name, func(t *testing.T) {
			c, err := withFile(tc.env, tc.file)
			if tc.want != "" {
				if err == nil || !strings.Contains(err.Error(), tc.want) {
					t.Fatalf("got %v, want an error containing %q", err, tc.want)
				}
				return
			}
			if err != nil || c.OwnTabsEnabled != tc.on {
				t.Fatalf("%+v %v", c, err)
			}
		})
	}
}

func TestSealedNamesSwitch(t *testing.T) {
	c, err := withFile(nil, goodFile)
	if err != nil || c.SealedNames {
		t.Fatalf("sealed names on by default: %+v %v", c, err)
	}
	for name, tc := range map[string]struct {
		env  map[string]string
		file string
		on   bool
		want string
	}{
		"file on":              {file: strings.Replace(goodFile, `"signup"`, `"sealed_names": {"enabled": true}, "signup"`, 1), on: true},
		"file off":             {file: strings.Replace(goodFile, `"signup"`, `"sealed_names": {"enabled": false}, "signup"`, 1)},
		"env on":               {env: map[string]string{config.EnvSealedNames: "1"}, file: goodFile, on: true},
		"env not a boolean":    {env: map[string]string{config.EnvSealedNames: "maybe"}, file: goodFile, want: "not a boolean"},
		"unknown key":          {file: strings.Replace(goodFile, `"signup"`, `"sealed_names": {"enabled": true, "x": 1}, "signup"`, 1), want: "unknown field"},
		"env contradicts file": {env: map[string]string{config.EnvSealedNames: "false"}, file: strings.Replace(goodFile, `"signup"`, `"sealed_names": {"enabled": true}, "signup"`, 1), want: "disagree"},
	} {
		t.Run(name, func(t *testing.T) {
			c, err := withFile(tc.env, tc.file)
			if tc.want != "" {
				if err == nil || !strings.Contains(err.Error(), tc.want) {
					t.Fatalf("got %v, want an error containing %q", err, tc.want)
				}
				return
			}
			if err != nil || c.SealedNames != tc.on {
				t.Fatalf("%+v %v", c, err)
			}
		})
	}
}

func TestLockSwitch(t *testing.T) {
	with := func(file, v string) string {
		return strings.Replace(file, `"signup"`, `"lock": `+v+`, "signup"`, 1)
	}
	below := strings.Replace(goodFile, `"u.example.org"`, `"u.app.example.org"`, 1)
	for name, tc := range map[string]struct {
		env     map[string]string
		file    string
		enabled bool
		on      bool
		want    string
	}{
		"nothing set":          {file: goodFile},
		"file on":              {file: with(goodFile, `{"enabled": true}`), enabled: true, on: true},
		"file off":             {file: with(goodFile, `{"enabled": false}`)},
		"env on":               {env: map[string]string{config.EnvLock: "1"}, file: goodFile, enabled: true, on: true},
		"below the dashboard":  {file: with(below, `{"enabled": true}`), enabled: true},
		"env not a boolean":    {env: map[string]string{config.EnvLock: "maybe"}, file: goodFile, want: "not a boolean"},
		"unknown key":          {file: with(goodFile, `{"enabled": true, "x": 1}`), want: "unknown field"},
		"env contradicts file": {env: map[string]string{config.EnvLock: "false"}, file: with(goodFile, `{"enabled": true}`), want: "disagree"},
	} {
		t.Run(name, func(t *testing.T) {
			c, err := withFile(tc.env, tc.file)
			if tc.want != "" {
				if err == nil || !strings.Contains(err.Error(), tc.want) {
					t.Fatalf("got %v, want an error containing %q", err, tc.want)
				}
				return
			}
			if err != nil || c.LockEnabled != tc.enabled || c.Lock() != tc.on {
				t.Fatalf("%+v %v", c, err)
			}
		})
	}
	if got := config.Unrecognised([]string{"LEM_LOCK=1"}); len(got) != 0 {
		t.Fatalf("LEM_LOCK reported as unrecognised: %v", got)
	}
}

// Retired: any value still loads and LEM_PANES is not reported as unrecognised, so a
// deployment setting it starts as before.
func TestPanesRetired(t *testing.T) {
	on := strings.Replace(goodFile, `"signup"`, `"panes": {"enabled": true}, "signup"`, 1)
	off := strings.Replace(goodFile, `"signup"`, `"panes": {"enabled": false}, "signup"`, 1)
	for name, tc := range map[string]struct {
		env  map[string]string
		file string
	}{
		"file on":              {file: on},
		"file off":             {file: off},
		"env on":               {env: map[string]string{config.EnvPanes: "on"}, file: goodFile},
		"env off":              {env: map[string]string{config.EnvPanes: "off"}, file: goodFile},
		"env not on or off":    {env: map[string]string{config.EnvPanes: "maybe"}, file: goodFile},
		"env contradicts file": {env: map[string]string{config.EnvPanes: "off"}, file: on},
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := withFile(tc.env, tc.file); err != nil {
				t.Fatal(err)
			}
		})
	}
	if got := config.Unrecognised([]string{"LEM_PANES=on"}); len(got) != 0 {
		t.Fatalf("LEM_PANES reported as unrecognised: %v", got)
	}
}

func TestTrustedEmail(t *testing.T) {
	c, err := withFile(nil, strings.Replace(goodFile, `"email_verified_trusted": true}`,
		`"email_verified_trusted": true}, {"slug": "other", "issuer": "https://other.example.org", "client_id": "lem", "client_secret": "s"}`, 1))
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		issuer, email string
		verified      bool
		want          string
	}{
		{"https://idp.example.org", "Ada@Example.COM", true, "ada@example.com"},
		{"https://idp.example.org", "ada@example.com", false, ""},
		{"https://idp.example.org", "", true, ""},
		{"https://other.example.org", "ada@example.com", true, ""},
		{"https://unknown.example.org", "ada@example.com", true, ""},
	} {
		if got := c.TrustedEmail(tc.issuer, tc.email, tc.verified); got != tc.want {
			t.Errorf("TrustedEmail(%q, %q, %v) = %q, want %q", tc.issuer, tc.email, tc.verified, got, tc.want)
		}
	}
}

// The value a GitHub callback's iss must equal: GitHub's metadata names https://github.com/login/oauth.
func TestGitHubAuthIssuer(t *testing.T) {
	for ep, want := range map[config.GitHubEndpoints]string{
		config.Issuer{URL: config.GitHubIssuer}.GitHub():                    "https://github.com/login/oauth",
		{AuthorizeURL: "https://ghe.test/login/oauth/authorize"}:            "https://ghe.test/login/oauth",
		{AuthorizeURL: "https://ghe.test:8443/login/oauth/authorize?x=1#f"}: "https://ghe.test:8443/login/oauth",
		{AuthorizeURL: "https://ghe.test/authorize"}:                        "https://ghe.test",
		{}: "",
	} {
		if got := ep.AuthIssuer(); got != want {
			t.Errorf("%q: got %q, want %q", ep.AuthorizeURL, got, want)
		}
	}
}
