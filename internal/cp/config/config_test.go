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

package config_test

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"strings"
	"testing"
	"time"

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

// seventeen gives file seventeen issuers.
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

func TestLoadFile(t *testing.T) {
	c, err := withFile(nil, goodFile)
	if err != nil {
		t.Fatal(err)
	}
	if c.PublicOrigin != "https://app.example.org" || c.SessionIdle != 24*time.Hour || c.SessionAbsolute != 72*time.Hour ||
		len(c.Issuers) != 1 || c.Issuers[0].ClientSecret != "s3cret" || !c.Issuers[0].EmailVerifiedTrusted {
		t.Fatalf("%+v", c)
	}
	if c.RedirectURI("corp") != "https://app.example.org/auth/callback/corp" {
		t.Fatal(c.RedirectURI("corp"))
	}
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
	if c.SessionIdle != config.DefaultSessionIdle || c.SessionAbsolute != config.DefaultSessionAbsolute ||
		c.Issuers[0].ClientSecret != "from-env" || c.Issuers[0].EmailVerifiedTrusted || c.Plans != nil {
		t.Fatalf("%+v", c)
	}
}

// The example configuration stays valid. It is the one place Google and
// GitHub are marked authoritative for email: the binary marks no issuer by
// default.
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
	// The plans block: numbers kept as their digits, strings as written
	// (entitlements reads them: TestExamplePlansAreTheTable).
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

// G-02 (ADR-0007 §4): a github issuer at https://github.com with endpoint
// overrides is refused at startup, so no configuration can send
// github.com's identity elsewhere; overrides go with another issuer URL
// only, and then all three are needed.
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
				t.Fatalf("SECURE: got %v, want an error containing %q", err, c.want)
			}
		})
	}
	// S1: no spelling of github.com, nor any host below it, nor another kind
	// there, can claim github.com's identity with other endpoints.
	for _, variant := range []string{"https://github.com/", "https://GitHub.com", "https://github.com:443",
		"https://www.github.com", "https://github.com.", "https://api.github.com", "https://GITHUB.COM:443/",
		"https://github.com/login"} {
		if _, err := withFile(nil, gh(variant, all)); err == nil {
			t.Errorf("SECURE: a github issuer %q with endpoints elsewhere was accepted", variant)
		}
	}
	for _, variant := range []string{"https://www.github.com", "https://api.github.com", "https://github.com/login"} {
		if _, err := withFile(nil, gh(variant, "")); err == nil {
			t.Errorf("SECURE: a github issuer %q was accepted", variant)
		}
	}
	oidcAtGitHub := strings.Replace(goodFile, `"https://idp.example.org"`, `"https://github.com"`, 1)
	if _, err := withFile(nil, oidcAtGitHub); err == nil || !strings.Contains(err.Error(), "must be exactly") {
		t.Errorf("SECURE: an OIDC issuer at github.com: %v", err)
	}
	// The spellings of github.com itself, with no overrides, are github.com,
	// stored as one exact string.
	for _, variant := range []string{"https://github.com/", "https://GitHub.com", "https://github.com:443", "https://github.com."} {
		c, err := withFile(nil, gh(variant, ""))
		if err != nil {
			t.Fatalf("%s: %v", variant, err)
		}
		if c.Issuers[1].URL != config.GitHubIssuer {
			t.Errorf("SECURE: %q is stored as %q", variant, c.Issuers[1].URL)
		}
	}
	// Validate refuses a non-canonical URL however the Config was built.
	c, err := withFile(nil, gh(config.GitHubIssuer, ""))
	if err != nil {
		t.Fatal(err)
	}
	c.Issuers[1].URL = "https://GitHub.com"
	if err := c.Validate(); err == nil || !strings.Contains(err.Error(), "not canonical") {
		t.Errorf("SECURE: a non-canonical issuer URL validated: %v", err)
	}

	// Accepted: github.com with no overrides, and another issuer with all three.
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

