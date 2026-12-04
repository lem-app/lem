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

import (
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/install"
	"github.com/lem-app/lem/internal/install/installtest"
	"github.com/lem-app/lem/internal/release/releasetest"
)

// ADR-0008 phase 2 over the launchd fake (installtest Launchd): update,
// its health check and rollback (P2.1, P2.2), the detached re-run and
// "inside Lem" by ancestry (P2.3), lem status's macOS lines (P2.4).

const (
	enginePlist = "gg.lem.engine.plist"
	tmuxPlist   = "gg.lem.tmux.plist"
)

// macInstalled is a Mac with version v installed, enrolled and healthy.
func macInstalled(t *testing.T, v string) (*installtest.Machine, *install.Installer) {
	t.Helper()
	m, in := macMachine(t)
	if err := in.Install(ctx, install.InstallOptions{From: macRelease(m, v), CP: cp}); err != nil {
		t.Fatalf("install %s: %v\n%s", v, err, m.Lines())
	}
	return m, in
}

func macReleaseT(m *installtest.Machine, v string, tpl releasetest.Templates) string {
	return m.Release(releasetest.Spec{Version: v, OS: "darwin", Templates: tpl})
}

// plistProgram is ProgramArguments[0] of the placed engine plist.
func plistProgram(t *testing.T, m *installtest.Machine) string {
	t.Helper()
	p := m.Read("Library/LaunchAgents/" + enginePlist)
	_, rest, ok := strings.Cut(p, "<array><string>")
	if !ok {
		t.Fatalf("no ProgramArguments in:\n%s", p)
	}
	prog, _, _ := strings.Cut(rest, "</string>")
	return prog
}

// tmuxUntouched: the terminal server was neither booted out nor restarted.
func tmuxUntouched(t *testing.T, m *installtest.Machine, pid int) {
	t.Helper()
	if m.Sys.PID(tmuxPlist) != pid || m.Sys.Contains("restart "+tmuxPlist) || m.Sys.Contains("stop "+tmuxPlist) || m.Sys.Contains("disable --now "+tmuxPlist) {
		t.Fatalf("gg.lem.tmux was restarted (pid %d, was %d): %v", m.Sys.PID(tmuxPlist), pid, m.Sys.Calls)
	}
}

