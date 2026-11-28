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

package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"

	cpconfig "github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/server"
)

// mountControlCore adds Lem's control core (sign-in, tenants, enrollment;
// internal/cp) under /auth/ and /v1/ beside the upstream handlers.
//
// It is configured by LEM_CONFIG and the LEM_* variables
// (internal/cp/config). With none of them set it does nothing and the
// binary is the upstream signaling server unchanged; with any of them set,
// every setting must be valid or the server does not start.
func mountControlCore(mux *http.ServeMux, logger *slog.Logger) (closeCore func(), err error) {
	for _, name := range cpconfig.Unrecognised(os.Environ()) {
		logger.Warn("control core: unrecognised LEM_ variable ignored; misspelt?", "name", name)
	}
	cfg, err := cpconfig.FromOS()
	if errors.Is(err, cpconfig.ErrDisabled) {
		// Warn, not Info: in this mode the upstream server runs alone,
		// with its unauthenticated endpoints (review: transitional).
		logger.Warn("control core: disabled (no LEM_* settings); serving the upstream signaling server only")
		return func() {}, nil
	}
	if err != nil {
		return nil, err
	}
	core, err := server.Open(context.Background(), cfg, server.Options{})
	if err != nil {
		return nil, err
	}
	for _, p := range server.Prefixes {
		mux.Handle(p, core)
	}
	ctx, stop := context.WithCancel(context.Background())
	go core.Run(ctx) // ends expired sessions and reports them
	return func() {
		stop()
		if err := core.Close(); err != nil {
			logger.Warn("control core: close", "err", err)
		}
	}, nil
}
