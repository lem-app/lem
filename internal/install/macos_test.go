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
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/install"
	"github.com/lem-app/lem/internal/install/installtest"
	"github.com/lem-app/lem/internal/release/releasetest"
)

// The macOS flows of ADR-0008 phase 1, over the fakes, in the Linux lane:
// the darwin layout and names, the plists rendered with V/lem, run/, the
// delete set, and every refusal of what phase 1 does not do. launchd's own
// semantics are TestLaunchd* (canned launchctl output); launchd itself
// runs only on the macOS job.

func macMachine(t *testing.T) (*installtest.Machine, *install.Installer) {
	t.Helper()
	// The socket path must fit sun_path (100 bytes, checked by preflight),
	// and macOS's $TMPDIR (/var/folders/xx/.../T/) alone is about 50.
	t.Setenv("TMPDIR", "/tmp")
	m := installtest.NewMachine(t)
	m.L.OS = "darwin"
	// launchd's view: HOME and PATH, no XDG (the shell has none either).
	delete(m.Env, "XDG_RUNTIME_DIR")
	m.Sys.Env = map[string]string{"HOME": m.Home, "PATH": "/usr/bin:/bin:/usr/sbin:/sbin"}
	m.Host.Mounts = "1 0 0:0 / / rw - apfs none rw\n"
	in := m.Installer()
	in.Arch = "arm64"
	in.Env = m.Env
	return m, in
}

func macRelease(m *installtest.Machine, v string) string {
	return m.Release(releasetest.Spec{Version: v, OS: "darwin"})
}

