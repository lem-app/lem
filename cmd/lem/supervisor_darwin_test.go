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
	"fmt"
	"os"
	"os/exec"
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

// TestDarwinBootOutHelper is the launchd job of
// TestDarwinRevokedJobBootsItselfOut: it records its run and launchd's
// label for it, then does what lem engine run does when revoked.
func TestDarwinBootOutHelper(t *testing.T) {
	runs := os.Getenv("LEM_TEST_BOOTOUT_RUNS")
	if runs == "" {
		t.Skip("helper process")
	}
	label := os.Getenv("XPC_SERVICE_NAME")
	if f, err := os.OpenFile(runs, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600); err == nil {
		fmt.Fprintln(f, label)
		_ = f.Close()
	}
	bootOutJob(label, os.Stderr)
	os.Exit(exitRevoked)
}

// F9 (owner's checks 2026-12-01), live on the macOS job: a KeepAlive job
// that exits 3 after bootOutJob runs once and is not respawned, and
// launchd gives it its label in XPC_SERVICE_NAME (what stopRevokedJob
// checks). Without the bootout, launchd respawns it every ThrottleInterval.
func TestDarwinRevokedJobBootsItselfOut(t *testing.T) {
	if os.Getenv("LEM_TEST_REQUIRE_LIVE") != "1" {
		t.Skip("live launchd: the macOS job")
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	label := fmt.Sprintf("gg.lem.test.bootout.%d", os.Getpid())
	runs := filepath.Join(dir, "runs")
	plist := filepath.Join(dir, label+".plist")
	body := `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>` + label + `</string>
  <key>ProgramArguments</key>
  <array><string>` + exe + `</string><string>-test.run=^TestDarwinBootOutHelper$</string><string>-test.count=1</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>LEM_TEST_BOOTOUT_RUNS</key><string>` + runs + `</string></dict>
  <key>StandardErrorPath</key><string>` + filepath.Join(dir, "job.log") + `</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>2</integer>
</dict>
</plist>
`
	if err := os.WriteFile(plist, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	target := fmt.Sprintf("gui/%d/%s", os.Getuid(), label)
	t.Cleanup(func() { _ = exec.Command("/bin/launchctl", "bootout", target).Run() })
	if out, err := exec.Command("/bin/launchctl", "bootstrap", fmt.Sprintf("gui/%d", os.Getuid()), plist).CombinedOutput(); err != nil {
		t.Fatalf("bootstrap: %v %s", err, out)
	}
	loaded := func() bool { return exec.Command("/bin/launchctl", "print", target).Run() == nil }
	deadline := time.Now().Add(15 * time.Second)
	for loaded() && time.Now().Before(deadline) {
		time.Sleep(200 * time.Millisecond)
	}
	logged, _ := os.ReadFile(filepath.Join(dir, "job.log"))
	if loaded() {
		got, _ := os.ReadFile(runs)
		t.Fatalf("the job is still loaded 15 s on; runs %q, log %q", got, logged)
	}
	time.Sleep(6 * time.Second) // three ThrottleIntervals: a respawn would show
	got, _ := os.ReadFile(runs)
	if string(got) != label+"\n" {
		t.Fatalf("runs %q, want one run labelled %s (log %q)", got, label, logged)
	}
	if loaded() {
		t.Fatal("the job was loaded again")
	}
	t.Logf("one run, then booted out; its log: %q", strings.TrimSpace(string(logged)))
}
