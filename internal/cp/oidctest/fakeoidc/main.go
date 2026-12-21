// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Tests only: anyone who can reach it signs in as any configured user.
package main

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"time"

	"github.com/lem-app/lem/internal/cp/oidctest"
)

func main() {
	if err := run(); err != nil {
		slog.Error("fakeoidc", "err", err)
		os.Exit(1)
	}
}

func run() error {
	need := func(name string) (string, error) {
		v := os.Getenv(name)
		if v == "" {
			return "", fmt.Errorf("%s is required", name)
		}
		return v, nil
	}
	clientID, err := need("FAKE_OIDC_CLIENT_ID")
	if err != nil {
		return err
	}
	secret, err := need("FAKE_OIDC_CLIENT_SECRET")
	if err != nil {
		return err
	}
	rawUsers, err := need("FAKE_OIDC_USERS")
	if err != nil {
		return err
	}
	addr := os.Getenv("FAKE_OIDC_LISTEN")
	if addr == "" {
		addr = ":8090"
	}
	serve := func(h http.Handler) error {
		srv := &http.Server{Addr: addr, Handler: h, ReadHeaderTimeout: 10 * time.Second}
		return srv.ListenAndServe()
	}
	issuer, err := need("FAKE_OIDC_ISSUER")
	if err != nil {
		return err
	}
	if os.Getenv("FAKE_KIND") == "github" {
		var users []oidctest.GitHubUser
		if err := json.Unmarshal([]byte(rawUsers), &users); err != nil || len(users) == 0 {
			return fmt.Errorf("FAKE_OIDC_USERS: GitHub accounts: %v", err)
		}
		slog.Info("fake GitHub listening", "addr", addr, "issuer", issuer, "accounts", len(users))
		return serve(oidctest.NewGitHub(issuer, clientID, secret, users...).Handler())
	}
	var users []oidctest.User
	if err := json.Unmarshal([]byte(rawUsers), &users); err != nil {
		return fmt.Errorf("FAKE_OIDC_USERS: %w", err)
	}
	if len(users) == 0 {
		return fmt.Errorf("FAKE_OIDC_USERS: no users")
	}
	p, err := oidctest.New(issuer, clientID, secret, users...)
	if err != nil {
		return err
	}
	slog.Info("fakeoidc listening", "addr", addr, "issuer", issuer, "users", len(users))
	return serve(p.Handler())
}
