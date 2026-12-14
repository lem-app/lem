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

package auth

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"strings"

	"golang.org/x/oauth2"

	"github.com/lem-app/lem/internal/cp/config"
)

// OAuth 2.0, not OIDC: no ID token, nonce or iss. The controls are the state
// bound to the preauth cookie, PKCE S256 and the secret-authenticated exchange.
// The token is revoked at once and never stored or logged.

const gitHubTimeout = ProviderTimeout

const maxGitHubBody = 1 << 20

var decimalID = regexp.MustCompile(`^[1-9][0-9]{0,18}$`)

func gitHubOAuth(iss config.Issuer, redirect string) oauth2.Config {
	ep := iss.GitHub()
	return oauth2.Config{
		ClientID:     iss.ClientID,
		ClientSecret: iss.ClientSecret,
		Endpoint:     oauth2.Endpoint{AuthURL: ep.AuthorizeURL, TokenURL: ep.TokenURL, AuthStyle: oauth2.AuthStyleInParams},
		RedirectURL:  redirect,
		// No scopes: a GitHub App's permissions are set on the app.
	}
}

func (s *Service) gitHubIdentity(ctx context.Context, p *provider, code, verifier string) (idClaims, error) {
	tok, err := p.oauth.Exchange(context.WithValue(ctx, oauth2.HTTPClient, s.client), code,
		oauth2.VerifierOption(verifier))
	if err != nil {
		slog.Info("cp: GitHub code exchange failed", "issuer", p.iss.Slug, "err", err)
		return idClaims{}, refuse("code.exchange")
	}
	if tok.AccessToken == "" {
		return idClaims{}, refuse("code.exchange")
	}
	defer s.revokeGitHubToken(ctx, p, tok.AccessToken)

	var user struct {
		ID    json.Number `json:"id"`
		Login string      `json:"login"`
		Name  *string     `json:"name"`
	}
	if err := s.gitHubGet(ctx, p, tok.AccessToken, "/user", &user); err != nil {
		slog.Info("cp: GitHub /user failed", "issuer", p.iss.Slug, "err", err)
		return idClaims{}, refuse("github.user")
	}
	if !decimalID.MatchString(user.ID.String()) {
		return idClaims{}, refuse("github.user_id")
	}
	var emails []struct {
		Email    string `json:"email"`
		Primary  bool   `json:"primary"`
		Verified bool   `json:"verified"`
	}
	if err := s.gitHubGet(ctx, p, tok.AccessToken, "/user/emails", &emails); err != nil {
		slog.Info("cp: GitHub /user/emails failed (does the app have Email addresses: read?)",
			"issuer", p.iss.Slug, "err", err)
		return idClaims{}, refuse("github.emails")
	}
	out := idClaims{Issuer: p.iss.URL, Subject: user.ID.String()}
	// The primary address, verified only if GitHub says so.
	for _, e := range emails {
		if e.Primary {
			out.Email, out.EmailVerified = e.Email, e.Verified
			break
		}
	}
	out.Name = user.Login
	if user.Name != nil && strings.TrimSpace(*user.Name) != "" {
		out.Name = *user.Name
	}
	return out, nil
}

func (s *Service) gitHubGet(ctx context.Context, p *provider, accessToken, path string, v any) error {
	ctx, cancel := context.WithTimeout(ctx, gitHubTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimSuffix(p.iss.GitHub().APIURL, "/")+path, nil)
	if err != nil {
		return err
	}
	gitHubHeaders(req)
	req.Header.Set("Authorization", "Bearer "+accessToken)
	resp, err := s.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxGitHubBody+1))
	if err != nil {
		return err
	}
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("%s: HTTP %d", path, resp.StatusCode)
	}
	if len(body) > maxGitHubBody {
		return fmt.Errorf("%s: answer too large", path)
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	return dec.Decode(v)
}

// A failure is logged, never the token.
func (s *Service) revokeGitHubToken(ctx context.Context, p *provider, accessToken string) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), gitHubTimeout)
	defer cancel()
	body, _ := json.Marshal(map[string]string{"access_token": accessToken})
	u := strings.TrimSuffix(p.iss.GitHub().APIURL, "/") + "/applications/" + url.PathEscape(p.iss.ClientID) + "/token"
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, u, bytes.NewReader(body))
	if err != nil {
		slog.Warn("cp: GitHub token not revoked", "issuer", p.iss.Slug, "err", err)
		return
	}
	gitHubHeaders(req)
	req.Header.Set("Content-Type", "application/json")
	req.SetBasicAuth(p.iss.ClientID, p.iss.ClientSecret)
	resp, err := s.client.Do(req)
	if err != nil {
		slog.Warn("cp: GitHub token not revoked", "issuer", p.iss.Slug, "err", err)
		return
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxGitHubBody))
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		slog.Warn("cp: GitHub token not revoked", "issuer", p.iss.Slug, "status", resp.StatusCode)
	}
}

func gitHubHeaders(req *http.Request) {
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
}