// R-2 (ADR-0006 §7.2): signup is required and has no default, so a
// configuration that does not say "allowlist" or "open" never starts a
// control plane that admits anyone by accident.
func TestSignUpIsRequired(t *testing.T) {
	without := strings.Replace(goodFile, `  "signup": "allowlist",
`, "", 1)
	if without == goodFile {
		t.Fatal("fixture lacks signup")
	}
	if _, err := withFile(nil, without); err == nil || !strings.Contains(err.Error(), "signup is required") {
		t.Fatalf("SECURE: a configuration without signup loaded: %v", err)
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
		t.Fatal("SECURE: Validate accepted a configuration without signup")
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

func TestRefused(t *testing.T) {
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
		"http origin":           {file: edit(`"https://app.example.org"`, `"http://app.example.org"`), want: "public origin"},
		"origin with path":      {file: edit(`"https://app.example.org"`, `"https://app.example.org/"`), want: "public origin"},
		"origin upper case":     {file: edit(`"https://app.example.org"`, `"https://App.example.org"`), want: "public origin"},
		"suffix is a PSL entry": {file: edit(`"u.example.org"`, `"github.io"`), want: "origin_suffix_owned"},
		"suffix is an ICANN one": {file: edit(`"u.example.org"`, `"com.au"`), want: "public suffix"},
		"suffix is a TLD":       {file: edit(`"u.example.org"`, `"co.uk"`), want: "public suffix"},
		"single-label suffix":   {file: edit(`"u.example.org"`, `"localhost"`), want: "origin suffix"},
		"dashboard is a label":  {file: edit(`"https://app.example.org"`, `"https://aabcdefghijklmnopqrst.u.example.org"`), want: "resource-origin pattern"},
		"relative db path":      {file: edit(`"/var/lib/lem/cp.db"`, `"cp.db"`), want: "absolute"},
		"key equals db":         {file: edit(`"/var/lib/lem/permit.key"`, `"/var/lib/lem/cp.db"`), want: "same file"},
		"idle above absolute":   {file: edit(`"24h"`, `"100h"`), want: "exceeds"},
		"zero idle":             {file: edit(`"24h"`, `"0s"`), want: "positive"},
		"reauth window longer":  {file: edit(`"absolute": "72h"`, `"absolute": "72h", "reauth_window": "11m"`), want: "reauth_window"},
		"reauth window zero":    {file: edit(`"absolute": "72h"`, `"absolute": "72h", "reauth_window": "0s"`), want: "reauth_window"},
		"seventeen issuers":     {file: seventeen(goodFile), want: "at most 16"},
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
		// The plans block's shape (its keys and values are the
		// entitlements', TestPlansRefused there).
		"plans without free":  {file: edit(`"signup"`, `"plans": {"pro": {"shares": 1}}, "signup"`), want: `must hold "free"`},
		"a second plan":       {file: edit(`"signup"`, `"plans": {"free": {"shares": 1}, "pro": {"shares": 1}}, "signup"`), want: "plans.pro"},
		"empty plans":         {file: edit(`"signup"`, `"plans": {}, "signup"`), want: `must hold "free"`},
		"plan not an object":  {file: edit(`"signup"`, `"plans": {"free": null}, "signup"`), want: "object of limits"},
		"plans not an object": {file: edit(`"signup"`, `"plans": [], "signup"`), want: "plans"},
		"value a fraction":    {file: edit(`"signup"`, `"plans": {"free": {"shares": 2.5}}, "signup"`), want: "whole number"},
		"value negative":      {file: edit(`"signup"`, `"plans": {"free": {"shares": -1}}, "signup"`), want: "whole number"},
		"value a boolean":     {file: edit(`"signup"`, `"plans": {"free": {"warning_page": true}}, "signup"`), want: "whole number"},
		"value an exponent":   {file: edit(`"signup"`, `"plans": {"free": {"shares": 1e3}}, "signup"`), want: "whole number"},
		// SECURE: a limit or a plan written twice is refused, not applied as
		// whichever came last.
		"a limit twice":       {file: edit(`"signup"`, `"plans": {"free": {"shares": 25, "shares": 1000}}, "signup"`), want: `"shares" twice`},
		"a limit twice, case": {file: edit(`"signup"`, `"plans": {"free": {"shares": 25, "Shares": 1000}}, "signup"`), want: `"Shares" twice`},
		"a plan twice":        {file: edit(`"signup"`, `"plans": {"free": {"shares": 1}, "free": {"shares": 2}}, "signup"`), want: `"free" twice`},
		// SECURE: a second plans block, or one whose key differs only in
		// case, is refused, not applied as whichever came last; so is any
		// other key written twice, at any depth.
		"plans twice": {file: edit(`"signup"`, `"plans": {"free": {"shares": 25}}, "plans": {"free": {"shares": 1000}}, "signup"`),
			want: `the configuration holds "plans" twice`},
		"plans twice, case": {file: edit(`"signup"`, `"plans": {"free": {"shares": 25}}, "Plans": {"free": {"shares": 1000}}, "signup"`),
			want: `the configuration holds "Plans" twice`},
		"signup twice":   {file: edit(`"signup": "allowlist"`, `"signup": "allowlist", "SignUp": "open"`), want: `"SignUp" twice`},
		"nested twice":   {file: edit(`"idle": "24h"`, `"idle": "24h", "idle": "1h"`), want: `session holds "idle" twice`},
		"issuer twice":   {file: edit(`"client_id": "lem"`, `"client_id": "lem", "Client_ID": "x"`), want: `issuers[0] holds "Client_ID" twice`},
		"abuse contact":  {file: edit(`"signup"`, `"abuse_contact": "abuse at example.org", "signup"`), want: "abuse_contact"},
		"abuse contact2": {file: edit(`"signup"`, `"abuse_contact": "Abuse <abuse@example.org>", "signup"`), want: "abuse_contact"},
		"staging commit": {file: edit(`"signup"`, `"staging": {"commit": "abc123"}, "signup"`), want: "staging commit"},
		"staging image":  {file: edit(`"signup"`, `"staging": {"image": "ghcr.io/x@sha256:00"}, "signup"`), want: "staging image"},
		"staging other":  {file: edit(`"signup"`, `"staging": {"enabled": true}, "signup"`), want: "enabled"},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := withFile(c.env, c.file)
			if err == nil || !strings.Contains(err.Error(), c.want) {
				t.Fatalf("got %v, want an error containing %q", err, c.want)
			}
		})
	}
	// The same value from the file and the environment is not a contradiction.
	if _, err := withFile(map[string]string{config.EnvPublicOrigin: "https://app.example.org"}, goodFile); err != nil {
		t.Fatal(err)
	}
	// The abuse contact, as written.
	if c, err := withFile(nil, strings.Replace(goodFile, `"signup"`, `"abuse_contact": "abuse@example.org", "signup"`, 1)); err != nil ||
		c.AbuseContact != "abuse@example.org" {
		t.Fatalf("abuse_contact: %+v %v", c, err)
	}
	// Staging: absent in production; present, what it runs, or empty values.
	if c, err := withFile(nil, goodFile); err != nil || c.Staging != nil {
		t.Fatalf("staging without the block: %+v %v", c.Staging, err)
	}
	commit, image := strings.Repeat("a", 40), "sha256:"+strings.Repeat("b", 64)
	st := `"staging": {"commit": "` + commit + `", "image": "` + image + `"}, "signup"`
	if c, err := withFile(nil, strings.Replace(goodFile, `"signup"`, st, 1)); err != nil ||
		c.Staging == nil || c.Staging.Commit != commit || c.Staging.Image != image {
		t.Fatalf("staging: %+v %v", c, err)
	}
	if c, err := withFile(nil, strings.Replace(goodFile, `"signup"`, `"staging": {}, "signup"`, 1)); err != nil ||
		c.Staging == nil || c.Staging.Commit != "" {
		t.Fatalf("staging, nothing known: %+v %v", c, err)
	}
	// A missing config file is an error, not a fallback.
	if _, err := load(map[string]string{config.EnvConfig: "/nope.json"}, nil); err == nil {
		t.Fatal("missing config file accepted")
	}
}

