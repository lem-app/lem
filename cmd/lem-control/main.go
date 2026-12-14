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
	"bufio"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/lem-app/lem/internal/cp/admin"
	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/relaymeter"
	"github.com/lem-app/lem/internal/cp/server"
	"github.com/lem-app/lem/internal/cp/stunprobe"
)

func main() {
	if printVersion(os.Args[1:], os.Stdout) || printSchema(os.Args[1:], os.Stdout) {
		return
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	if len(os.Args) > 1 && os.Args[1] == "admin" {
		code := admin.Main(ctx, os.Args[2:], os.LookupEnv, os.ReadFile, os.Stdout, os.Stderr, nil)
		stop()
		os.Exit(code)
	}
	if len(os.Args) > 1 && os.Args[1] == "relay-meter-key" {
		stop()
		os.Exit(relaymeter.KeyMain(os.Stdin, os.Stdout, os.Stderr))
	}
	if len(os.Args) > 1 && os.Args[1] == "relay-meter" {
		code := relaymeter.Main(ctx, os.Args[2:], os.Stderr)
		stop()
		os.Exit(code)
	}
	if len(os.Args) > 1 && os.Args[1] == "stun-probe" {
		code := stunprobe.Main(ctx, os.Args[2:], os.Stdout, os.Stderr, nil)
		stop()
		os.Exit(code)
	}
	if err := run(ctx, os.LookupEnv, os.Environ(), nil); err != nil {
		slog.Error("lem-control", "err", err)
		os.Exit(1)
	}
}

const shutdownGrace = 10 * time.Second

func run(ctx context.Context, env config.Env, environ []string, ready func(http.Handler)) error {
	for _, name := range config.Unrecognised(environ) {
		slog.Warn("lem-control: unrecognised LEM_ variable ignored; misspelt?", "name", name)
	}
	cfg, err := config.Load(env, os.ReadFile)
	if errors.Is(err, config.ErrDisabled) {
		return fmt.Errorf("no configuration: set %s (see internal/cp/config/example.json)", config.EnvConfig)
	}
	if err != nil {
		return err
	}
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stderr, &slog.HandlerOptions{Level: level(cfg.LogLevel)})))
	started := time.Now()
	core, err := server.Open(ctx, cfg, server.Options{Version: version})
	if err != nil {
		return err
	}
	defer core.Close()
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	go core.Run(runCtx)
	stopAdmin := startAdmin(ctx, core, started)
	defer func() {
		sctx, scancel := context.WithTimeout(context.Background(), shutdownGrace)
		defer scancel()
		stopAdmin(sctx)
	}()

	handler := logRequests(core)
	if ready != nil {
		ready(handler)
		<-ctx.Done()
		return nil
	}
	srv := &http.Server{
		Addr:              cfg.Listen,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		// WebSockets are long-lived: no read or write timeout.
		IdleTimeout: 120 * time.Second,
		// 1 MB of headers, so a cookie flood on the shared registrable domain
		// cannot break the dashboard.
		MaxHeaderBytes: 1 << 20,
	}
	errc := make(chan error, 1)
	go func() { errc <- srv.ListenAndServe() }()
	slog.Info("lem-control: listening", "addr", cfg.Listen, "origin", cfg.PublicOrigin)
	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
	}
	slog.Info("lem-control: shutting down")
	sctx, scancel := context.WithTimeout(context.Background(), shutdownGrace)
	defer scancel()
	cancel()
	core.Hub.Close() // engines get 4000 and reconnect to the next process
	if err := srv.Shutdown(sctx); err != nil && !errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	return nil
}

func level(s string) slog.Level {
	switch s {
	case "debug":
		return slog.LevelDebug
	case "warn":
		return slog.LevelWarn
	case "error":
		return slog.LevelError
	}
	return slog.LevelInfo
}

type statusWriter struct {
	http.ResponseWriter
	status int
}

func (w *statusWriter) WriteHeader(code int) {
	w.status = code
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (w *statusWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	h, ok := w.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, errors.New("lem-control: connection cannot be hijacked")
	}
	w.status = http.StatusSwitchingProtocols
	return h.Hijack()
}

// Never the query: sign-in callbacks carry codes there.
func logRequests(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		sw := &statusWriter{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(sw, r)
		slog.Debug("http", "method", r.Method, "host", r.Host, "path", r.URL.Path, "status", sw.status,
			"ms", time.Since(start).Milliseconds())
	})
}
