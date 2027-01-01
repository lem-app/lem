// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"path/filepath"
	"time"

	"github.com/lem-app/lem/internal/cp/adminweb"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/cp/relay"
	"github.com/lem-app/lem/internal/cp/server"
	"github.com/lem-app/lem/internal/cp/store"
)

type hubLive struct {
	hub    *live.Hub
	ledger *relay.Ledger
}

func (h hubLive) Counts() adminweb.LiveCounts {
	c := h.hub.Counts()
	return adminweb.LiveCounts{Engines: c.Engines, Browsers: c.Browsers, Connections: c.Connections,
		RelayOnly: c.RelayOnly, Operations: c.Operations}
}

func (h hubLive) OnlineMachines() []string { return h.hub.OnlineMachines() }

func (h hubLive) MachineConnections(id string) (int, int) { return h.hub.MachineConnections(id) }

func (h hubLive) Relay() adminweb.RelayState {
	s := h.ledger.Status()
	return adminweb.RelayState{Enabled: s.Enabled, Allowance: s.Allowance, SharedAllowance: s.SharedAllowance, MachinesAllowance: s.MachinesAllowance,
		FailClosed: s.FailClosed, Alert: s.Alert,
		LastReport: s.LastReport}
}

// A dashboard that cannot start is logged and left off; it never stops the public service.
func startAdmin(ctx context.Context, core *server.Core, started time.Time) func(context.Context) {
	stop, err := openAdmin(ctx, core, started)
	if err != nil {
		slog.Error("lem-control: the admin dashboard is OFF: it could not start; the service runs without it "+
			"(docs/operations/admin-dashboard.md)", "socket", core.Config.Admin.Socket, "err", err)
		return func(context.Context) {}
	}
	return stop
}

func openAdmin(ctx context.Context, core *server.Core, started time.Time) (func(context.Context), error) {
	cfg := core.Config
	if !cfg.Admin.Enabled() {
		return func(context.Context) {}, nil
	}
	reader, err := store.OpenReader(ctx, cfg.DatabasePath)
	if err != nil {
		return nil, err
	}
	h, err := adminweb.New(adminweb.Options{
		Source:              reader,
		Views:               adminweb.AuditViews(core.DB),
		Live:                hubLive{core.Hub, core.Relay},
		Config:              cfg,
		Version:             version(),
		Commit:              commit,
		LatestEngineVersion: server.LatestEngineVersion(version()),
		Started:             started,
		UIDir:               cfg.Admin.UIDir,
	})
	if err != nil {
		reader.Close()
		return nil, err
	}
	// A new access token at each start; never logged.
	token, err := adminweb.WriteToken(filepath.Dir(cfg.Admin.Socket))
	if err != nil {
		reader.Close()
		return nil, err
	}
	l, err := adminweb.Listen(cfg.Admin.Socket)
	if err != nil {
		reader.Close()
		return nil, err
	}
	srv := adminweb.Server(h, token)
	go func() {
		if err := srv.Serve(l); err != nil && !errors.Is(err, http.ErrServerClosed) {
			slog.Error("lem-control: admin dashboard stopped", "err", err)
		}
	}()
	slog.Info("lem-control: admin dashboard listening", "socket", cfg.Admin.Socket)
	return func(sctx context.Context) {
		_ = srv.Shutdown(sctx)
		reader.Close()
	}, nil
}