// A STUN-only list (docs/operations/self-host.md, "Relay and STUN"): a
// stun: URL on any host and no secret is a valid deployment without a
// relay; a turn: URL needs the secret, and a secret needs a turn: URL.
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

// The admin dashboard (ADR-0012): off without an admin section; a socket
// path only (no TCP form exists), absolute, short enough for sun_path.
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

// Sharing (ADR-0010) is off unless sharing.enabled or LEM_SHARING_ENABLED
// turns it on. SECURE: it refuses to start without a plans block (with
// none, every user's sharing would be unlimited, ADR-0011 §10.3), naming
// the bundle's two choices, and without an abuse mailbox for refused
// reports to name.
func TestSharing(t *testing.T) {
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

// Own tabs (ADR-0014) are off unless own_tabs.enabled or LEM_OWN_TABS
// turns them on; the two must agree, as every setting's.
func TestOwnTabsSwitch(t *testing.T) {
	c, err := withFile(nil, goodFile)
	if err != nil || c.OwnTabsEnabled {
		t.Fatalf("SECURE: own tabs on by default: %+v %v", c, err)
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

// Workspaces and panes (ADR-0015 step 2) are off unless panes.enabled or
// LEM_PANES turns them on. LEM_PANES takes on and off (lem.env's words) as
// well as a boolean, and agrees with the file by value.
func TestPanesSwitch(t *testing.T) {
	c, err := withFile(nil, goodFile)
	if err != nil || c.PanesEnabled {
		t.Fatalf("panes on by default: %+v %v", c, err)
	}
	on := strings.Replace(goodFile, `"signup"`, `"panes": {"enabled": true}, "signup"`, 1)
	for name, tc := range map[string]struct {
		env  map[string]string
		file string
		on   bool
		want string
	}{
		"file on":              {file: on, on: true},
		"file off":             {file: strings.Replace(goodFile, `"signup"`, `"panes": {"enabled": false}, "signup"`, 1)},
		"env on":               {env: map[string]string{config.EnvPanes: "on"}, file: goodFile, on: true},
		"env off":              {env: map[string]string{config.EnvPanes: "off"}, file: goodFile},
		"env a boolean":        {env: map[string]string{config.EnvPanes: "1"}, file: goodFile, on: true},
		"env on, file on":      {env: map[string]string{config.EnvPanes: "on"}, file: on, on: true},
		"env not on or off":    {env: map[string]string{config.EnvPanes: "maybe"}, file: goodFile, want: "LEM_PANES"},
		"unknown key":          {file: strings.Replace(goodFile, `"signup"`, `"panes": {"enabled": true, "x": 1}, "signup"`, 1), want: "unknown field"},
		"env contradicts file": {env: map[string]string{config.EnvPanes: "off"}, file: on, want: "disagree"},
	} {
		t.Run(name, func(t *testing.T) {
			c, err := withFile(tc.env, tc.file)
			if tc.want != "" {
				if err == nil || !strings.Contains(err.Error(), tc.want) {
					t.Fatalf("got %v, want an error containing %q", err, tc.want)
				}
				return
			}
			if err != nil || c.PanesEnabled != tc.on {
				t.Fatalf("%+v %v", c, err)
			}
		})
	}
}

// TrustedEmail: lower-cased, and only from an issuer marked
// email_verified_trusted that verified it.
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