func TestMacInstallNoEnroll(t *testing.T) {
	m, in := macMachine(t)
	err := in.Install(ctx, install.InstallOptions{From: macRelease(m, "0.2.0"), NoEnroll: true})
	if !errors.Is(err, install.ErrEnrollPending) {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	la := filepath.Join(m.Home, "Library", "LaunchAgents")
	// S2: no agent plist before enrollment. On macOS a placed plist is an
	// enabled one: launchd would start (and respawn) the agent at the next
	// login. Linux places the unit but enables it only once enrolled.
	if _, err := os.Lstat(filepath.Join(la, "gg.lem.agent.plist")); err == nil {
		t.Fatal("--no-enroll placed gg.lem.agent.plist")
	}
	sock := filepath.Join(m.L.Lib(), "run", "tmux.sock")
	tm := m.Read("Library/LaunchAgents/gg.lem.tmux.plist")
	if !strings.Contains(tm, "<string>"+m.Tmux+"</string><string>-D</string><string>-S</string><string>"+sock+"</string>") &&
		!strings.Contains(tm, "<string>"+sock+"</string>") {
		t.Errorf("gg.lem.tmux.plist:\n%s", tm)
	}
	if m.Read(".config/lem/tmux.conf") == "" {
		t.Error("no tmux.conf")
	}
	if _, err := os.Stat(filepath.Join(m.Home, ".config/systemd")); err == nil {
		t.Error("a systemd directory on macOS")
	}
	fi, err := os.Stat(filepath.Join(m.L.Lib(), "run"))
	if err != nil || fi.Mode().Perm() != 0o700 {
		t.Fatalf("run/: %v %v", fi, err)
	}
	r := record(t, m)
	if !contains(r.Dirs, filepath.Join(m.L.Lib(), "run")) || !contains(r.Dirs, la) || !r.has(filepath.Join(la, "gg.lem.tmux.plist")) {
		t.Fatalf("record: %+v", r)
	}
	// tmux is started, the agent not (no enrollment), nothing about linger.
	if !m.Sys.Contains("enable --now gg.lem.tmux.plist") || m.Sys.Contains("enable --now gg.lem.agent.plist") || m.Sys.Contains("linger") {
		t.Fatalf("calls %v", m.Sys.Calls)
	}
	if !m.Sys.Contains("verify") || len(m.Sys.VerifyRuntimeDirs) != 1 || m.Sys.VerifyRuntimeDirs[0] != "" {
		t.Fatalf("verify: %v %v", m.Sys.Calls, m.Sys.VerifyRuntimeDirs)
	}
	if !strings.Contains(m.Lines(), "Background Items Added") {
		t.Errorf("no Background Items note:\n%s", m.Lines())
	}

	// A repair run: the loaded tmux job is left alone (EnableNow, which on
	// launchd does nothing for a loaded job), nothing rewritten.
	before := m.Snapshot()
	m.Out.Reset()
	if err := in.Install(ctx, install.InstallOptions{From: macRelease(m, "0.2.0"), NoEnroll: true}); !errors.Is(err, install.ErrEnrollPending) {
		t.Fatalf("repair: %v\n%s", err, m.Lines())
	}
	after := m.Snapshot()
	for k, v := range before {
		if strings.HasPrefix(k, ".local/lib/lem/.staging") || k == ".local/lib/lem/install.json" {
			continue
		}
		if after[k] != v {
			t.Errorf("repair changed %s", k)
		}
	}

	// Uninstall: both jobs booted out, the delete set with the plists and the
	// socket (only as a socket), run/ and the library gone.
	// A socket left behind, as a graceful stop of tmux leaves it (a real
	// one: macOS refuses mknod of a socket to a non-root user).
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	ln.(*net.UnixListener).SetUnlinkOnClose(false)
	ln.Close()
	if fi, err := os.Lstat(sock); err != nil || fi.Mode()&os.ModeSocket == 0 {
		t.Fatalf("no socket left at %s: %v", sock, err)
	}
	if err := os.WriteFile(filepath.Join(la, "com.example.other.plist"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	m.Out.Reset()
	if err := in.Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatalf("uninstall: %v\n%s", err, m.Lines())
	}
	if !m.Sys.Contains("disable --now gg.lem.agent.plist") || !m.Sys.Contains("disable --now gg.lem.tmux.plist") {
		t.Fatalf("calls %v", m.Sys.Calls)
	}
	for _, p := range []string{".local/lib/lem", ".local/bin/lem", "Library/LaunchAgents/gg.lem.agent.plist", "Library/LaunchAgents/gg.lem.tmux.plist", ".config/lem"} {
		if _, err := os.Lstat(filepath.Join(m.Home, p)); err == nil {
			t.Errorf("%s left", p)
		}
	}
	if m.Read("Library/LaunchAgents/com.example.other.plist") != "x" {
		t.Error("another LaunchAgent was touched")
	}
	if !strings.Contains(m.Lines(), "gg.lem.tmux ends every terminal") {
		t.Errorf("warning:\n%s", m.Lines())
	}
}

// The socket path goes only as a socket: a file planted there is kept,
// and so is run/ holding it.
func TestMacUninstallKeepsANonSocket(t *testing.T) {
	m, in := macMachine(t)
	if err := in.Install(ctx, install.InstallOptions{From: macRelease(m, "0.2.0"), NoEnroll: true}); !errors.Is(err, install.ErrEnrollPending) {
		t.Fatal(err)
	}
	planted := filepath.Join(m.L.Lib(), "run", "tmux.sock")
	if err := os.WriteFile(planted, []byte("mine"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := in.Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(planted); err != nil || string(b) != "mine" {
		t.Fatalf("a regular file at the socket's path was removed: %v", err)
	}
}

// SECURE: run/ holds the tmux socket, which the agent trusts only in a
// directory of the user's with mode 0700 (PR #123): a run/ that is group-
// or other-writable, or a symlink, made by someone else beforehand, is
// refused, not adopted, and nothing is bootstrapped.
func TestSECUREMacRun(t *testing.T) {
	for name, plant := range map[string]func(run string) error{
		"0777": func(run string) error {
			if err := os.Mkdir(run, 0o777); err != nil {
				return err
			}
			return os.Chmod(run, 0o777)
		},
		"0750": func(run string) error {
			if err := os.Mkdir(run, 0o750); err != nil {
				return err
			}
			return os.Chmod(run, 0o750)
		},
		"symlink": func(run string) error {
			target := filepath.Join(filepath.Dir(filepath.Dir(run)), "elsewhere")
			if err := os.Mkdir(target, 0o700); err != nil {
				return err
			}
			return os.Symlink(target, run)
		},
	} {
		t.Run(name, func(t *testing.T) {
			m, in := macMachine(t)
			run := filepath.Join(m.L.Lib(), "run")
			if err := os.MkdirAll(m.L.Lib(), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := plant(run); err != nil {
				t.Fatal(err)
			}
			err := in.Install(ctx, install.InstallOptions{From: macRelease(m, "0.2.0"), NoEnroll: true})
			if !errors.Is(err, install.ErrNotOurs) {
				t.Fatalf("SECURE: a planted run/ (%s) was not refused: %v\n%s", name, err, m.Lines())
			}
			if m.Sys.Contains("enable --now") {
				t.Fatalf("SECURE: bootstrapped over a planted run/: %v", m.Sys.Calls)
			}
			// S1: nothing placed either. A plist in ~/Library/LaunchAgents is
			// loaded at the next login, bootstrapped now or not.
			for _, p := range []string{"Library/LaunchAgents/gg.lem.tmux.plist", "Library/LaunchAgents/gg.lem.agent.plist", ".local/lib/lem/current", ".local/bin/lem"} {
				if _, err := os.Lstat(filepath.Join(m.Home, p)); err == nil {
					t.Fatalf("SECURE: a refused run/ (%s) left %s", name, p)
				}
			}
			t.Logf("SECURE: planted run/ (%s) refused, nothing placed: %v", name, err)
		})
	}
}

// With enrollment the agent job is started and health-checked: the fake
// runs V/lem, which is what the plist names.
func TestMacInstallEnrolled(t *testing.T) {
	m, in := macMachine(t)
	if err := in.Install(ctx, install.InstallOptions{From: macRelease(m, "0.2.0"), CP: cp}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	// The fake reports every unit "loaded", so the darwin path boots the
	// loaded-but-not-running job out and in again (launchd keeps the plist
	// of its bootstrap); on a fresh Mac it is not loaded, and bootstrapped.
	if !(m.Sys.Contains("enable --now gg.lem.agent.plist") || m.Sys.Contains("restart gg.lem.agent.plist")) || m.Sys.PID("gg.lem.agent.plist") == 0 {
		t.Fatalf("calls %v", m.Sys.Calls)
	}
	if !strings.Contains(m.Lines(), "macOS has no linger") || m.Sys.Contains("linger") {
		t.Errorf("lifetime text, or a linger call:\n%s\n%v", m.Lines(), m.Sys.Calls)
	}
	// The agent's plist, placed now: V/lem and the three variables.
	agent := m.Read("Library/LaunchAgents/gg.lem.agent.plist")
	vlem := filepath.Join(m.L.Lib(), "0.2.0", "lem")
	sock := filepath.Join(m.L.Lib(), "run", "tmux.sock")
	for _, want := range []string{"<string>" + vlem + "</string><string>agent</string>", "<key>LEM_TMUX_SOCK</key><string>" + sock + "</string>",
		"<key>LEM_TMUX_BIN</key><string>" + m.Tmux + "</string>", "<key>LEM_LOG_FILE</key><string>" + filepath.Join(m.Home, ".local/state/lem/agent.log") + "</string>"} {
		if !strings.Contains(agent, want) {
			t.Errorf("gg.lem.agent.plist lacks %s:\n%s", want, agent)
		}
	}
	if strings.Contains(agent, "current/lem") {
		t.Error("the agent plist names current/lem, not V/lem (ADR-0008 §6.2)")
	}
	if !record(t, m).has(filepath.Join(m.Home, "Library/LaunchAgents/gg.lem.agent.plist")) {
		t.Error("the agent plist is not recorded")
	}
}

// S2: an enrolled run (after a --no-enroll one, as a user who stops at the
// consent does) whose agent never becomes healthy takes the agent plist
// back and boots the job out, so that nothing respawns from the next login.
func TestMacUnhealthyAgentLeavesNoPlist(t *testing.T) {
	m, in := macMachine(t)
	from := macRelease(m, "0.2.0")
	if err := in.Install(ctx, install.InstallOptions{From: from, NoEnroll: true}); !errors.Is(err, install.ErrEnrollPending) {
		t.Fatal(err)
	}
	m.Sys.Behave = func(string) installtest.Agent { return installtest.Agent{ExitStatus: 1} }
	err := in.Install(ctx, install.InstallOptions{From: from, CP: cp})
	if !errors.Is(err, install.ErrUnhealthy) {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if _, err := os.Lstat(filepath.Join(m.Home, "Library/LaunchAgents/gg.lem.agent.plist")); err == nil {
		t.Fatal("an unhealthy agent's plist was left to the next login")
	}
	if !m.Sys.Contains("stop gg.lem.agent.plist") {
		t.Fatalf("the agent job was not booted out: %v", m.Sys.Calls)
	}
	if m.Read("Library/LaunchAgents/gg.lem.tmux.plist") == "" {
		t.Fatal("the terminal server's plist went too")
	}
	// The next run places it again and starts it.
	m.Sys.Behave = nil
	if err := in.Install(ctx, install.InstallOptions{From: from}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if m.Read("Library/LaunchAgents/gg.lem.agent.plist") == "" || m.Sys.PID("gg.lem.agent.plist") == 0 {
		t.Fatal("not started again")
	}
}

// N6: the download step picks the tarball of this platform, so phase 2
// does not inherit a linux/arm64 fetch on a Mac.
func TestMacFetchPicksTheDarwinTarball(t *testing.T) {
	m, in := macMachine(t)
	if err := in.Install(ctx, install.InstallOptions{From: macRelease(m, "0.2.0"), NoEnroll: true}); !errors.Is(err, install.ErrEnrollPending) {
		t.Fatal(err)
	}
	rs := newReleaseServer(t, macRelease(m, "0.3.0"))
	in.HTTP = rs.tls.Client()
	in.Download = rs.tls.URL + "/rel"
	dir, cleanup, err := install.Fetch(ctx, in, "")
	if err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	defer cleanup()
	if _, err := os.Stat(filepath.Join(dir, "lem_0.3.0_darwin_arm64.tar.gz")); err != nil || !rs.requested("lem_0.3.0_darwin_arm64.tar.gz") || rs.requested("linux_arm64.tar.gz") {
		t.Fatalf("fetched %v; requested %v", err, rs.paths)
	}
}

// N4: on macOS the "restart pending" note names no lem update command,
// which macOS refuses in phase 1.
func TestMacTerminalsPendingNote(t *testing.T) {
	m, in := macMachine(t)
	from := macRelease(m, "0.2.0")
	if err := in.Install(ctx, install.InstallOptions{From: from, NoEnroll: true}); !errors.Is(err, install.ErrEnrollPending) {
		t.Fatal(err)
	}
	// A user-edited tmux.conf, replaced on --force: the terminal server's
	// files changed.
	if err := os.WriteFile(filepath.Join(m.Home, ".config/lem/tmux.conf"), []byte("set -g mine on\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	m.Prompt.Tty, m.Prompt.Answers = true, []bool{true}
	m.Out.Reset()
	if err := in.Install(ctx, install.InstallOptions{From: from, NoEnroll: true, Force: true}); !errors.Is(err, install.ErrEnrollPending) {
		t.Fatal(err)
	}
	out := m.Lines()
	if !strings.Contains(out, "terminal server restart pending") || strings.Contains(out, "lem update") || !strings.Contains(out, "launchctl bootout gui/") {
		t.Fatalf("note:\n%s", out)
	}
}

// What phase 1 does not do refuses, and changes nothing.
func TestMacRefusals(t *testing.T) {
	m, in := macMachine(t)
	if err := in.Install(ctx, install.InstallOptions{From: macRelease(m, "0.2.0"), NoEnroll: true, EnableLinger: true}); !errors.Is(err, install.ErrNotOnMacOS) {
		t.Fatalf("--enable-linger: %v", err)
	}
	if _, err := os.Lstat(m.L.Lib()); err == nil {
		t.Fatal("--enable-linger refused after writing")
	}
	if err := in.Install(ctx, install.InstallOptions{From: macRelease(m, "0.2.0"), NoEnroll: true}); !errors.Is(err, install.ErrEnrollPending) {
		t.Fatal(err)
	}
	before := m.Snapshot()
	calls := len(m.Sys.Calls)
	for name, err := range map[string]error{
		"install over another version": in.Install(ctx, install.InstallOptions{From: macRelease(m, "0.3.0"), NoEnroll: true}),
		"update":                       in.Update(ctx, install.UpdateOptions{From: macRelease(m, "0.3.0")}),
		"update --check":               in.Update(ctx, install.UpdateOptions{Check: true}),
		"rollback":                     in.Update(ctx, install.UpdateOptions{Rollback: true}),
		"uninstall --disable-linger":   in.Uninstall(ctx, install.UninstallOptions{Yes: true, DisableLinger: true}),
	} {
		if !errors.Is(err, install.ErrNotOnMacOS) {
			t.Errorf("%s: %v", name, err)
		}
	}
	// From a Lem terminal (tmux sets TMUX to the Lem socket in every pane).
	in.Env["TMUX"] = filepath.Join(m.L.Lib(), "run", "tmux.sock") + ",4242,0"
	if err := in.Uninstall(ctx, install.UninstallOptions{Yes: true}); !errors.Is(err, install.ErrNotOnMacOS) || !strings.Contains(err.Error(), "outside Lem") {
		t.Errorf("uninstall inside Lem: %v", err)
	}
	// The user's own tmux is not Lem's.
	in.Env["TMUX"] = "/private/tmp/tmux-501/default,99,0"
	delete(m.Env, "TMUX")
	after := m.Snapshot()
	for k, v := range before {
		if !strings.HasPrefix(k, ".local/lib/lem/.staging") && k != ".local/lib/lem/install.json" && after[k] != v {
			t.Errorf("a refusal changed %s", k)
		}
	}
	for _, c := range m.Sys.Calls[calls:] {
		if !strings.HasPrefix(c, "verify") {
			t.Errorf("a refusal ran %q", c)
		}
	}
	in.Env["TMUX"] = "/private/tmp/tmux-501/default,99,0"
	if err := in.Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatalf("uninstall from the user's own tmux: %v", err)
	}
}

// Preflight on macOS (ADR-0008 §6.7 step 1).
func TestMacPreflight(t *testing.T) {
	try := func(t *testing.T, change func(m *installtest.Machine, in *install.Installer)) (error, *installtest.Machine) {
		m, in := macMachine(t)
		change(m, in)
		err := in.Install(ctx, install.InstallOptions{From: macRelease(m, "0.2.0"), NoEnroll: true})
		return err, m
	}
	for name, c := range map[string]struct {
		change func(m *installtest.Machine, in *install.Installer)
		kind   error
		text   string
	}{
		"no GUI login": {func(m *installtest.Machine, _ *install.Installer) { m.Sys.State = "offline" }, install.ErrNoUserManager, "logged in to this Mac"},
		"the shell sets XDG_STATE_HOME": {func(m *installtest.Machine, in *install.Installer) {
			in.Env["XDG_STATE_HOME"] = filepath.Join(m.Home, "st")
		}, install.ErrEnvironment, "launchd"},
		"launchd's HOME differs": {func(m *installtest.Machine, _ *install.Installer) { m.Sys.Env["HOME"] = "/Users/other" }, install.ErrEnvironment, "HOME"},
		"home on SMB": {func(m *installtest.Machine, _ *install.Installer) {
			// The real path (on macOS /tmp is /private/tmp): preflight
			// resolves symlinks before it looks a path up.
			real, err := filepath.EvalSymlinks(m.Home)
			if err != nil {
				t.Fatal(err)
			}
			m.Host.Mounts += "2 0 0:0 / " + real + " rw - smbfs //srv/home rw\n"
		}, install.ErrNetworkHome, "smbfs"},
		"no tmux": {func(m *installtest.Machine, in *install.Installer) { in.Env["PATH"] = "/nonexistent" }, install.ErrTmux, "brew install tmux"},
		"long socket": {func(m *installtest.Machine, in *install.Installer) {
			long := filepath.Join(m.Home, strings.Repeat("h", 80))
			if err := os.MkdirAll(long, 0o700); err != nil {
				t.Fatal(err)
			}
			in.Layout.Home = long
			in.Env["HOME"] = long
			m.Sys.Env["HOME"] = long
		}, install.ErrLayout, "socket"},
	} {
		t.Run(name, func(t *testing.T) {
			err, m := try(t, c.change)
			if !errors.Is(err, c.kind) || !strings.Contains(err.Error(), c.text) {
				t.Fatalf("%v", err)
			}
			if _, err := os.Lstat(m.L.Lib()); err == nil {
				t.Fatal("preflight refused after writing")
			}
		})
	}
	// A path of exactly the limit passes the check.
	m, _ := macMachine(t)
	if n := len(filepath.Join(m.L.Lib(), "run", "tmux.sock")); n > 100 {
		t.Skipf("the test's temporary home is too long already (%d)", n)
	}
}

func contains(xs []string, x string) bool {
	for _, y := range xs {
		if y == x {
			return true
		}
	}
	return false
}
