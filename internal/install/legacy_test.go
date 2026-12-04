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
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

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

// A move from before v0.1.4 cut short after the old unit was stopped
// leaves the record that it was on; lem uninstall removes it with the rest
// (on macOS too).
func TestLegacyUninstallAfterCutShortMove(t *testing.T) {
	for _, mac := range []bool{false, true} {
		var m *installtest.Machine
		var in *install.Installer
		var from string
		if mac {
			m, in = macInstalled(t, "0.2.0")
			legacify(t, m, "0.2.0")
			from = macRelease(m, "0.3.0")
		} else {
			m = installed(t, "0.1.0")
			legacify(t, m, "0.1.0")
			in, from = m.Installer(), m.Release(spec("0.2.0"))
		}
		install.SetHook(in, func(step string) error {
			if step == "legacy stopped" {
				return fmt.Errorf("killed after %q", step)
			}
			return nil
		})
		if err := in.Update(ctx, install.UpdateOptions{From: from}); err == nil || !strings.Contains(err.Error(), "killed after") {
			t.Fatalf("mac %v: got %v\n%s", mac, err, m.Lines())
		}
		if _, err := os.Lstat(lib(m, legacyOnRecord)); err != nil {
			t.Fatalf("mac %v: no record that the old engine was on: %v", mac, err)
		}
		install.SetHook(in, nil)
		if err := in.Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
			t.Fatalf("mac %v: %v\n%s", mac, err, m.Lines())
		}
		if _, err := os.Lstat(m.L.Lib()); !os.IsNotExist(err) {
			t.Fatalf("mac %v: %s was kept: %v\n%s", mac, m.L.Lib(), err, m.Lines())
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

// oneEngine: exactly one engine, the new one: lem-engine.service (macOS:
// gg.lem.engine, its plist placed) enabled and running version want; the
// pre-v0.1.4 unit stopped, disabled and its file gone.
func oneEngine(t *testing.T, m *installtest.Machine, want, what string) {
	t.Helper()
	newName, oldName := "lem-engine.service", legacyUnit
	if m.Sys.Launchd {
		newName, oldName = enginePlist, legacyPlist
	}
	u, err := m.Sys.Show(ctx, newName)
	if err != nil || u.UnitFileState != "enabled" || u.ActiveState != "active" || m.Sys.Running() != want {
		t.Fatalf("%s: %s %+v %v, running %q, want %s\n%v\n%s", what, newName, u, err, m.Sys.Running(), want, m.Sys.Calls, m.Lines())
	}
	if _, err := os.Lstat(filepath.Join(m.L.UnitDir(), newName)); err != nil {
		t.Fatalf("%s: %v", what, err)
	}
	o, err := m.Sys.Show(ctx, oldName)
	if err != nil || o.ActiveState == "active" || o.UnitFileState == "enabled" || m.Sys.PID(oldName) != 0 {
		t.Fatalf("%s: the old engine %s %+v %v", what, oldName, o, err)
	}
	if _, err := os.Lstat(filepath.Join(m.L.UnitDir(), oldName)); !os.IsNotExist(err) {
		t.Fatalf("%s: %s is still in place: %v", what, oldName, err)
	}
	if _, err := os.Lstat(lib(m, legacyOnRecord)); !os.IsNotExist(err) {
		t.Fatalf("%s: the record that the old engine was on is still there: %v", what, err)
	}
}

// legacyOnRecord is retireLegacy's record in Lib that the old engine was on.
const legacyOnRecord = "engine-on-before-v0.1.4"

// killAfter is a step hook that fails the n-th step (counting from 1),
// recording each step's name.
func killAfter(n int, seen *[]string) func(string) error {
	return func(step string) error {
		*seen = append(*seen, step)
		if len(*seen) == n {
			return fmt.Errorf("killed after %q", step)
		}
		return nil
	}
}

// S2 (review of the rename): an update killed after it retired the old
// unit and before it started the new one, finished by the next lem
// update. Nothing on disk says the old engine was on any more: the resume
// derives it (the version it comes from is pre-v0.1.4, the machine is
// enrolled, and the engine was not off), and starts the new one enabled.
func TestLegacyUpdateResumedAfterRetire(t *testing.T) {
	m := installed(t, "0.1.0")
	legacify(t, m, "0.1.0")
	from := m.Release(spec("0.2.0"))
	in := m.Installer()
	install.SetHook(in, func(step string) error {
		if step == "legacy retired" {
			return fmt.Errorf("killed after %q", step)
		}
		return nil
	})
	if err := in.Update(ctx, install.UpdateOptions{From: from}); err == nil || !strings.Contains(err.Error(), "killed after") {
		t.Fatalf("got %v\n%s", err, m.Lines())
	}
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: from}); err != nil {
		t.Fatalf("the resume: %v\n%s", err, m.Lines())
	}
	oneEngine(t, m, "0.2.0", "lem update after a kill at \"legacy retired\"")
}

