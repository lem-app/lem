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

// The one seam between the platforms (ADR-0008 §4.2): on macOS the
// installer drives launchd (LaunchAgents in gui/<uid>) and reads the host
// through getfsstat and sysctl.

// installOS is the installer's Layout.OS.
const installOS = "darwin"

func newSupervisor(r install.Runner, l install.Layout) install.Systemd {
	return detachedLaunchd{Systemd: install.NewLaunchd(r, os.Getuid(), l.UnitDir(), install.RealClock{}), layout: l}
}

func newHost() install.Host { return install.DarwinHost{} }

// detachedLaunchd is launchd plus what launchctl has no command for: the
// re-run, outside the terminal server, of a command typed in a Lem
// terminal (ADR-0008 §6.1, Linux's systemd-run --user). It lives here
// because nothing below main executes a command.
type detachedLaunchd struct {
	install.Systemd
	layout install.Layout
}

// RunTransient starts argv detached, its output in layout.ReRunLog(name),
// and returns without waiting for it.
func (d detachedLaunchd) RunTransient(_ context.Context, name string, argv []string) error {
	if testing.Testing() {
		return errTestBinary
	}
	return spawnDetached(argv, d.layout.ReRunLog(name), os.Environ())
}

// spawnDetached starts argv in a session of its own (setsid: no
// controlling terminal, so no SIGHUP when the pane closes, and outside the
// tmux job's process group, which is what launchd kills at its bootout),
// stdin /dev/null, stdout and stderr to log, a new file (O_EXCL, never
// through a symlink, 0600), and TMUX removed from its environment. It does
// not wait. The installer re-run there sees itself detached (DarwinHost.
// Detached) and does not re-run again.
func spawnDetached(argv []string, log string, env []string) error {
	if len(argv) == 0 || !filepath.IsAbs(argv[0]) {
		return fmt.Errorf("detached re-run: %q is not an absolute path", argv)
	}
	// ~/Library/Logs is there on every Mac; made private if not.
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

// platformStatus is lem status's macOS lines (ADR-0008 §6.8).
func platformStatus(l install.Layout) []string {
	return install.DarwinReport(context.Background(), newSupervisor(execRunner{}, l), l)
}

// darwinStartHint is how to start the agent of a machine lem install set up,
// after lem enroll.
func darwinStartHint(l install.Layout) (string, bool) {
	p := filepath.Join(l.UnitDir(), "gg.lem.agent.plist")
	if fi, err := os.Stat(p); err != nil || !fi.Mode().IsRegular() {
		return "", false
	}
	return fmt.Sprintf("Start the agent: launchctl bootstrap gui/%d %s", os.Getuid(), p), true
}

// agentJob is the agent's launchd label; launchd puts a job's label in its
// XPC_SERVICE_NAME.
const agentJob = "gg.lem.agent"

// stopRevokedJob runs after lem agent run decided on exit status 3
// (revoked). launchd has no RestartPreventExitStatus: KeepAlive respawned a
// revoked agent every 30 s, each run logging, without end (owner's checks
// 2026-12-01, F9; ADR-0008 §12 Q4). Started by launchd as gg.lem.agent, the
// agent boots its own job out, so it stays stopped until the next login
// (when it runs once and does this again) or lem install / update. That is
// Linux's behaviour: a unit RestartPreventExitStatus stopped runs once again
// at the next boot. Run by hand, it does nothing.
func stopRevokedJob(stderr io.Writer) {
	if os.Getenv("XPC_SERVICE_NAME") == agentJob {
		bootOutJob(agentJob, stderr)
	}
}

// bootOutJob asks launchd to boot this process's own job out. bootout is
// asynchronous: launchd sends the job SIGTERM, which is ignored so that the
// exit status stays the one the caller is about to return.
func bootOutJob(label string, stderr io.Writer) {
	signal.Ignore(syscall.SIGTERM)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	target := fmt.Sprintf("gui/%d/%s", os.Getuid(), label)
	if out, err := exec.CommandContext(ctx, "/bin/launchctl", "bootout", target).CombinedOutput(); err != nil {
		sayTo(stderr, "lem: launchctl bootout %s: %v %s\n", target, err, strings.TrimSpace(string(out)))
		return
	}
	sayTo(stderr, "lem: %s booted out: it stays stopped until the next login or lem install\n", label)
}
