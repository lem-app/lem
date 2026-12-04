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
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/install"
)

// bootouts replaces selfBootout for the test and records each call.
func bootouts(t *testing.T, err error) *[]string {
	t.Helper()
	var calls []string
	saved := selfBootout
	t.Cleanup(func() { selfBootout = saved })
	selfBootout = func(label string, _ io.Writer) error {
		calls = append(calls, label)
		return err
	}
	return &calls
}

// F9 (owner's checks 2026-12-01), through lem engine run itself: the
// revoked engine boots its own job out only on exit status 3, only when
// launchd started it as the installer's engine label, and only with the
// revoked record on disk; it records first that it stopped itself.
func TestRevokedEngineBootsItsJobOutOnlyUnderItsLabel(t *testing.T) {
	path := stateHome(t)
	l := layoutFrom(environment())
	if err := os.MkdirAll(l.Lib(), 0o700); err != nil {
		t.Fatal(err)
	}
	d, err := devstate.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	calls := bootouts(t, nil)

	// Not revoked (not enrolled: exit 1), under the label: nothing.
	t.Setenv("XPC_SERVICE_NAME", install.EngineLabel)
	if code, _, _ := lem(t, "engine", "run"); code == exitRevoked || len(*calls) != 0 || install.StoppedItself(l) {
		t.Fatalf("exit %d, bootouts %q, marker %v", code, *calls, install.StoppedItself(l))
	}
	if err := d.MarkRevoked(); err != nil {
		t.Fatal(err)
	}
	// Revoked, but not launchd's gg.lem.engine (run by hand, another job).
	for _, v := range []string{"", "0", "application.com.apple.Terminal.1", install.EngineLabel + ".x"} {
		t.Setenv("XPC_SERVICE_NAME", v)
		if code, _, _ := lem(t, "engine", "run"); code != exitRevoked || len(*calls) != 0 || install.StoppedItself(l) {
			t.Fatalf("XPC_SERVICE_NAME=%q: exit %d, bootouts %q", v, code, *calls)
		}
	}
	// Revoked, launchd's gg.lem.engine: one bootout of that label, marker first.
	t.Setenv("XPC_SERVICE_NAME", install.EngineLabel)
	if code, _, _ := lem(t, "engine", "run"); code != exitRevoked || !slices.Equal(*calls, []string{install.EngineLabel}) || !install.StoppedItself(l) {
		t.Fatalf("exit %d, bootouts %q, marker %v", code, *calls, install.StoppedItself(l))
	}
}

// N4: a failed bootout leaves no marker (the job is still loaded), and
// without the revoked record there is no bootout at all: launchd's
// respawning is what the health check reads then.
func TestRevokedEngineKeepsRespawningWhenItCannotStopCleanly(t *testing.T) {
	path := stateHome(t)
	l := layoutFrom(environment())
	if err := os.MkdirAll(l.Lib(), 0o700); err != nil {
		t.Fatal(err)
	}
	d, err := devstate.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := d.MarkRevoked(); err != nil {
		t.Fatal(err)
	}
	t.Setenv("XPC_SERVICE_NAME", install.EngineLabel)
	calls := bootouts(t, errors.New("launchctl failed"))
	if code, _, stderr := lem(t, "engine", "run"); code != exitRevoked || len(*calls) != 1 || install.StoppedItself(l) || !strings.Contains(stderr, "keeps restarting") {
		t.Fatalf("exit %d, bootouts %q, marker %v, stderr %q", code, *calls, install.StoppedItself(l), stderr)
	}
	// No Lib (the marker cannot be written): no bootout.
	if err := os.RemoveAll(l.Lib()); err != nil {
		t.Fatal(err)
	}
	*calls = nil
	if code, _, _ := lem(t, "engine", "run"); code != exitRevoked || len(*calls) != 0 {
		t.Fatalf("exit %d, bootouts %q", code, *calls)
	}
	// No revoked record (its write failed after a 4010, so Run returned
	// exit 3 without one): stopRevokedJob checks the record itself.
	if err := os.MkdirAll(l.Lib(), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(path, devstate.RevokedFile)); err != nil {
		t.Fatal(err)
	}
	stopRevokedJob(io.Discard)
	if len(*calls) != 0 || install.StoppedItself(l) {
		t.Fatalf("booted out without the revoked record: %q", *calls)
	}
}

// S2: after re-enrolment, lem enroll starts a job the revoked engine booted
// out itself, and leaves alone one that is off without the marker (the
// user turned Lem off in Login Items, F7).
func TestAfterEnrollStartsOnlyAJobThatStoppedItself(t *testing.T) {
	home := t.TempDir()
	l := install.Layout{OS: "darwin", Home: home, ConfigHome: filepath.Join(home, ".config"), StateHome: filepath.Join(home, ".local", "state")}
	for _, d := range []string{l.UnitDir(), l.Lib()} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(l.UnitDir(), install.EngineLabel+".plist"), []byte("<plist/>"), 0o600); err != nil {
		t.Fatal(err)
	}
	var started int
	var startErr error
	saved := startEngineJob
	t.Cleanup(func() { startEngineJob = saved })
	startEngineJob = func(install.Layout) error { started++; return startErr }

	// Off without the marker: not started.
	if out := afterEnroll(l); started != 0 || strings.HasPrefix(out, "Started") {
		t.Fatalf("started %d: %q", started, out)
	}
	// Stopped itself, the start fails: the marker stays for install/update.
	if err := install.MarkStoppedItself(l); err != nil {
		t.Fatal(err)
	}
	startErr = errors.New("bootstrap failed")
	if out := afterEnroll(l); started != 1 || !install.StoppedItself(l) || !strings.Contains(out, "launchctl bootstrap") ||
		!strings.Contains(out, "turned off in System Settings > General > Login Items & Extensions") {
		t.Fatalf("started %d, marker %v: %q", started, install.StoppedItself(l), out)
	}
	// Stopped itself: started, marker cleared.
	startErr = nil
	if out := afterEnroll(l); started != 2 || install.StoppedItself(l) || !strings.HasPrefix(out, "Started Lem Engine") {
		t.Fatalf("started %d, marker %v: %q", started, install.StoppedItself(l), out)
	}
}
