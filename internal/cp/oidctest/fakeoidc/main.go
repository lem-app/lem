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

// Command fakeoidc runs the oidctest provider for the end-to-end harness
// (e2e/fakeoidc). Tests only: anyone who can reach it signs in as any
// configured user. It speaks plain HTTP; the harness's TLS terminator
// fronts it at the issuer URL.
//
// Environment:
//
//	FAKE_OIDC_ISSUER         issuer identifier, e.g. https://idp.lem.test (required)
//	FAKE_OIDC_CLIENT_ID      the control plane's client_id (required)
//	FAKE_OIDC_CLIENT_SECRET  its client secret (required)
//	FAKE_OIDC_USERS          JSON array of {sub, email, email_verified, name} (required)
//	FAKE_OIDC_LISTEN         listen address (default :8090)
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
	issuer, err := need("FAKE_OIDC_ISSUER")
	if err != nil {
		return err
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
	addr := os.Getenv("FAKE_OIDC_LISTEN")
	if addr == "" {
		addr = ":8090"
	}
	slog.Info("fakeoidc listening", "addr", addr, "issuer", issuer, "users", len(users))
	srv := &http.Server{Addr: addr, Handler: p.Handler(), ReadHeaderTimeout: 10 * time.Second}
	return srv.ListenAndServe()
}
