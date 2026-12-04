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

package install_test

// The installer's migration from the pre-v0.1.4 names (legacy.go; delete
// with it after v0.2). A machine installed by v0.1.3 runs the engine as
// lem-agent.service (macOS: gg.lem.agent), from a version directory whose
// units/ holds the old templates. The installer harness installs a real
// v0.1.3 release (e2e/installer/cases.sh, "legacy"); here legacify turns
// an installed machine into that layout over the fakes.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/install"
	"github.com/lem-app/lem/internal/install/installtest"
)

const (
	legacyUnit  = "lem-agent.service"
	legacyPlist = "gg.lem.agent.plist"
)

// oldNames is what v0.1.3 called the engine in a rendered unit or plist.
var oldNames = strings.NewReplacer(
	"Description=Lem Engine", "Description=Lem host agent",
	" engine run", " agent run",
	"gg.lem.engine", "gg.lem.agent",
	"<string>engine</string>", "<string>agent</string>",
	"engine.log", "agent.log",
)

// legacify gives an installed machine running version v the pre-v0.1.4
// layout: the engine unit (and v's template) under the old name with the
// old contents, recorded in install.json as the installer recorded them,
// the old unit enabled and its engine connected, the new one gone, and the
// old "stopped itself" marker.
func legacify(t *testing.T, m *installtest.Machine, v string) (oldName string) {
	t.Helper()
	newName, oldName := "lem-engine.service", legacyUnit
	if m.Sys.Launchd {
		newName, oldName = "gg.lem.engine.plist", legacyPlist
	}
	if err := m.Sys.DisableNow(ctx, newName); err != nil {
		t.Fatal(err)
	}
	moves := map[string]string{}
	for _, d := range []string{m.L.UnitDir(), lib(m, v+"/units")} {
		from, to := filepath.Join(d, newName), filepath.Join(d, oldName)
		b, err := os.ReadFile(from)
		if err != nil {
			t.Fatal(err)
		}
		old := oldNames.Replace(string(b))
		if old == string(b) {
			t.Fatalf("%s has none of the names to change", from)
		}
		if err := os.WriteFile(to, []byte(old), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(from); err != nil {
			t.Fatal(err)
		}
		h := sha256.Sum256([]byte(old))
		moves[from] = to + "\x00" + hex.EncodeToString(h[:])
	}
	var r map[string]any
	b, err := os.ReadFile(lib(m, "install.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &r); err != nil {
		t.Fatal(err)
	}
	for _, f := range r["files"].([]any) {
		f := f.(map[string]any)
		if to, ok := moves[f["path"].(string)]; ok {
			p, h, _ := strings.Cut(to, "\x00")
			f["path"], f["sha256"] = p, []string{h}
		}
	}
	b, _ = json.MarshalIndent(r, "", "  ")
	if err := os.WriteFile(lib(m, "install.json"), append(b, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := m.Sys.EnableNow(ctx, oldName); err != nil {
		t.Fatal(err)
	}
	m.WriteStatus(m.Sys.PID(oldName), "connected", m.Clock.Now())
	if err := os.WriteFile(lib(m, "agent-stopped-itself"), []byte("old\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	m.Sys.Calls = nil
	m.Out.Reset()
	return oldName
}

func stateFiles(t *testing.T, m *installtest.Machine) map[string]string {
	t.Helper()
	out := map[string]string{}
	for _, n := range []string{"enrollment.json", "state.json"} {
		b, err := os.ReadFile(filepath.Join(m.L.StateDir(), n))
		if err != nil {
			t.Fatal(err)
		}
		out[n] = string(b)
	}
	return out
}

// before reports that call a came before call b.
func before(calls []string, a, b string) bool {
	i, j := -1, -1
	for k, c := range calls {
		if c == a && i < 0 {
			i = k
		}
		if c == b {
			j = k
		}
	}
	return i >= 0 && j > i
}

// lem install of v0.1.4 over a v0.1.3 machine: the old unit is stopped,
// disabled and removed before the new one starts; the enrollment, the
// state and the terminal server are kept; the old version is no rollback
// target; uninstall later removes everything.
func TestLegacyInstallMigrates(t *testing.T) {
	m := installed(t, "0.1.0")
	tmuxPID := m.Sys.PID("lem-tmux.service")
	legacify(t, m, "0.1.0")
	state := stateFiles(t, m)
	if err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.2.0")), CP: cp}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if !before(m.Sys.Calls, "disable --now "+legacyUnit, "enable --now lem-engine.service") {
		t.Fatalf("the old unit was not disabled before the new one started: %v", m.Sys.Calls)
	}
	if _, err := os.Lstat(filepath.Join(m.L.UnitDir(), legacyUnit)); !os.IsNotExist(err) {
		t.Fatalf("%s is still in place: %v", legacyUnit, err)
	}
	if m.Sys.Running() != "0.2.0" || m.Sys.PID(legacyUnit) != 0 || m.Sys.PID("lem-tmux.service") != tmuxPID {
		t.Fatalf("running %s, old pid %d, tmux pid %d (was %d): %v", m.Sys.Running(), m.Sys.PID(legacyUnit), m.Sys.PID("lem-tmux.service"), tmuxPID, m.Sys.Calls)
	}
	if !strings.Contains(m.Read(".config/systemd/user/lem-engine.service"), " engine run") {
		t.Fatal("lem-engine.service was not placed")
	}
	if !maps.Equal(state, stateFiles(t, m)) {
		t.Fatal("the enrollment or the state changed")
	}
	if _, err := os.Lstat(lib(m, "agent-stopped-itself")); !os.IsNotExist(err) {
		t.Fatal("the old marker was left")
	}
	r := record(t, m)
	if r.has(filepath.Join(m.L.UnitDir(), legacyUnit)) || r.Pending != nil || r.Result != "" {
		t.Fatalf("record %+v", r)
	}
	if !strings.Contains(m.Lines(), "called the agent before v0.1.4") {
		t.Fatalf("not said:\n%s", m.Lines())
	}

	// The pre-v0.1.4 version is previous, and never a rollback target.
	snap := m.Snapshot()
	err := m.Installer().Update(ctx, install.UpdateOptions{Rollback: true})
	if !errors.Is(err, install.ErrNoRollbackTarget) || !strings.Contains(err.Error(), "before v0.1.4") {
		t.Fatalf("--rollback to the old version: %v", err)
	}
	if !maps.Equal(snap, m.Snapshot()) {
		t.Fatal("a refused rollback changed the installation")
	}

	// A further update removes the old version directory, old template
	// included.
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.3.0"))}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if _, err := os.Stat(lib(m, "0.1.0")); !os.IsNotExist(err) {
		t.Fatalf("the old version directory was kept: %v", err)
	}
}

// lem update (this binary's) over a v0.1.3 machine, without lem install:
// the new unit is enabled as the old one was, so it starts at the next
// boot too.
func TestLegacyUpdateEnables(t *testing.T) {
	m := installed(t, "0.1.0")
	legacify(t, m, "0.1.0")
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	u, err := m.Sys.Show(ctx, "lem-engine.service")
	if err != nil || u.UnitFileState != "enabled" || m.Sys.Running() != "0.2.0" {
		t.Fatalf("lem-engine.service %+v %v, running %s: %v", u, err, m.Sys.Running(), m.Sys.Calls)
	}
	if _, err := os.Lstat(filepath.Join(m.L.UnitDir(), legacyUnit)); !os.IsNotExist(err) {
		t.Fatalf("%s is still in place: %v", legacyUnit, err)
	}
}

// The update's health check fails and the target is from before v0.1.4:
// no rollback (its units carry the old names); the new version stays,
// started again, and the record says why.
func TestLegacyNoAutomaticRollback(t *testing.T) {
	m := installed(t, "0.1.0")
	legacify(t, m, "0.1.0")
	m.Sys.Behave = behave(func(v string) installtest.Engine {
		return installtest.Engine{Connects: true, CrashLoop: v == "0.2.0"}
	})
	err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))})
	if !errors.Is(err, install.ErrRollbackFloor) || !strings.Contains(err.Error(), "the rename to Lem Engine") {
		t.Fatalf("got %v\n%s", err, m.Lines())
	}
	if link(t, lib(m, "current")) != "0.2.0" {
		t.Fatal("rolled back to a pre-v0.1.4 version")
	}
	if _, err := os.Lstat(filepath.Join(m.L.UnitDir(), legacyUnit)); !os.IsNotExist(err) {
		t.Fatal("the old unit was put back")
	}
	if !m.Sys.Contains("start lem-engine.service") {
		t.Fatalf("the new engine was not started again: %v", m.Sys.Calls)
	}
}

