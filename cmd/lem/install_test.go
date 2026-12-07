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
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/enroll"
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
	return func(io.Reader, io.Writer, string) (*installDeps, error) {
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

// lem install's control-plane flags: the binary enrols to the hosted
// service without --cp (the fake enroller contacts nothing), --cp
// overrides it, --ca-file needs --cp, --no-enroll takes no enrollment flag.
func TestInstallControlPlaneFlags(t *testing.T) {
	m := installtest.NewMachine(t)
	if code, out, stderr := lemWith(fakeDeps(m), "install", "--release-dir", m.Release(releasetest.Spec{Version: "0.1.0", Arch: runtime.GOARCH})); code != 0 ||
		!strings.Contains(out, "enrolling this machine to https://app.lem.gg, the hosted service") {
		t.Fatalf("no --cp: %d\n%s\n%s", code, out, stderr)
	}
	if len(m.Enroll.Origins) != 1 || m.Enroll.Origins[0] != "https://app.lem.gg" {
		t.Fatalf("enrolled to %v", m.Enroll.Origins)
	}
	m = installtest.NewMachine(t)
	if code, _, stderr := lemWith(fakeDeps(m), "install", "--release-dir", m.Release(releasetest.Spec{Version: "0.1.0", Arch: runtime.GOARCH}), "--cp", "https://cp.example/"); code != 0 {
		t.Fatalf("--cp: %d %s", code, stderr)
	}
	if len(m.Enroll.Origins) != 1 || m.Enroll.Origins[0] != "https://cp.example" {
		t.Fatalf("--cp: enrolled to %v", m.Enroll.Origins)
	}
	for _, c := range []struct {
		args []string
		want string
	}{
		{[]string{"--ca-file", "ca.pem"}, "--ca-file needs --cp"},
		{[]string{"--no-enroll", "--cp", "https://cp.example"}, "--no-enroll cannot be combined"},
		{[]string{"--no-enroll", "--expect-issuer", "https://accounts.google.com"}, "--no-enroll cannot be combined"},
		{[]string{"--cp", "http://cp.example"}, "--cp must be an https origin"},
	} {
		code, _, stderr := lemWith(fakeDeps(m), append([]string{"install", "--release-dir", "/nonexistent"}, c.args...)...)
		if code != 2 || !strings.Contains(stderr, c.want) {
			t.Errorf("%v: exit %d, %q", c.args, code, stderr)
		}
	}
	o := install.InstallOptions{CP: "https://cp.example", CAFile: "ca.pem"}
	if err := checkInstallFlags(&o, "", "", ""); err != nil {
		t.Fatalf("--ca-file with --cp: %v", err)
	}
}

// Installed, not enrolled (no person at a terminal): exit 3, not a
// failure; the finishing command on a line of its own, verbatim; pasted,
// it finishes the install.
func TestInstallPendingEnrollment(t *testing.T) {
	m := installtest.NewMachine(t)
	m.Enroll.NeedsTerm = true
	rel := m.Release(releasetest.Spec{Version: "0.1.0", Arch: runtime.GOARCH})
	code, out, stderr := lemWith(fakeDeps(m), "install", "--release-dir", rel)
	cmdline := m.L.CurrentBin() + " install --from " + rel
	if code != exitEnrollPending || stderr != "" || !strings.Contains(out, "\n    "+cmdline+"\n") || strings.Contains(out, "lem install:") {
		t.Fatalf("exit %d\nstdout:\n%s\nstderr:\n%s", code, out, stderr)
	}
	m.Enroll.NeedsTerm = false
	args := strings.Fields(cmdline)[1:]
	if code, out, stderr := lemWith(fakeDeps(m), args...); code != 0 || m.Sys.Running() != "0.1.0" {
		t.Fatalf("the printed command: exit %d\n%s\n%s", code, out, stderr)
	}
}

type declinedEnroller struct{}

func (declinedEnroller) Enroll(context.Context, string) error { return install.ErrEnrollmentDeclined }

// S2: a declined approver is a failure (exit 1) that says what it means,
// not "one step is left" (exit 3); lem enroll's decline maps to it.
func TestInstallDeclinedEnrollment(t *testing.T) {
	m := installtest.NewMachine(t)
	d := func(in io.Reader, out io.Writer, cmd string) (*installDeps, error) {
		deps, err := fakeDeps(m)(in, out, cmd)
		if err == nil {
			deps.enroller = func(string, string, string) install.Enroller { return declinedEnroller{} }
		}
		return deps, err
	}
	rel := m.Release(releasetest.Spec{Version: "0.1.0", Arch: runtime.GOARCH})
	code, out, stderr := lemWith(d, "install", "--release-dir", rel)
	if code != 1 || !strings.Contains(stderr, "lem install: Nothing was enrolled") ||
		!strings.Contains(stderr, "someone else saw it") || strings.Contains(out+stderr, "One step is left") {
		t.Fatalf("exit %d\nstdout:\n%s\nstderr:\n%s", code, out, stderr)
	}
	if err := (&cliEnroller{}).mapErr(enroll.ErrDeclined); !errors.Is(err, install.ErrEnrollmentDeclined) {
		t.Fatalf("lem enroll's decline: %v", err)
	}
}

// ADR-0005 §8.3: given a newer enrollment.json, lem engine run exits 4
// (in the unit's RestartPreventExitStatus) and rewrites nothing; lem status
// says to update.
func TestEngineRunExits4OnANewerEnrollment(t *testing.T) {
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
	code, _, stderr := lem(t, "engine", "run")
	if code != 4 || !strings.Contains(stderr, "run lem update") { // 4 is in the unit's RestartPreventExitStatus
		t.Fatalf("engine run: %d %q", code, stderr)
	}
	if b, _ := os.ReadFile(filepath.Join(path, devstate.EnrollmentFile)); !bytes.Equal(b, newer) {
		t.Fatal("the newer enrollment.json was rewritten")
	}
	if _, err := os.Stat(filepath.Join(path, "state.json")); err == nil {
		t.Fatal("state.json was created")
	}
	if code, out, _ := lem(t, "status"); code != 1 || !strings.Contains(out, "newer engine") {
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
	// state stays 1, what every engine writes and the consent compares;
	// statereads is 3 (an app share, ADR-0013), what the rollback floor reads
	// (ADR-0010 §16 item 10).
	if formats != "format enrollment 1\nformat install 1\nformat state 1\nformat statereads 3\n" {
		t.Fatalf("--formats %q", formats)
	}
	m, err := release.ParseManifest([]byte("lem-release v2\nversion 0.1.0\ncommit " + strings.Repeat("a", 40) + "\ndate 2026-11-28\n" + formats +
		"file " + strings.Repeat("0", 64) + " 1 lem_0.1.0_linux_amd64.tar.gz\n"))
	if err != nil || len(m.Formats) != 4 {
		t.Fatalf("the format lines do not parse: %v", err)
	}
	if n, _ := m.Schema("state"); n != 1 {
		t.Fatalf("format state %d", n)
	}
	if n, _ := m.Reads("state"); n != 3 {
		t.Fatalf("reads state %d", n)
	}
	if code, _, _ := lem(t, "version", "--bogus"); code != 2 {
		t.Fatal("version --bogus")
	}
}

// ADR-0005 §7: lem enroll's closing hint names the installed paths, not a
// foreground lem engine run.
func TestEnrollHint(t *testing.T) {
	b, err := os.ReadFile("enroll.go")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(b), "Start Lem Engine with: lem engine run") || !strings.Contains(string(b), "systemctl --user enable --now lem-engine.service") {
		t.Fatal("the enroll hint")
	}
}

// S-1: install.sh runs `.staging-…/lem install --release-dir .staging-…`
// from the library directory. The relative path is made absolute, so the
// installer recognises its own staging directory: it is not cleaned away
// before the tarball is copied, and is removed only after the install.
func TestRelativeReleaseDir(t *testing.T) {
	m := installtest.NewMachine(t)
	staging := filepath.Join(m.L.Lib(), ".staging-abc123")
	if _, err := releasetest.Write(staging, m.Key, releasetest.Spec{Version: "0.1.0", Arch: runtime.GOARCH}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(staging, ".lem-staging"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Chdir(m.L.Lib())
	if code, out, stderr := lemWith(fakeDeps(m), "install", "--release-dir", ".staging-abc123", "--cp", "https://cp.example"); code != 0 {
		t.Fatalf("exit %d\n%s\n%s", code, out, stderr)
	}
	if _, err := os.Stat(staging); !os.IsNotExist(err) {
		t.Fatalf("install.sh's staging directory was not removed after the install: %v", err)
	}
	if m.Sys.Running() != "0.1.0" {
		t.Fatal("not installed")
	}
}

// S-9: the test helpers that sign releases and fake the system are never
// part of the shipped binary (their init panics at run time too; this
// catches it at build time).
func TestTestHelpersAreNotInTheBinary(t *testing.T) {
	out, err := exec.Command("go", "list", "-deps", "-f", "{{.ImportPath}}", ".").Output()
	if err != nil {
		t.Fatalf("go list: %v", err)
	}
	deps := strings.Fields(string(out))
	if !slices.Contains(deps, "github.com/lem-app/lem/internal/install") {
		t.Fatalf("go list -deps did not list the installer: %v", deps)
	}
	for _, d := range deps {
		if strings.HasSuffix(d, "/releasetest") || strings.HasSuffix(d, "/installtest") {
			t.Errorf("the lem binary depends on %s", d)
		}
	}
}
