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

package relaymeter

import (
	"context"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"strings"
)

// Main is `lem-control relay-meter [flags]`; it returns the exit code.
func Main(ctx context.Context, args []string, stderr io.Writer) int {
	fs := flag.NewFlagSet("relay-meter", flag.ContinueOnError)
	fs.SetOutput(stderr)
	var cfg Config
	var secretFile, cliFile string
	fs.StringVar(&cfg.LogPath, "log", "/var/log/coturn/turn.log", "coturn's log-file")
	fs.StringVar(&cfg.StatePath, "state", "/var/lib/lem-meter/state.json", "the meter's state file")
	fs.StringVar(&cfg.StatusPath, "status", "/var/lib/lem-meter/status", "the status file the TURN host's self-check reads")
	fs.StringVar(&cfg.ReportURL, "report-url", "", "https://<app host>/v1/relay/report")
	fs.StringVar(&cfg.Realm, "realm", "", "coturn's realm")
	fs.StringVar(&cfg.CLIAddr, "cli", "127.0.0.1:5766", "coturn's CLI address")
	fs.StringVar(&secretFile, "secret-file", "/run/secrets/turn-secret", "the TURN secret")
	fs.StringVar(&cliFile, "cli-password-file", "/run/secrets/turn-cli-password", "coturn's cli-password")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	for _, f := range []struct {
		path string
		to   *string
	}{{secretFile, &cfg.Secret}, {cliFile, &cfg.CLIPassword}} {
		raw, err := os.ReadFile(f.path)
		if err != nil {
			fmt.Fprintf(stderr, "relay-meter: %v\n", err)
			return 1
		}
		*f.to = strings.TrimRight(string(raw), "\r\n")
	}
	if !strings.HasPrefix(cfg.ReportURL, "https://") {
		fmt.Fprintln(stderr, "relay-meter: -report-url must be an https:// URL")
		return 2
	}
	slog.SetDefault(slog.New(slog.NewJSONHandler(stderr, nil)))
	m, err := New(cfg)
	if err != nil {
		fmt.Fprintf(stderr, "relay-meter: %v\n", err)
		return 1
	}
	slog.Info("relaymeter: metering", "log", cfg.LogPath, "report_url", cfg.ReportURL)
	if err := m.Run(ctx); err != nil {
		fmt.Fprintf(stderr, "relay-meter: %v\n", err)
		return 1
	}
	return 0
}