// S2: the migration killed after every step it has, by lem install or by
// lem update, on Linux and on macOS, then run again (the same command, or
// the installer, which upgrade.md gives as the recovery) ends with exactly
// one enabled, running engine.
// (Short names: macOS's socket path limit counts the test's temporary
// directory.)
func TestLegacyKilledRuns(t *testing.T) {
	type run func(in *install.Installer, from string) error
	inst := func(in *install.Installer, from string) error {
		return in.Install(ctx, install.InstallOptions{From: from, CP: cp})
	}
	upd := func(in *install.Installer, from string) error {
		return in.Update(ctx, install.UpdateOptions{From: from})
	}
	linux := func(t *testing.T) (*installtest.Machine, *install.Installer, string, string) {
		m := installed(t, "0.1.0")
		legacify(t, m, "0.1.0")
		return m, m.Installer(), m.Release(spec("0.2.0")), "0.2.0"
	}
	mac := func(t *testing.T) (*installtest.Machine, *install.Installer, string, string) {
		m, in := macInstalled(t, "0.2.0")
		legacify(t, m, "0.2.0")
		return m, in, macRelease(m, "0.3.0"), "0.3.0"
	}
	for _, sc := range []struct {
		name         string
		setup        func(t *testing.T) (*installtest.Machine, *install.Installer, string, string)
		first, again run
	}{
		{"linux_install", linux, inst, inst},
		{"linux_update", linux, upd, upd},
		{"linux_update_install", linux, upd, inst},
		{"mac_install", mac, inst, inst},
		{"mac_update", mac, upd, upd},
		{"mac_update_install", mac, upd, inst},
	} {
		t.Run(sc.name, func(t *testing.T) {
			retired, stopped := false, false
			for k := 1; ; k++ {
				m, in, from, want := sc.setup(t)
				var seen []string
				install.SetHook(in, killAfter(k, &seen))
				err := sc.first(in, from)
				if len(seen) < k {
					if err != nil {
						t.Fatalf("uninterrupted: %v\n%s", err, m.Lines())
					}
					oneEngine(t, m, want, "uninterrupted")
					t.Logf("killed after each of %d steps: %s", len(seen), strings.Join(seen, ", "))
					break // every step boundary was tried
				}
				at := seen[k-1]
				retired = retired || at == "legacy retired"
				stopped = stopped || at == "legacy stopped"
				if err == nil || !strings.Contains(err.Error(), "killed after") {
					t.Fatalf("k=%d %q: %v", k, at, err)
				}
				install.SetHook(in, nil)
				if err := sc.again(in, from); err != nil {
					t.Fatalf("k=%d, killed after %q: the next run: %v\n%s", k, at, err, m.Lines())
				}
				oneEngine(t, m, want, fmt.Sprintf("k=%d, killed after %q", k, at))
			}
			if !retired || !stopped {
				t.Fatalf("a step is missing: \"legacy stopped\" %v, \"legacy retired\" %v", stopped, retired)
			}
		})
	}
}

