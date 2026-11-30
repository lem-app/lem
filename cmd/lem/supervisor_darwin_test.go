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
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The detached re-run (ADR-0008 §6.1), live on the macOS job: a process of
// its own session with no controlling terminal, TMUX removed, its output in
// a new 0600 log file that is never a symlink's target.
func TestDarwinSpawnDetached(t *testing.T) {
	dir := t.TempDir()
	log := filepath.Join(dir, "Logs", "lem-uninstall-1.log")
	script := `echo "tmux=${TMUX-unset} pane=${TMUX_PANE-unset} keep=${KEEP-unset}"; echo "tty=$(ps -o tty= -p $$ | tr -d ' ')"; ` +
		`echo "pgid=$(ps -o pgid= -p $$ | tr -d ' ') pid=$$"; echo done`
	env := []string{"PATH=/usr/bin:/bin", "TMUX=/x/run/tmux.sock,1,0", "TMUX_PANE=%1", "KEEP=yes"}
	if err := spawnDetached([]string{"/bin/sh", "-c", script}, log, env); err != nil {
		t.Fatal(err)
	}
	var out string
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(50 * time.Millisecond) {
		b, _ := os.ReadFile(log)
		if out = string(b); strings.Contains(out, "done") {
			break
		}
	}
	if !strings.Contains(out, "tmux=unset pane=unset keep=yes") {
		t.Fatalf("environment:\n%s", out)
	}
	if !strings.Contains(out, "tty=??") {
		t.Fatalf("the re-run has a controlling terminal:\n%s", out)
	}
	// setsid: it leads its own process group (and session).
	var pgid, pid string
	for _, f := range strings.Fields(out) {
		if v, ok := strings.CutPrefix(f, "pgid="); ok {
			pgid = v
		}
		if v, ok := strings.CutPrefix(f, "pid="); ok {
			pid = v
		}
	}
	if pgid == "" || pgid != pid {
		t.Fatalf("not its own process group (pgid %q, pid %q):\n%s", pgid, pid, out)
	}
	fi, err := os.Lstat(log)
	if err != nil || fi.Mode().Perm() != 0o600 || !fi.Mode().IsRegular() {
		t.Fatalf("log: %v %v", fi, err)
	}
	// Never an existing file, never through a symlink.
	if err := spawnDetached([]string{"/bin/true"}, log, env); !errors.Is(err, os.ErrExist) {
		t.Fatalf("an existing log: %v", err)
	}
	link := filepath.Join(dir, "Logs", "lem-uninstall-2.log")
	if err := os.Symlink(filepath.Join(dir, "elsewhere"), link); err != nil {
		t.Fatal(err)
	}
	if err := spawnDetached([]string{"/bin/true"}, link, env); err == nil {
		t.Fatal("a log path that is a symlink was followed")
	}
	if _, err := os.Lstat(filepath.Join(dir, "elsewhere")); err == nil {
		t.Fatal("the symlink's target was created")
	}
	if err := spawnDetached([]string{"sh", "-c", "true"}, filepath.Join(dir, "Logs", "x.log"), env); err == nil {
		t.Fatal("a relative program was run")
	}
	// From a test binary, the supervisor never runs anything.
	if err := (detachedLaunchd{}).RunTransient(context.Background(), "x", []string{"/bin/true"}); !errors.Is(err, errTestBinary) {
		t.Fatalf("RunTransient in a test binary: %v", err)
	}
	t.Logf("detached: %s", strings.ReplaceAll(strings.TrimSpace(out), "\n", "; "))
}
