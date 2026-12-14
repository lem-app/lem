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

//go:build darwin

package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/install"
)

const installOS = "darwin"

func newSupervisor(r install.Runner, l install.Layout) install.Systemd {
	return detachedLaunchd{Systemd: install.NewLaunchd(r, os.Getuid(), l.UnitDir(), install.RealClock{}), layout: l}
}

func newHost() install.Host { return install.DarwinHost{} }

type detachedLaunchd struct {
	install.Systemd
	layout install.Layout
}

func (d detachedLaunchd) RunTransient(_ context.Context, name string, argv []string) error {
	if testing.Testing() {
		return errTestBinary
	}
	return spawnDetached(argv, d.layout.ReRunLog(name), os.Environ())
}

// setsid: no controlling terminal, so no SIGHUP when the pane closes, and outside the tmux job's
// process group, which launchd kills at bootout. TMUX is removed so the re-run sees itself detached.
func spawnDetached(argv []string, log string, env []string) error {
	if len(argv) == 0 || !filepath.IsAbs(argv[0]) {
		return fmt.Errorf("detached re-run: %q is not an absolute path", argv)
	}
	if err := os.MkdirAll(filepath.Dir(log), 0o700); err != nil {
		return err
	}
	pruneReRunLogs(filepath.Dir(log), time.Now())
	out, err := os.OpenFile(log, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return err
	}
	defer out.Close()
	null, err := os.Open(os.DevNull)
	if err != nil {
		return err
	}
	defer null.Close()
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = null, out, out
	cmd.Dir = "/"
	cmd.Env = []string{} // never nil: nil would inherit TMUX
	for _, kv := range env {
		if !strings.HasPrefix(kv, "TMUX=") && !strings.HasPrefix(kv, "TMUX_PANE=") {
			cmd.Env = append(cmd.Env, kv)
		}
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return err
	}
	return cmd.Process.Release()
}

func platformStatus(l install.Layout) []string {
	return install.DarwinReport(context.Background(), newSupervisor(execRunner{}, l), l)
}

func darwinStartHint(l install.Layout) (string, bool) {
	p := filepath.Join(l.UnitDir(), install.EngineLabel+".plist")
	if fi, err := os.Stat(p); err != nil || !fi.Mode().IsRegular() {
		return "", false
	}
	return fmt.Sprintf("Start Lem Engine: launchctl bootstrap gui/%d %s", os.Getuid(), p), true
}

// launchd has no RestartPreventExitStatus, so a revoked engine boots its own job out.
var selfBootout = bootOutJob

// bootout is asynchronous; its SIGTERM is ignored so the exit status stays the caller's.
func bootOutJob(label string, stderr io.Writer) error {
	signal.Ignore(syscall.SIGTERM)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	target := fmt.Sprintf("gui/%d/%s", os.Getuid(), label)
	if out, err := exec.CommandContext(ctx, "/bin/launchctl", "bootout", target).CombinedOutput(); err != nil {
		return fmt.Errorf("launchctl bootout %s: %w %s", target, err, strings.TrimSpace(string(out)))
	}
	sayTo(stderr, "lem: %s booted out: it stays stopped until lem enroll, lem install, lem update or the next login\n", label)
	return nil
}