// S2's guard: on macOS the old job off in Login Items (its plist placed,
// not loaded) is off when the update began, and a resume after a kill at
// "legacy retired" does not turn the new engine on (nothing recorded it
// as on).
func TestMacLegacyOffStaysOff(t *testing.T) {
	m, in := macInstalled(t, "0.2.0")
	legacify(t, m, "0.2.0")
	if err := m.Sys.Stop(ctx, legacyPlist); err != nil { // off in Login Items
		t.Fatal(err)
	}
	if err := os.Remove(lib(m, "agent-stopped-itself")); err != nil { // and not revoked
		t.Fatal(err)
	}
	from := macRelease(m, "0.3.0")
	install.SetHook(in, func(step string) error {
		if step == "legacy retired" {
			return fmt.Errorf("killed after %q", step)
		}
		return nil
	})
	if err := in.Update(ctx, install.UpdateOptions{From: from}); err == nil || !strings.Contains(err.Error(), "killed after") {
		t.Fatalf("got %v\n%s", err, m.Lines())
	}
	install.SetHook(in, nil)
	if err := in.Update(ctx, install.UpdateOptions{From: from}); err != nil {
		t.Fatalf("the resume: %v\n%s", err, m.Lines())
	}
	if m.Sys.Running() != "" || m.Sys.Contains("restart "+enginePlist) {
		t.Fatalf("the engine was turned on: running %q, %v", m.Sys.Running(), m.Sys.Calls)
	}
}

// S6 (review of the rename): drop-ins for the old unit are the user's
// changes to the engine, which lem-engine.service would run without. The
// install and the update are refused before anything changes, with where
// to move them. launchd has no drop-ins (a changed plist is
// TestLegacyChangedUnitRefused's case).
func TestLegacyDropInsRefused(t *testing.T) {
	m := installed(t, "0.1.0")
	legacify(t, m, "0.1.0")
	dropins := filepath.Join(m.L.UnitDir(), legacyUnit+".d")
	if err := os.MkdirAll(dropins, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dropins, "override.conf"), []byte("[Service]\nEnvironment=HTTPS_PROXY=http://proxy:3128\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	from := m.Release(spec("0.2.0"))
	snap := m.Snapshot()
	for name, run := range map[string]func() error{
		"install": func() error { return m.Installer().Install(ctx, install.InstallOptions{From: from, CP: cp}) },
		"update":  func() error { return m.Installer().Update(ctx, install.UpdateOptions{From: from}) },
	} {
		err := run()
		if !errors.Is(err, install.ErrNotOurs) || !strings.Contains(err.Error(), "move it to "+filepath.Join(m.L.UnitDir(), "lem-engine.service.d")) {
			t.Fatalf("%s: got %v", name, err)
		}
		if !maps.Equal(snap, m.Snapshot()) || m.Sys.Contains("disable --now "+legacyUnit) {
			t.Fatalf("%s: a refused run changed something: %v", name, m.Sys.Calls)
		}
	}
	// Moved, the installer goes ahead and the drop-ins apply to the engine.
	if err := os.Rename(dropins, filepath.Join(m.L.UnitDir(), "lem-engine.service.d")); err != nil {
		t.Fatal(err)
	}
	if err := m.Installer().Install(ctx, install.InstallOptions{From: from, CP: cp}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	oneEngine(t, m, "0.2.0", "drop-ins moved")
}

// N3 (review of the rename): on a machine not yet moved, a command typed
// in a Lem terminal runs under lem-tmux.service, and one the old engine
// runs under lem-agent.service: both are inside Lem. lem install from the
// old layout's terminal goes ahead (it never re-runs itself) and its
// terminal survives the engine's swap; lem uninstall from the old
// engine's cgroup re-runs outside it.
func TestLegacyInsideLem(t *testing.T) {
	m := installed(t, "0.1.0")
	tmuxPID := m.Sys.PID("lem-tmux.service")
	legacify(t, m, "0.1.0")
	m.Host.Cgroup = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/lem-tmux.service\n"
	if err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.2.0")), CP: cp}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if len(m.Sys.Transient) != 0 || m.Sys.PID("lem-tmux.service") != tmuxPID {
		t.Fatalf("transient %v, tmux pid %d (was %d)", m.Sys.Transient, m.Sys.PID("lem-tmux.service"), tmuxPID)
	}
	oneEngine(t, m, "0.2.0", "installed from a Lem terminal")

	m2 := installed(t, "0.1.0")
	legacify(t, m2, "0.1.0")
	m2.Host.Cgroup = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/" + legacyUnit + "\n"
	snap := m2.Snapshot()
	if err := m2.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatal(err)
	}
	if len(m2.Sys.Transient) != 1 || !maps.Equal(snap, m2.Snapshot()) || m2.Sys.Contains("disable") {
		t.Fatalf("not re-run outside the old engine: transient %v, calls %v", m2.Sys.Transient, m2.Sys.Calls)
	}
}