// A pre-v0.1.4 unit file the user changed is not removed, and left in
// place it would run the old engine beside the new one: the install is
// refused, nothing changed, with what to do.
func TestLegacyChangedUnitRefused(t *testing.T) {
	m := installed(t, "0.1.0")
	legacify(t, m, "0.1.0")
	p := filepath.Join(m.L.UnitDir(), legacyUnit)
	if err := os.WriteFile(p, []byte(m.Read(".config/systemd/user/"+legacyUnit)+"# mine\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	from := m.Release(spec("0.2.0"))
	snap := m.Snapshot()
	err := m.Installer().Install(ctx, install.InstallOptions{From: from, CP: cp})
	if !errors.Is(err, install.ErrNotOurs) || !strings.Contains(err.Error(), "systemctl --user disable --now "+legacyUnit) {
		t.Fatalf("got %v", err)
	}
	if !maps.Equal(snap, m.Snapshot()) || m.Sys.Contains("disable --now "+legacyUnit) {
		t.Fatalf("a refused install changed something: %v", m.Sys.Calls)
	}
}

// lem uninstall on a machine still in the pre-v0.1.4 layout: the old unit
// is stopped and removed with the rest, and so is the old version's
// template.
func TestLegacyUninstall(t *testing.T) {
	m := installed(t, "0.1.0")
	legacify(t, m, "0.1.0")
	if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if !m.Sys.Contains("disable --now " + legacyUnit) {
		t.Fatalf("the old unit was not stopped: %v", m.Sys.Calls)
	}
	for _, p := range []string{filepath.Join(m.L.UnitDir(), legacyUnit), lib(m, "0.1.0"), lib(m, "agent-stopped-itself")} {
		if _, err := os.Lstat(p); !os.IsNotExist(err) {
			t.Errorf("%s was kept: %v\n%s", p, err, m.Lines())
		}
	}
}

// macOS: the job gg.lem.agent is booted out and its plist removed; the
// new plist is placed and gg.lem.engine bootstrapped; gg.lem.tmux is not
// touched.
func TestMacLegacyInstallMigrates(t *testing.T) {
	m, in := macInstalled(t, "0.2.0")
	tmuxPID := m.Sys.PID(tmuxPlist)
	legacify(t, m, "0.2.0")
	state := stateFiles(t, m)
	if err := in.Install(ctx, install.InstallOptions{From: macRelease(m, "0.3.0"), CP: cp}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if !before(m.Sys.Calls, "disable --now "+legacyPlist, "restart "+enginePlist) {
		t.Fatalf("gg.lem.agent was not booted out before gg.lem.engine started: %v", m.Sys.Calls)
	}
	if _, err := os.Lstat(filepath.Join(m.L.UnitDir(), legacyPlist)); !os.IsNotExist(err) {
		t.Fatalf("%s is still in place: %v", legacyPlist, err)
	}
	if m.Sys.Running() != "0.3.0" || plistProgram(t, m) != lib(m, "0.3.0/lem") || m.Sys.PID(legacyPlist) != 0 {
		t.Fatalf("running %s, plist %s, old pid %d\n%s", m.Sys.Running(), plistProgram(t, m), m.Sys.PID(legacyPlist), m.Lines())
	}
	tmuxUntouched(t, m, tmuxPID)
	if !maps.Equal(state, stateFiles(t, m)) {
		t.Fatal("the enrollment or the state changed")
	}
	if err := in.Update(ctx, install.UpdateOptions{Rollback: true}); !errors.Is(err, install.ErrNoRollbackTarget) {
		t.Fatalf("--rollback to the old version: %v", err)
	}
}

func TestMacLegacyUninstall(t *testing.T) {
	m, in := macInstalled(t, "0.2.0")
	legacify(t, m, "0.2.0")
	if err := in.Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if !m.Sys.Contains("disable --now " + legacyPlist) {
		t.Fatalf("gg.lem.agent was not booted out: %v", m.Sys.Calls)
	}
	if _, err := os.Lstat(filepath.Join(m.L.UnitDir(), legacyPlist)); !os.IsNotExist(err) {
		t.Fatalf("%s was kept\n%s", legacyPlist, m.Lines())
	}
}
