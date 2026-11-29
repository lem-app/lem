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
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/agent/devstate"
	"github.com/lem-app/lem/internal/install"
	"github.com/lem-app/lem/internal/install/installtest"
	"github.com/lem-app/lem/internal/release"
	"github.com/lem-app/lem/internal/release/releasetest"
)

// ADR-0005 §11.1: no test can drive the real system through the production
// wiring. In a test binary productionDeps and the command runner refuse,
// so `lem uninstall --yes` changes nothing even with a HOME that holds an
// installation.
func TestProductionWiringRefusesInTests(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", "")
	t.Setenv("XDG_STATE_HOME", "")
	canary := filepath.Join(home, ".local", "lib", "lem", "0.1.0", "lem")
	if err := os.MkdirAll(filepath.Dir(canary), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(canary, []byte("x"), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"uninstall", "--yes"}, {"install", "--from", t.TempDir()}, {"update", "--rollback"}} {
		code, _, stderr := lem(t, args...)
		if code != 1 || !strings.Contains(stderr, "test binary") {
			t.Errorf("%v: exit %d, %q", args, code, stderr)
		}
	}
	if _, err := os.Stat(canary); err != nil {
		t.Fatal("a test reached the real installer")
	}
	if _, _, _, err := (execRunner{}).Run(context.Background(), []string{"true"}); !errors.Is(err, errTestBinary) {
		t.Fatalf("the command runner ran in a test binary: %v", err)
	}
}

func fakeDeps(m *installtest.Machine) depsFunc {
	return func(io.Reader, io.Writer) (*installDeps, error) {
		return &installDeps{
			env: m.Env, euid: os.Geteuid(), self: m.L.CurrentBin(), keys: releasetest.KeySet(m.Key),
			systemd: m.Sys, runner: m.Runner, host: m.Host, clock: m.Clock, prompt: m.Prompt,
			enroller: func(string, string, string) install.Enroller { return m.Enroll },
		}, nil
	}
}

func lemWith(d depsFunc, args ...string) (int, string, string) {
	var out, errb bytes.Buffer
	code := runWith(d, args, strings.NewReader(""), &out, &errb)
	return code, out.String(), errb.String()
}

// The three commands are wired to the installer with their flags.
func TestInstallCommands(t *testing.T) {
	m := installtest.NewMachine(t)
	d := fakeDeps(m)
	v1 := m.Release(releasetest.Spec{Version: "0.1.0", Arch: runtime.GOARCH})
	if code, out, stderr := lemWith(d, "install", "--release-dir", v1, "--cp", "https://cp.example"); code != 0 {
		t.Fatalf("install: %d\n%s\n%s", code, out, stderr)
	}
	v2 := m.Release(releasetest.Spec{Version: "0.2.0", Arch: runtime.GOARCH})
	if code, out, _ := lemWith(d, "update", "--from", v2, "--check"); code != 0 || !strings.Contains(out, "an update is available") {
		t.Fatalf("update --check: %d %q", code, out)
	}
	if code, _, stderr := lemWith(d, "update", "--from", v2, "--version", "v0.3.0"); code != 1 || !strings.Contains(stderr, "not 0.3.0") {
		t.Fatalf("update --version: %d %q", code, stderr)
	}
	if code, _, stderr := lemWith(d, "update", "--from", v2); code != 0 {
		t.Fatalf("update: %d %q", code, stderr)
	}
	if code, _, stderr := lemWith(d, "update"); code != 1 || !strings.Contains(stderr, "--from DIR") {
		t.Fatalf("update without --from: %d %q", code, stderr)
	}
	if code, _, stderr := lemWith(d, "uninstall"); code != 1 || !strings.Contains(stderr, "not uninstalled") {
		t.Fatalf("uninstall unattended without --yes: %d %q", code, stderr)
	}
	if code, _, stderr := lemWith(d, "uninstall", "--yes"); code != 0 {
		t.Fatalf("uninstall: %d %q", code, stderr)
	}
	for _, args := range [][]string{{"install", "extra"}, {"update", "--nope"}, {"uninstall", "--from"}} {
		if code, _, _ := lemWith(d, args...); code != 2 {
			t.Errorf("%v: exit %d", args, code)
		}
	}
}

// ADR-0005 §8.3: given a newer enrollment.json, lem agent run exits 4
// (in the unit's RestartPreventExitStatus) and rewrites nothing; lem status
// says to update.
func TestAgentRunExits4OnANewerEnrollment(t *testing.T) {
	path := stateHome(t)
	d, err := devstate.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	k, _ := devstate.GenerateKey()
	if err := d.SaveKey(k); err != nil {
		t.Fatal(err)
	}
	newer := []byte(`{"schema":2,"cp_origin":"https://lem.example","added_in_v2":[]}`)
	if err := d.WriteFile(devstate.EnrollmentFile, newer); err != nil {
		t.Fatal(err)
	}
	code, _, stderr := lem(t, "agent", "run")
	if code != 4 || !strings.Contains(stderr, "run lem update") { // 4 is in the unit's RestartPreventExitStatus
		t.Fatalf("agent run: %d %q", code, stderr)
	}
	if b, _ := os.ReadFile(filepath.Join(path, devstate.EnrollmentFile)); !bytes.Equal(b, newer) {
		t.Fatal("the newer enrollment.json was rewritten")
	}
	if _, err := os.Stat(filepath.Join(path, "state.json")); err == nil {
		t.Fatal("state.json was created")
	}
	if code, out, _ := lem(t, "status"); code != 1 || !strings.Contains(out, "newer agent") {
		t.Fatalf("status: %d %q", code, out)
	}
}

// lem version prints the key IDs (R-10, R-11) and the format lines the
// release manifest states (§5.2).
func TestVersion(t *testing.T) {
	stateHome(t)
	code, out, _ := lem(t, "version")
	if code != 0 || !strings.HasPrefix(out, "lem dev (commit unknown)") || !strings.Contains(out, "release keys:") {
		t.Fatalf("%d %q", code, out)
	}
	_, keys, _ := lem(t, "version", "--keys")
	if got := strings.Fields(keys); !slices.Equal(got, release.Pinned().IDs()) && !(len(got) == 0 && len(release.Pinned().IDs()) == 0) {
		t.Fatalf("--keys %q", keys)
	}
	_, formats, _ := lem(t, "version", "--formats")
	if formats != "format enrollment 1\nformat install 1\nformat state 1\n" {
		t.Fatalf("--formats %q", formats)
	}
	m, err := release.ParseManifest([]byte("lem-release v1\nversion 0.1.0\ncommit " + strings.Repeat("a", 40) + "\ndate 2026-11-28\n" + formats +
		"file " + strings.Repeat("0", 64) + " 1 lem_0.1.0_linux_amd64.tar.gz\n"))
	if err != nil || len(m.Formats) != 3 {
		t.Fatalf("the format lines do not parse: %v", err)
	}
	if code, _, _ := lem(t, "version", "--bogus"); code != 2 {
		t.Fatal("version --bogus")
	}
}

// ADR-0005 §7: lem enroll's closing hint names the installed paths, not a
// foreground lem agent run.
func TestEnrollHint(t *testing.T) {
	b, err := os.ReadFile("enroll.go")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(b), "Start the agent with: lem agent run") || !strings.Contains(string(b), "systemctl --user enable --now lem-agent.service") {
		t.Fatal("the enroll hint")
	}
}
