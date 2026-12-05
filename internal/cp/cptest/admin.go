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

package cptest

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"

	"github.com/lem-app/lem/internal/cp/admin"
	"github.com/lem-app/lem/internal/cp/config"
)

// ConfigFile writes the core's configuration as a LEM_CONFIG file (once)
// and returns its path: what `lem-control admin` reads to find the
// database and the providers.
func (h *Harness) ConfigFile() string {
	h.T.Helper()
	path := filepath.Join(h.Dir, "cp.json")
	if _, err := os.Stat(path); err == nil {
		return path
	}
	c := h.Core.Config
	type endpoints struct {
		Authorize string `json:"authorize"`
		Token     string `json:"token"`
		API       string `json:"api"`
	}
	type issuer struct {
		Slug                 string     `json:"slug"`
		Kind                 string     `json:"kind"`
		Issuer               string     `json:"issuer"`
		ClientID             string     `json:"client_id"`
		ClientSecret         string     `json:"client_secret"`
		EmailVerifiedTrusted bool       `json:"email_verified_trusted"`
		DisplayName          string     `json:"display_name"`
		Endpoints            *endpoints `json:"endpoints,omitempty"`
	}
	var issuers []issuer
	for _, i := range c.Issuers {
		is := issuer{Slug: i.Slug, Kind: i.Kind, Issuer: i.URL, ClientID: i.ClientID, ClientSecret: i.ClientSecret,
			EmailVerifiedTrusted: i.EmailVerifiedTrusted, DisplayName: i.DisplayName}
		if i.Endpoints != (config.GitHubEndpoints{}) {
			is.Endpoints = &endpoints{i.Endpoints.AuthorizeURL, i.Endpoints.TokenURL, i.Endpoints.APIURL}
		}
		issuers = append(issuers, is)
	}
	turn := map[string]any{"urls": c.TURN.URLs, "secret": c.TURN.Secret, "ttl": c.TURN.TTL.String()}
	if c.TURN.Allowance > 0 {
		turn["allowance"] = strconv.FormatInt(c.TURN.Allowance, 10)
	}
	file := map[string]any{
		"public_origin": c.PublicOrigin, "origin_suffix": c.OriginSuffix, "database_path": c.DatabasePath,
		"permit_key_file": c.PermitKeyFile, "signup": c.SignUp, "trust_proxy_headers": c.TrustProxyHeaders,
		"session": map[string]string{"idle": c.SessionIdle.String(), "absolute": c.SessionAbsolute.String(),
			"reauth_window": c.ReauthWindow.String()},
		"turn":    turn,
		"issuers": issuers,
	}
	if c.Plans != nil {
		file["plans"] = c.Plans
	}
	raw, err := json.Marshal(file)
	if err != nil {
		h.T.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		h.T.Fatal(err)
	}
	return path
}

// Admin runs `lem-control admin args...` against the harness's database,
// in this process but through its own configuration load and database
// handle, as the command does beside a running server. It returns the exit
// code and what it wrote.
func (h *Harness) Admin(args ...string) (code int, stdout, stderr string) {
	h.T.Helper()
	path := h.ConfigFile()
	env := func(k string) (string, bool) {
		if k == config.EnvConfig {
			return path, true
		}
		return "", false
	}
	var out, errb bytes.Buffer
	code = admin.Main(context.Background(), args, env, os.ReadFile, &out, &errb, h.Clock.Now)
	return code, out.String(), errb.String()
}

// MustAdmin is Admin that fails the test unless the command succeeds.
func (h *Harness) MustAdmin(args ...string) string {
	h.T.Helper()
	code, out, errb := h.Admin(args...)
	if code != admin.ExitOK {
		h.T.Fatalf("lem-control admin %v: exit %d: %s%s", args, code, out, errb)
	}
	return out
}