// N3 on macOS: an ancestor that is gg.lem.agent's PID is inside Lem.
func TestMacLegacyInsideLem(t *testing.T) {
	m, in := macInstalled(t, "0.2.0")
	legacify(t, m, "0.2.0")
	m.Host.Parents = []int{7001, m.Sys.PID(legacyPlist), 50}
	snap := m.Snapshot()
	if err := in.Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatal(err)
	}
	if len(m.Sys.Transient) != 1 || !maps.Equal(snap, m.Snapshot()) {
		t.Fatalf("not re-run detached: transient %v, calls %v", m.Sys.Transient, m.Sys.Calls)
	}
}

// N2 (review of the rename): the machine upgraded before its control
// plane, as upgrade.md has every machine reachable only through Lem do.
// The new engine runs but cannot connect (a v0.1.3 control plane does not
// serve /v1/engine/control); there is no rollback across the rename. The
// run fails (the installer cannot tell this from a release that cannot
// connect), names the likely cause, and leaves exactly one engine,
// enabled and retrying; once the control plane is upgraded it connects,
// and the installer run again succeeds.
func TestLegacyUpgradedBeforeControlPlane(t *testing.T) {
	m := installed(t, "0.1.0")
	legacify(t, m, "0.1.0")
	cpUpgraded := false
	m.Sys.Behave = behave(func(v string) installtest.Engine { return installtest.Engine{Connects: v != "0.2.0" || cpUpgraded} })
	from := m.Release(spec("0.2.0"))
	err := m.Installer().Install(ctx, install.InstallOptions{From: from, CP: cp})
	if !errors.Is(err, install.ErrRollbackFloor) {
		t.Fatalf("got %v\n%s", err, m.Lines())
	}
	for _, want := range []string{
		"did not connect", "no rollback across the rename to Lem Engine (v0.1.4)",
		"the control plane has not been upgraded to v0.1.4 yet; the engine is installed and will connect when it is",
		"enabled and keeps trying",
	} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("the refusal does not say %q:\n%v", want, err)
		}
	}
	oneEngine(t, m, "0.2.0", "machine before control plane")
	if link(t, lib(m, "current")) != "0.2.0" {
		t.Fatal("not on 0.2.0")
	}
	const stale = "control plane has not been upgraded to v0.1.4 yet"
	pid := m.Sys.PID("lem-engine.service")
	for _, p := range []int{0, pid} {
		if status := strings.Join(install.Report(m.L, m.Host, p), "\n"); !strings.Contains(status, stale) {
			t.Errorf("lem status (engine pid %d, not connected) does not say it:\n%s", p, status)
		}
	}
	// The control plane is upgraded: the engine connects (the fake's next
	// start). lem status no longer shows the refusal whose only cause was
	// that it did not connect, and the installer run again finishes cleanly.
	cpUpgraded = true
	if err := m.Sys.Restart(ctx, "lem-engine.service"); err != nil {
		t.Fatal(err)
	}
	pid = m.Sys.PID("lem-engine.service")
	if status := strings.Join(install.Report(m.L, m.Host, pid), "\n"); strings.Contains(status, stale) {
		t.Errorf("lem status still says it with the engine connected:\n%s", status)
	}
	// A status.json that says connected for another process is not taken.
	m.WriteStatus(pid+1000, "connected", time.Now())
	if status := strings.Join(install.Report(m.L, m.Host, pid), "\n"); !strings.Contains(status, stale) {
		t.Errorf("lem status took a status.json of another process:\n%s", status)
	}
	m.WriteStatus(pid, "connected", time.Now())
	if err := m.Installer().Install(ctx, install.InstallOptions{From: from, CP: cp}); err != nil {
		t.Fatalf("the installer again: %v\n%s", err, m.Lines())
	}
	oneEngine(t, m, "0.2.0", "after the control plane")
	// That run found the engine connected and cleared the record: lem
	// status no longer shows it even without the engine's pid.
	if status := strings.Join(install.Report(m.L, m.Host, 0), "\n"); strings.Contains(status, stale) {
		t.Errorf("the installer run again did not clear the record:\n%s", status)
	}
}