// P2.2: lem update on macOS. The engine's plist is re-rendered to name the
// new V/lem and the engine job booted out and bootstrapped (launchd runs
// the plist's program, not current/lem, so an update that left the old
// plist would keep running the old version and fail its health check).
// gg.lem.tmux is never restarted, though tmux.conf changed: that waits for
// the next login or --restart-terminals, which restarts it.
func TestMacUpdate(t *testing.T) {
	m, in := macInstalled(t, "0.2.0")
	tmuxPID := m.Sys.PID(tmuxPlist)
	next := releasetest.DarwinTemplates()
	next.Conf = "set -s exit-empty off\nset -g history-limit 20000\n"
	m.Out.Reset()
	if err := in.Update(ctx, install.UpdateOptions{From: macReleaseT(m, "0.3.0", next)}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if link(t, lib(m, "current")) != "0.3.0" || link(t, lib(m, "previous")) != "0.2.0" || m.Sys.Running() != "0.3.0" {
		t.Fatalf("current %s previous %s running %s\n%s", link(t, lib(m, "current")), link(t, lib(m, "previous")), m.Sys.Running(), m.Lines())
	}
	if got := plistProgram(t, m); got != lib(m, "0.3.0/lem") {
		t.Fatalf("the engine plist runs %s", got)
	}
	if !m.Sys.Contains("restart " + enginePlist) {
		t.Fatalf("the engine job was not booted out and in: %v", m.Sys.Calls)
	}
	if !strings.Contains(m.Read(".config/lem/tmux.conf"), "20000") {
		t.Fatal("the new tmux.conf was not placed")
	}
	tmuxUntouched(t, m, tmuxPID)
	if out := m.Lines(); !strings.Contains(out, "terminal server restart pending") || !strings.Contains(out, "lem update --restart-terminals") {
		t.Fatalf("no pending note:\n%s", out)
	}
	r := record(t, m)
	if r.Pending != nil || r.Result != "" || !r.has(filepath.Join(m.Home, "Library/LaunchAgents", enginePlist)) {
		t.Fatalf("record %+v", r)
	}
	// lem install over another version is the same update.
	if err := in.Install(ctx, install.InstallOptions{From: macRelease(m, "0.4.0")}); err != nil {
		t.Fatalf("install over 0.3.0: %v\n%s", err, m.Lines())
	}
	if m.Sys.Running() != "0.4.0" || plistProgram(t, m) != lib(m, "0.4.0/lem") {
		t.Fatalf("running %s, plist %s", m.Sys.Running(), plistProgram(t, m))
	}
	tmuxUntouched(t, m, tmuxPID)
	// --restart-terminals (non-interactive: the flag is the answer).
	if err := in.Update(ctx, install.UpdateOptions{From: macRelease(m, "0.4.0"), RestartTerminals: true}); err != nil {
		t.Fatal(err)
	}
	if !m.Sys.Contains("restart "+tmuxPlist) || m.Sys.PID(tmuxPlist) == tmuxPID || m.Sys.PID(tmuxPlist) == 0 {
		t.Fatalf("--restart-terminals did not restart gg.lem.tmux: %v", m.Sys.Calls)
	}
}

// P2.1, P2.2, the control: an update whose engine never becomes healthy
// (launchd's crash loop: a row without a PID, respawned) is rolled back
// within the health check's 60 s: the engine booted out (waited for), the
// version marked failed, current switched back, the previous version's
// plist re-rendered with its own lem, bootstrapped and checked healthy.
func TestMacUpdateRollsBack(t *testing.T) {
	m, in := macInstalled(t, "0.2.0")
	tmuxPID := m.Sys.PID(tmuxPlist)
	old := m.Read("Library/LaunchAgents/" + enginePlist)
	m.Sys.Behave = behave(func(v string) installtest.Engine {
		return installtest.Engine{Connects: true, CrashLoop: v == "0.3.0"}
	})
	start := m.Clock.Now()
	m.Out.Reset()
	err := in.Update(ctx, install.UpdateOptions{From: macRelease(m, "0.3.0")})
	if !errors.Is(err, install.ErrUnhealthy) || !strings.Contains(err.Error(), "rolled back to 0.2.0") {
		t.Fatalf("an unhealthy update: %v\n%s", err, m.Lines())
	}
	if took := m.Clock.Now().Sub(start); took < 60*time.Second {
		t.Fatalf("the health check gave up after %s, before its 60 s", took)
	}
	if link(t, lib(m, "current")) != "0.2.0" || m.Sys.Running() != "0.2.0" || plistProgram(t, m) != lib(m, "0.2.0/lem") {
		t.Fatalf("not rolled back: current %s running %s plist %s", link(t, lib(m, "current")), m.Sys.Running(), plistProgram(t, m))
	}
	if got := m.Read("Library/LaunchAgents/" + enginePlist); got != old {
		t.Fatalf("the previous version's plist was not re-rendered:\n%s", got)
	}
	if i, j := lastIndex(m.Sys.Calls, "stop "+enginePlist), lastIndex(m.Sys.Calls, "start "+enginePlist); i < 0 || j < i {
		t.Fatalf("no bootout before the rollback's bootstrap: %v", m.Sys.Calls)
	}
	if _, err := os.Stat(lib(m, "0.3.0/lem")); err != nil {
		t.Fatal("the failed version was not kept for diagnosis")
	}
	r := record(t, m)
	if !r.Versions["0.3.0"].Failed || r.Pending != nil || !strings.Contains(r.Result, "rolled back") {
		t.Fatalf("record %+v", r)
	}
	tmuxUntouched(t, m, tmuxPID)

	// The rollback target failing too is reported, with where to look.
	m2, in2 := macInstalled(t, "0.2.0")
	m2.Sys.Behave = behave(func(string) installtest.Engine { return installtest.Engine{CrashLoop: true} })
	err = in2.Update(ctx, install.UpdateOptions{From: macRelease(m2, "0.3.0")})
	if !errors.Is(err, install.ErrRollbackFailed) || !strings.Contains(err.Error(), filepath.Join(m2.Home, ".local/state/lem/engine.log")) {
		t.Fatalf("a failed rollback: %v", err)
	}
}

// P2.1: a revoked engine exits 3 and launchd respawns it, so the row reads
// "- 3". With the engine's own record (the state directory's revoked file)
// that is reported and not rolled back; status 3 without it is a crash
// loop like any other and is rolled back.
func TestMacRevokedDuringUpdate(t *testing.T) {
	m, in := macInstalled(t, "0.2.0")
	m.Sys.Behave = behave(func(v string) installtest.Engine {
		if v == "0.3.0" {
			return installtest.Engine{ExitStatus: 3, OnStart: func(state string, _ int) {
				if err := os.WriteFile(filepath.Join(state, "revoked"), []byte("revoked by the control plane (4010)\n"), 0o600); err != nil {
					t.Error(err)
				}
			}}
		}
		return installtest.Engine{Connects: true}
	})
	if err := in.Update(ctx, install.UpdateOptions{From: macRelease(m, "0.3.0")}); !errors.Is(err, install.ErrRevoked) {
		t.Fatalf("revoked: %v\n%s", err, m.Lines())
	}
	if link(t, lib(m, "current")) != "0.3.0" || plistProgram(t, m) != lib(m, "0.3.0/lem") {
		t.Fatal("a revocation was rolled back")
	}

	m2, in2 := macInstalled(t, "0.2.0")
	m2.Sys.Behave = behave(func(v string) installtest.Engine {
		if v == "0.3.0" {
			return installtest.Engine{ExitStatus: 3}
		}
		return installtest.Engine{Connects: true}
	})
	err := in2.Update(ctx, install.UpdateOptions{From: macRelease(m2, "0.3.0")})
	if !errors.Is(err, install.ErrUnhealthy) || link(t, lib(m2, "current")) != "0.2.0" {
		t.Fatalf("status 3 without the engine's record was taken as revoked: %v", err)
	}

	// F9: the revoked engine boots its own job out, so the check may find no
	// row at all. With the engine's record that is revoked too, at once.
	m3, in3 := macInstalled(t, "0.2.0")
	m3.Sys.Behave = behave(func(v string) installtest.Engine {
		if v == "0.3.0" {
			return installtest.Engine{ExitStatus: 3, BootsOut: true, OnStart: func(state string, _ int) {
				if err := os.WriteFile(filepath.Join(state, "revoked"), []byte("revoked by the control plane (4010)\n"), 0o600); err != nil {
					t.Error(err)
				}
			}}
		}
		return installtest.Engine{Connects: true}
	})
	start := m3.Clock.Now()
	if err := in3.Update(ctx, install.UpdateOptions{From: macRelease(m3, "0.3.0")}); !errors.Is(err, install.ErrRevoked) {
		t.Fatalf("revoked, job booted out: %v\n%s", err, m3.Lines())
	}
	if link(t, lib(m3, "current")) != "0.3.0" {
		t.Fatal("a revocation was rolled back")
	}
	if d := m3.Clock.Now().Sub(start); d >= 30*time.Second {
		t.Fatalf("the revoked engine's missing row was waited on for %v", d)
	}
}

// P2.1 (review macos-phase2-1, S2): launchd has no restart counter, so a
// respawn shows only as a new PID. An engine that holds a PID but is
// respawned every 10 s (each run connected) never holds one for 20 s, and
// the update is rolled back.
func TestMacHealthNeedsAStablePID(t *testing.T) {
	m, in := macInstalled(t, "0.2.0")
	m.Sys.Behave = behave(func(v string) installtest.Engine {
		if v == "0.3.0" {
			return installtest.Engine{Connects: true, RespawnEvery: 10 * time.Second}
		}
		return installtest.Engine{Connects: true}
	})
	err := in.Update(ctx, install.UpdateOptions{From: macRelease(m, "0.3.0")})
	if !errors.Is(err, install.ErrUnhealthy) || !strings.Contains(err.Error(), "kept restarting") || link(t, lib(m, "current")) != "0.2.0" {
		t.Fatalf("an engine respawning every 10 s passed the health check: %v", err)
	}
}

// P2.1 (review macos-phase2-1, S2): the job's process must be the new
// version's V/lem (kern.procargs2). launchd runs what the plist names,
// so an engine that comes up healthy but is another version's binary
// (a stale plist, a link moved) fails the check and is rolled back.
func TestMacHealthNeedsTheNewVersion(t *testing.T) {
	m, in := macInstalled(t, "0.2.0")
	m.Sys.Behave = behave(func(v string) installtest.Engine {
		if v == "0.3.0" {
			return installtest.Engine{Connects: true, OnStart: func(_ string, pid int) { m.Host.Exes[pid] = lib(m, "0.2.0/lem") }}
		}
		return installtest.Engine{Connects: true}
	})
	err := in.Update(ctx, install.UpdateOptions{From: macRelease(m, "0.3.0")})
	if !errors.Is(err, install.ErrUnhealthy) || !strings.Contains(err.Error(), "not version 0.3.0") || link(t, lib(m, "current")) != "0.2.0" {
		t.Fatalf("an engine running 0.2.0/lem passed as 0.3.0: %v", err)
	}
}

// lem update --rollback on macOS: previous's plist, bootstrapped and
// healthy; the terminal server untouched.
func TestMacRollbackCmd(t *testing.T) {
	m, in := macInstalled(t, "0.2.0")
	tmuxPID := m.Sys.PID(tmuxPlist)
	if err := in.Update(ctx, install.UpdateOptions{From: macRelease(m, "0.3.0")}); err != nil {
		t.Fatal(err)
	}
	if err := in.Update(ctx, install.UpdateOptions{Rollback: true}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if link(t, lib(m, "current")) != "0.2.0" || m.Sys.Running() != "0.2.0" || plistProgram(t, m) != lib(m, "0.2.0/lem") {
		t.Fatalf("current %s running %s plist %s", link(t, lib(m, "current")), m.Sys.Running(), plistProgram(t, m))
	}
	tmuxUntouched(t, m, tmuxPID)
}

// An update of a Mac that was never enrolled places no engine plist (it
// would be an enabled engine, S2) and starts nothing; tmux is left alone.
func TestMacUpdateNotEnrolled(t *testing.T) {
	m, in := macMachine(t)
	if err := in.Install(ctx, install.InstallOptions{From: macRelease(m, "0.2.0"), NoEnroll: true}); !errors.Is(err, install.ErrEnrollPending) {
		t.Fatal(err)
	}
	tmuxPID := m.Sys.PID(tmuxPlist)
	if err := in.Update(ctx, install.UpdateOptions{From: macRelease(m, "0.3.0")}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if _, err := os.Lstat(filepath.Join(m.Home, "Library/LaunchAgents", enginePlist)); err == nil {
		t.Fatal("an update placed the engine plist of a machine never enrolled")
	}
	if link(t, lib(m, "current")) != "0.3.0" || m.Sys.Contains("restart "+enginePlist) || m.Sys.Contains("start "+enginePlist) {
		t.Fatalf("current %s, calls %v", link(t, lib(m, "current")), m.Sys.Calls)
	}
	tmuxUntouched(t, m, tmuxPID)
	// --rollback: nothing to start either.
	if err := in.Update(ctx, install.UpdateOptions{Rollback: true}); err != nil || link(t, lib(m, "current")) != "0.2.0" {
		t.Fatalf("--rollback: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(m.Home, "Library/LaunchAgents", enginePlist)); err == nil || m.Sys.Contains("start "+enginePlist) {
		t.Fatal("a rollback of a machine never enrolled started an engine")
	}
}

// V1 (review macos-installer-1): a run whose bootstrap of gg.lem.tmux fails
// takes the tmux plist back when this run placed it, also on a repair (the
// first run's take-back left current and V/ in place); a plist that was
// there before this run is left: it is not this run's to remove.
func TestMacTmuxTakeBack(t *testing.T) {
	la := filepath.Join("Library", "LaunchAgents", tmuxPlist)
	t.Run("placed", func(t *testing.T) {
		m, in := macMachine(t)
		from := macRelease(m, "0.2.0")
		if err := in.Install(ctx, install.InstallOptions{From: from, NoEnroll: true}); !errors.Is(err, install.ErrEnrollPending) {
			t.Fatal(err)
		}
		// Unloaded and its plist gone (a user's launchctl bootout and rm).
		if err := m.Sys.Stop(ctx, tmuxPlist); err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(filepath.Join(m.Home, la)); err != nil {
			t.Fatal(err)
		}
		m.Sys.BootstrapErr = map[string]error{tmuxPlist: errors.New("launchctl bootstrap exited 5")}
		if err := in.Install(ctx, install.InstallOptions{From: from, NoEnroll: true}); err == nil {
			t.Fatal("a failed bootstrap passed")
		}
		if _, err := os.Lstat(filepath.Join(m.Home, la)); err == nil {
			t.Fatal("the repair run left the tmux plist it placed to the next login")
		}
	})
	t.Run("before", func(t *testing.T) {
		m, in := macMachine(t)
		from := macRelease(m, "0.2.0")
		if err := in.Install(ctx, install.InstallOptions{From: from, NoEnroll: true}); !errors.Is(err, install.ErrEnrollPending) {
			t.Fatal(err)
		}
		if err := m.Sys.Stop(ctx, tmuxPlist); err != nil {
			t.Fatal(err)
		}
		before := m.Read(la)
		m.Sys.BootstrapErr = map[string]error{tmuxPlist: errors.New("launchctl bootstrap exited 5")}
		if err := in.Install(ctx, install.InstallOptions{From: from, NoEnroll: true}); err == nil {
			t.Fatal("a failed bootstrap passed")
		}
		if m.Read(la) != before || before == "" {
			t.Fatal("a tmux plist that was there before this run was taken back")
		}
	})
}

// The engine's take-back (S2) likewise: a plist that was there before this
// run (an enrolled machine's) is not removed when the engine is unhealthy.
// The job stays loaded, exiting 1 between KeepAlive's respawns: booted out
// with its plist in place it would be off in Login Items (F7), not started.
func TestMacEngineTakeBack(t *testing.T) {
	m, in := macInstalled(t, "0.2.0")
	m.Sys.Behave = behave(func(string) installtest.Engine { return installtest.Engine{ExitStatus: 1} })
	if err := m.Sys.Restart(ctx, enginePlist); err != nil {
		t.Fatal(err)
	}
	if err := in.Install(ctx, install.InstallOptions{From: macRelease(m, "0.2.0")}); !errors.Is(err, install.ErrUnhealthy) {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if m.Read("Library/LaunchAgents/"+enginePlist) == "" {
		t.Fatal("an engine plist that was there before this run was taken back")
	}
}

// P2.3: typed in a Lem terminal, uninstall and update --restart-terminals
// continue detached (RunTransient, a setsid re-run in cmd/lem) and this
// process changes nothing. "In a Lem terminal" is TMUX naming the Lem
// socket, or, with TMUX unset or rewritten, an ancestor that is the
// gg.lem.tmux or gg.lem.engine job's PID (review macos-installer-1, N5).
func TestMacInsideLemReRunsDetached(t *testing.T) {
	sock := func(m *installtest.Machine) string { return filepath.Join(m.L.Lib(), "run", "tmux.sock") + ",4242,0" }
	for name, inside := range map[string]func(m *installtest.Machine, in *install.Installer){
		"tmux": func(m *installtest.Machine, in *install.Installer) { in.Env["TMUX"] = sock(m) },
		"pane": func(m *installtest.Machine, _ *install.Installer) {
			m.Host.Parents = []int{7001, 7000, m.Sys.PID(tmuxPlist), 50}
		},
		"engine": func(m *installtest.Machine, _ *install.Installer) { m.Host.Parents = []int{m.Sys.PID(enginePlist), 50} },
		"unread": func(m *installtest.Machine, _ *install.Installer) { m.Host.ParentsErr = errors.New("kern.proc: EPERM") },
		// launchctl list unreadable (its format changed): inside, fail safe
		// (review macos-phase2-1, S2).
		"list": func(m *installtest.Machine, _ *install.Installer) {
			m.Sys.ShowErr = map[string]error{tmuxPlist: errors.New("launchctl list printed something other than its table")}
		},
		"other": func(m *installtest.Machine, in *install.Installer) {
			in.Env["TMUX"] = "/private/tmp/tmux-501/default,99,0"
			m.Host.Parents = []int{m.Sys.PID(tmuxPlist)}
		},
	} {
		t.Run(name, func(t *testing.T) {
			m, in := macInstalled(t, "0.2.0")
			inside(m, in)
			before := m.Snapshot()
			calls := len(m.Sys.Calls)
			m.Out.Reset()
			if err := in.Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
				t.Fatal(err)
			}
			if len(m.Sys.Transient) != 1 || m.Sys.Transient[0][0] != in.Self || !slices.Equal(m.Sys.Transient[0][1:], []string{"uninstall", "--yes"}) {
				t.Fatalf("transient %v", m.Sys.Transient)
			}
			if !maps.Equal(before, m.Snapshot()) {
				t.Fatal("the in-terminal process removed something")
			}
			for _, c := range m.Sys.Calls[calls:] {
				if !strings.HasPrefix(c, "transient ") {
					t.Fatalf("the in-terminal process ran %q", c)
				}
			}
			logs := filepath.Join(m.Home, "Library", "Logs", "lem-uninstall-")
			if out := m.Lines(); !strings.Contains(out, "tail -f "+logs) || !strings.Contains(out, "detached") {
				t.Fatalf("output:\n%s", out)
			}
		})
	}
	// update --restart-terminals, after the yes here.
	m, in := macInstalled(t, "0.2.0")
	in.Env["TMUX"] = sock(m)
	m.Prompt.Tty, m.Prompt.Answers = true, []bool{true}
	from := macRelease(m, "0.3.0")
	if err := in.Update(ctx, install.UpdateOptions{From: from, RestartTerminals: true}); err != nil {
		t.Fatal(err)
	}
	if len(m.Sys.Transient) != 1 || !slices.Equal(m.Sys.Transient[0][1:], []string{"update", "--from", from, "--restart-terminals"}) {
		t.Fatalf("transient %v", m.Sys.Transient)
	}
	if link(t, lib(m, "current")) != "0.2.0" {
		t.Fatal("the in-terminal process updated")
	}
}

// P2.3, the control that ends the re-run: the detached process itself
// (setsid, no terminal) is outside, though TMUX was inherited and its
// parent, the pane's lem, may not have exited yet. It uninstalls; without
// the check it would re-run itself forever.
func TestMacDetachedReRunProceeds(t *testing.T) {
	m, in := macInstalled(t, "0.2.0")
	in.Env["TMUX"] = filepath.Join(m.L.Lib(), "run", "tmux.sock") + ",4242,0"
	m.Host.Parents = []int{9000, 8999, m.Sys.PID(tmuxPlist)}
	m.Host.IsDetached = true
	if err := in.Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if len(m.Sys.Transient) != 0 {
		t.Fatalf("the detached re-run re-ran itself: %v", m.Sys.Transient)
	}
	if !m.Sys.Contains("disable --now "+tmuxPlist) || !m.Sys.Contains("disable --now "+enginePlist) {
		t.Fatalf("calls %v", m.Sys.Calls)
	}
	if _, err := os.Lstat(m.L.Lib()); err == nil {
		t.Fatal("not uninstalled")
	}
}

// P2.4: lem status on macOS: both jobs' launchctl list rows, the lifetime
// line, the engine's log; and the interrupted-update check through
// Host.Exe (kern.procargs2).
func TestMacStatus(t *testing.T) {
	m, in := macInstalled(t, "0.2.0")
	lines := strings.Join(install.DarwinReport(ctx, m.Sys, m.L), "\n")
	for _, want := range []string{
		"gg.lem.engine: running, pid " + itoa(m.Sys.PID(enginePlist)),
		"gg.lem.tmux: running, pid " + itoa(m.Sys.PID(tmuxPlist)),
		"macOS has no linger",
		"engine log: " + filepath.Join(m.Home, ".local/state/lem/engine.log"),
	} {
		if !strings.Contains(lines, want) {
			t.Errorf("status lacks %q:\n%s", want, lines)
		}
	}
	// A crash-looping engine: loaded, no PID, its last status.
	m.Sys.Behave = behave(func(string) installtest.Engine { return installtest.Engine{ExitStatus: 2} })
	if err := m.Sys.Restart(ctx, enginePlist); err != nil {
		t.Fatal(err)
	}
	if lines := strings.Join(install.DarwinReport(ctx, m.Sys, m.L), "\n"); !strings.Contains(lines, "gg.lem.engine: loaded, not running (last exit status 2)") {
		t.Errorf("status:\n%s", lines)
	}
	// The engine running another version than current: the check reads it
	// through Host.Exe.
	m.Sys.Behave = nil
	if err := m.Sys.Restart(ctx, enginePlist); err != nil {
		t.Fatal(err)
	}
	pid := m.Sys.PID(enginePlist)
	m.Host.Exes[pid] = lib(m, "0.1.0/lem")
	if lines := strings.Join(install.Report(m.L, m.Host, pid), "\n"); !strings.Contains(lines, "the running engine is "+lib(m, "0.1.0/lem")+", not version 0.2.0") {
		t.Errorf("report:\n%s", lines)
	}
	if err := in.Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatal(err)
	}
	if lines := strings.Join(install.DarwinReport(ctx, m.Sys, m.L), "\n"); !strings.Contains(lines, "gg.lem.engine: not loaded") || !strings.Contains(lines, "gg.lem.tmux: not loaded") {
		t.Errorf("status after uninstall:\n%s", lines)
	}
}

// loginItemsOff turns "lem" off in Login Items, as macOS does it: the job
// is booted out, the plist stays, and nothing shows in print-disabled
// (owner's checks 2026-12-01, F7). The calls so far are forgotten.
func loginItemsOff(t *testing.T, m *installtest.Machine) {
	t.Helper()
	if err := m.Sys.Stop(ctx, enginePlist); err != nil {
		t.Fatal(err)
	}
	m.Sys.Calls = nil
	m.Out.Reset()
}

// engineLeftOff: nothing bootstrapped, kickstarted or restarted the engine
// job, nothing health-checked it, and the run said so, once, and how to
// turn it on.
func engineLeftOff(t *testing.T, m *installtest.Machine, what string) {
	t.Helper()
	for _, c := range []string{"restart " + enginePlist, "start " + enginePlist, "enable --now " + enginePlist} {
		if m.Sys.Contains(c) {
			t.Fatalf("%s: the engine turned off in Login Items was started (%q): %v\n%s", what, c, m.Sys.Calls, m.Lines())
		}
	}
	if st, _ := m.Sys.Show(ctx, enginePlist); st.LoadState == "loaded" || m.Sys.Running() != "" {
		t.Fatalf("%s: the engine job is loaded again (%+v)", what, st)
	}
	out := m.Lines()
	if !strings.Contains(out, "Lem is turned off in System Settings > General > Login Items & Extensions") ||
		!strings.Contains(out, `turn "lem" back on there`) || strings.Contains(out, "checking that version") {
		t.Fatalf("%s: output:\n%s", what, out)
	}
	if n := strings.Count(out, "Lem is turned off in System Settings"); n != 1 {
		t.Fatalf("%s: said %d times:\n%s", what, n, out)
	}
}

// F7 (owner's checks 2026-12-01; ADR-0008 §6.11, N4): with "lem" turned off
// in Login Items (its plist in place, its job not loaded), lem update,
// --rollback, and lem install over another version or the installed one
// install and switch the version, re-render the plist to name it, and leave
// the engine off: no bootstrap, no health check, no rollback, exit 0, and a
// plain message. Turned on again, the plist's version runs, and the next
// update restarts it as before. Without the control, the update bootstraps
// the plist and the engine runs while System Settings shows it off.
func TestMacLoginItemsOff(t *testing.T) {
	m, in := macInstalled(t, "0.2.0")
	tmuxPID := m.Sys.PID(tmuxPlist)
	loginItemsOff(t, m)

	if err := in.Update(ctx, install.UpdateOptions{From: macRelease(m, "0.3.0")}); err != nil {
		t.Fatalf("update while off: %v\n%s", err, m.Lines())
	}
	engineLeftOff(t, m, "update")
	if link(t, lib(m, "current")) != "0.3.0" || link(t, lib(m, "previous")) != "0.2.0" || plistProgram(t, m) != lib(m, "0.3.0/lem") {
		t.Fatalf("current %s previous %s plist %s", link(t, lib(m, "current")), link(t, lib(m, "previous")), plistProgram(t, m))
	}
	if !strings.Contains(m.Lines(), "updated from 0.2.0 to 0.3.0") {
		t.Fatalf("output:\n%s", m.Lines())
	}
	if r := record(t, m); r.Pending != nil || r.Result != "" || r.Versions["0.3.0"].Failed {
		t.Fatalf("record %+v", r)
	}
	status := strings.Join(install.DarwinReport(ctx, m.Sys, m.L), "\n")
	if !strings.Contains(status, "gg.lem.engine: not loaded: off in Login Items (System Settings > General > Login Items & Extensions)") ||
		!strings.Contains(status, "gg.lem.tmux: running") {
		t.Fatalf("lem status:\n%s", status)
	}

	loginItemsOff(t, m)
	if err := in.Update(ctx, install.UpdateOptions{Rollback: true}); err != nil {
		t.Fatalf("--rollback while off: %v\n%s", err, m.Lines())
	}
	engineLeftOff(t, m, "--rollback")
	if link(t, lib(m, "current")) != "0.2.0" || plistProgram(t, m) != lib(m, "0.2.0/lem") || !strings.Contains(m.Lines(), "rolled back from 0.3.0 to 0.2.0") {
		t.Fatalf("current %s plist %s\n%s", link(t, lib(m, "current")), plistProgram(t, m), m.Lines())
	}

	// lem install over another version (an update, then the install's own
	// start of the engine), and a repair of the installed one.
	for _, v := range []string{"0.4.0", "0.4.0"} {
		loginItemsOff(t, m)
		if err := in.Install(ctx, install.InstallOptions{From: macRelease(m, v)}); err != nil {
			t.Fatalf("install %s while off: %v\n%s", v, err, m.Lines())
		}
		engineLeftOff(t, m, "install "+v)
		if link(t, lib(m, "current")) != v || plistProgram(t, m) != lib(m, v+"/lem") ||
			!strings.Contains(m.Lines(), "Lem "+v+" is installed, and off in Login Items") || strings.Contains(m.Lines(), "installed and running") {
			t.Fatalf("install %s: current %s plist %s\n%s", v, link(t, lib(m, "current")), plistProgram(t, m), m.Lines())
		}
	}
	tmuxUntouched(t, m, tmuxPID)

	// Turned back on (macOS bootstraps the plist): the version it names runs,
	// and an update restarts it as before.
	if err := m.Sys.Start(ctx, enginePlist); err != nil || m.Sys.Running() != "0.4.0" {
		t.Fatalf("turned on: %v, running %q", err, m.Sys.Running())
	}
	m.Out.Reset()
	if err := in.Update(ctx, install.UpdateOptions{From: macRelease(m, "0.5.0")}); err != nil {
		t.Fatal(err)
	}
	if m.Sys.Running() != "0.5.0" || strings.Contains(m.Lines(), "Login Items") {
		t.Fatalf("an engine turned on was not updated as before: running %q\n%s", m.Sys.Running(), m.Lines())
	}
}

// F7's false positives. "Off" is read when the operation begins and kept in
// the pending record: an update killed after this run booted the engine out
// (the first half of launchd's restart) finishes by starting it, and so does
// a --rollback killed after its bootout; an off update killed midway stays
// off when finished. A crash-looping engine is still loaded (KeepAlive), so
// it is not off: the update restarts it.
func TestMacLoginItemsOffFalsePositives(t *testing.T) {
	killAt := func(in *install.Installer, at string) {
		install.SetHook(in, func(step string) error {
			if step == at {
				return fmt.Errorf("killed after %q", step)
			}
			return nil
		})
	}
	t.Run("update", func(t *testing.T) {
		m, in := macInstalled(t, "0.2.0")
		killAt(in, "placed")
		if err := in.Update(ctx, install.UpdateOptions{From: macRelease(m, "0.3.0")}); err == nil {
			t.Fatal("not killed")
		}
		if err := m.Sys.Stop(ctx, enginePlist); err != nil { // the restart's bootout, then the kill
			t.Fatal(err)
		}
		install.SetHook(in, nil)
		m.Out.Reset()
		if err := in.Update(ctx, install.UpdateOptions{From: macRelease(m, "0.3.0")}); err != nil {
			t.Fatalf("%v\n%s", err, m.Lines())
		}
		if m.Sys.Running() != "0.3.0" || strings.Contains(m.Lines(), "Login Items") {
			t.Fatalf("the resumed update did not start the engine it had booted out: running %q\n%s", m.Sys.Running(), m.Lines())
		}
	})
	t.Run("rollback", func(t *testing.T) {
		m, in := macInstalled(t, "0.2.0")
		if err := in.Update(ctx, install.UpdateOptions{From: macRelease(m, "0.3.0")}); err != nil {
			t.Fatal(err)
		}
		killAt(in, "stopped")
		if err := in.Update(ctx, install.UpdateOptions{Rollback: true}); err == nil {
			t.Fatal("not killed")
		}
		install.SetHook(in, nil)
		m.Out.Reset()
		// The resume runs first; the --rollback after it then finds no
		// previous version, which is not what is tested.
		_ = in.Update(ctx, install.UpdateOptions{Rollback: true})
		if link(t, lib(m, "current")) != "0.2.0" || m.Sys.Running() != "0.2.0" || strings.Contains(m.Lines(), "turned off in System Settings") {
			t.Fatalf("the resumed rollback did not start the engine: current %s running %q\n%s", link(t, lib(m, "current")), m.Sys.Running(), m.Lines())
		}
	})
	t.Run("offresume", func(t *testing.T) {
		m, in := macInstalled(t, "0.2.0")
		loginItemsOff(t, m)
		killAt(in, "placed")
		if err := in.Update(ctx, install.UpdateOptions{From: macRelease(m, "0.3.0")}); err == nil {
			t.Fatal("not killed")
		}
		install.SetHook(in, nil)
		m.Sys.Calls = nil
		m.Out.Reset()
		if err := in.Update(ctx, install.UpdateOptions{From: macRelease(m, "0.3.0")}); err != nil {
			t.Fatalf("%v\n%s", err, m.Lines())
		}
		engineLeftOff(t, m, "resumed")
		if link(t, lib(m, "current")) != "0.3.0" {
			t.Fatal("not switched")
		}
	})
	t.Run("crashloop", func(t *testing.T) {
		m, in := macInstalled(t, "0.2.0")
		m.Sys.Behave = behave(func(v string) installtest.Engine { return installtest.Engine{Connects: true, CrashLoop: v == "0.2.0"} })
		if err := m.Sys.Restart(ctx, enginePlist); err != nil {
			t.Fatal(err)
		}
		m.Out.Reset()
		if err := in.Update(ctx, install.UpdateOptions{From: macRelease(m, "0.3.0")}); err != nil {
			t.Fatalf("%v\n%s", err, m.Lines())
		}
		if m.Sys.Running() != "0.3.0" || strings.Contains(m.Lines(), "Login Items") {
			t.Fatalf("running %q\n%s", m.Sys.Running(), m.Lines())
		}
	})
}

// F7 with F9: a job the revoked engine booted out itself has the same
// launchd state as one turned off in Login Items (plist placed, not
// loaded), plus its marker. That is not off: update, --rollback and
// install start the job (clearing the marker only after "off" was read)
// and say nothing of Login Items; lem status does not call it off. A
// check read after the installer's clear would leave every one off.
func TestMacStoppedItselfIsNotOff(t *testing.T) {
	m, in := macInstalled(t, "0.2.0")
	stoppedItself := func() {
		t.Helper()
		if err := install.MarkStoppedItself(m.L); err != nil {
			t.Fatal(err)
		}
		if err := m.Sys.Stop(ctx, enginePlist); err != nil {
			t.Fatal(err)
		}
		m.Sys.Calls = nil
		m.Out.Reset()
	}
	started := func(what, v string) {
		t.Helper()
		if m.Sys.Running() != v || install.StoppedItself(m.L) || strings.Contains(m.Lines(), "Login Items") {
			t.Fatalf("%s: running %q, marker %v, calls %v\n%s", what, m.Sys.Running(), install.StoppedItself(m.L), m.Sys.Calls, m.Lines())
		}
	}
	stoppedItself()
	if status := strings.Join(install.DarwinReport(ctx, m.Sys, m.L), "\n"); strings.Contains(status, "off in Login Items") || !strings.Contains(status, "gg.lem.engine: not loaded") {
		t.Fatalf("lem status:\n%s", status)
	}
	if err := in.Update(ctx, install.UpdateOptions{From: macRelease(m, "0.3.0")}); err != nil {
		t.Fatalf("update: %v\n%s", err, m.Lines())
	}
	started("update", "0.3.0")
	stoppedItself()
	if err := in.Update(ctx, install.UpdateOptions{Rollback: true}); err != nil {
		t.Fatalf("--rollback: %v\n%s", err, m.Lines())
	}
	started("--rollback", "0.2.0")
	stoppedItself()
	if err := in.Install(ctx, install.InstallOptions{From: macRelease(m, "0.2.0")}); err != nil {
		t.Fatalf("install (repair): %v\n%s", err, m.Lines())
	}
	started("install", "0.2.0")
}

func itoa(n int) string { return strconv.Itoa(n) }

// F9/F7: the "Lem stopped itself" marker. The installer clears it before it
// starts the engine's job (update, and rollback), a revoked engine that
// boots out again writes it again, and uninstall removes it with Lib.
func TestMacStoppedItselfMarker(t *testing.T) {
	m, in := macInstalled(t, "0.2.0")
	if err := install.MarkStoppedItself(m.L); err != nil {
		t.Fatal(err)
	}
	if !install.StoppedItself(m.L) {
		t.Fatal("marker not seen")
	}
	if err := in.Update(ctx, install.UpdateOptions{From: macRelease(m, "0.3.0")}); err != nil {
		t.Fatalf("update: %v\n%s", err, m.Lines())
	}
	if install.StoppedItself(m.L) {
		t.Fatal("the update started the engine and kept the marker")
	}
	// A revoked engine writes it again after the installer cleared it.
	m.Sys.Behave = behave(func(v string) installtest.Engine {
		return installtest.Engine{ExitStatus: 3, BootsOut: true, OnStart: func(state string, _ int) {
			_ = os.WriteFile(filepath.Join(state, "revoked"), []byte("revoked\n"), 0o600)
			if err := install.MarkStoppedItself(m.L); err != nil {
				t.Error(err)
			}
		}}
	})
	if err := in.Update(ctx, install.UpdateOptions{From: macRelease(m, "0.4.0")}); !errors.Is(err, install.ErrRevoked) {
		t.Fatalf("revoked: %v", err)
	}
	if !install.StoppedItself(m.L) {
		t.Fatal("the revoked engine's marker was cleared after it wrote it")
	}
	if err := in.Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(m.L.Lib()); err == nil {
		t.Fatalf("uninstall kept %s (the marker)", m.L.Lib())
	}
}
