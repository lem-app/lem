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
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources"
	"github.com/lem-app/lem/internal/install"
	"github.com/lem-app/lem/internal/install/installtest"
	"github.com/lem-app/lem/internal/release"
	"github.com/lem-app/lem/internal/release/releasetest"
)

var ctx = context.Background()

const cp = "https://cp.example"

func spec(v string) releasetest.Spec { return releasetest.Spec{Version: v} }

// installed is a machine with version v installed, enrolled and running.
func installed(t *testing.T, v string) *installtest.Machine {
	t.Helper()
	m := installtest.NewMachine(t)
	if err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec(v)), CP: cp}); err != nil {
		t.Fatalf("install %s: %v\n%s", v, err, m.Lines())
	}
	return m
}

func link(t *testing.T, p string) string {
	t.Helper()
	s, err := os.Readlink(p)
	if err != nil {
		return ""
	}
	return s
}

func lib(m *installtest.Machine, rel string) string { return filepath.Join(m.L.Lib(), rel) }

type rec struct {
	Schema int
	Dirs   []string
	Files  []struct {
		Path   string
		SHA256 []string
		Links  []string
	}
	Versions map[string]struct{ Failed bool }
	Linger   bool `json:"linger_enabled_by_lem"`
	Pending  *struct{ Op, From, To, Step string }
	Result   string
}

func record(t *testing.T, m *installtest.Machine) rec {
	t.Helper()
	var r rec
	b, err := os.ReadFile(lib(m, "install.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func (r rec) has(path string) bool {
	for _, f := range r.Files {
		if f.Path == path {
			return true
		}
	}
	return false
}

// A fresh install (§6.4): the version directory from the archive, the
// links, the units rendered with absolute paths, lem-tmux then (only once
// enrolled) the engine, healthy.
func TestFreshInstall(t *testing.T) {
	m := installed(t, "0.1.0")
	if got := link(t, lib(m, "current")); got != "0.1.0" {
		t.Fatalf("current -> %q", got)
	}
	if got := link(t, filepath.Join(m.Home, ".local/bin/lem")); got != m.L.CurrentBin() {
		t.Fatalf("~/.local/bin/lem -> %q", got)
	}
	engine := m.Read(".config/systemd/user/lem-engine.service")
	if !strings.Contains(engine, `ExecStart="`+m.L.CurrentBin()+`" engine run`) || !strings.Contains(engine, `Environment="LEM_TMUX_BIN=`+m.Tmux+`"`) {
		t.Fatalf("rendered unit:\n%s", engine)
	}
	if !strings.Contains(m.Read(".config/systemd/user/lem-tmux.service"), `ExecStart="`+m.Tmux+`" -D`) || m.Read(".config/lem/tmux.conf") == "" {
		t.Fatal("lem-tmux.service or tmux.conf")
	}
	for _, n := range []string{"lem", "units/lem-engine.service", "LICENSE", "SOURCE", release.ManifestName, release.SignatureName} {
		if _, err := os.Stat(lib(m, "0.1.0/"+n)); err != nil {
			t.Errorf("0.1.0/%s: %v", n, err)
		}
	}
	if fi, _ := os.Stat(m.L.Lib()); fi.Mode().Perm() != 0o700 {
		t.Fatalf("library mode %v", fi.Mode())
	}
	if m.Sys.Running() != "0.1.0" || !m.Sys.Contains("enable --now lem-tmux.service") {
		t.Fatalf("running %q, calls %v", m.Sys.Running(), m.Sys.Calls)
	}
	// The verify gate saw the rendered units (running V/lem, which exists).
	if len(m.Sys.Verified) != 2 || !strings.Contains(string(m.Sys.Verified[1]), lib(m, "0.1.0/lem")) {
		t.Fatalf("verified %q", m.Sys.Verified)
	}
	// Linger stays off without consent (I-05), and staging is gone.
	if m.Sys.LingerOn || !strings.Contains(m.Lines(), "Linger left off") {
		t.Fatalf("linger: %v\n%s", m.Sys.LingerOn, m.Lines())
	}
	if names, _ := filepath.Glob(lib(m, ".staging-*")); len(names) != 0 {
		t.Fatalf("staging left: %v", names)
	}
	r := record(t, m)
	for _, p := range []string{lib(m, "0.1.0/lem"), lib(m, "current"), filepath.Join(m.L.UnitDir(), "lem-engine.service")} {
		if !r.has(p) {
			t.Errorf("not recorded: %s", p)
		}
	}
}

// I-03: a re-install of the same version rewrites nothing and restarts
// nothing; a user-edited unit is reported, with a diff, and kept.
func TestReinstallIsIdempotent(t *testing.T) {
	m := installed(t, "0.1.0")
	from := m.Release(spec("0.1.0"))
	enginePID, tmuxPID := m.Sys.PID("lem-engine.service"), m.Sys.PID("lem-tmux.service")
	unit := filepath.Join(m.L.UnitDir(), "lem-tmux.service")
	edited := m.Read(".config/systemd/user/lem-tmux.service") + "Nice=5\n"
	if err := os.WriteFile(unit, []byte(edited), 0o644); err != nil {
		t.Fatal(err)
	}
	before := inodes(t, m)
	m.Out.Reset()
	if err := m.Installer().Install(ctx, install.InstallOptions{From: from, CP: cp}); err != nil {
		t.Fatal(err)
	}
	if after := inodes(t, m); !maps.Equal(before, after) {
		t.Fatalf("files rewritten:\nbefore %v\nafter  %v", before, after)
	}
	if m.Sys.PID("lem-engine.service") != enginePID || m.Sys.PID("lem-tmux.service") != tmuxPID {
		t.Fatal("a unit was restarted")
	}
	if m.Read(".config/systemd/user/lem-tmux.service") != edited || !strings.Contains(m.Lines(), "+ Nice=5") && !strings.Contains(m.Lines(), "- Nice=5") {
		t.Fatalf("the edited unit was not kept and reported:\n%s", m.Lines())
	}
}

// inodes maps every path under HOME to its inode and size (a rewrite by
// rename changes the inode).
func inodes(t *testing.T, m *installtest.Machine) map[string]string {
	t.Helper()
	out := map[string]string{}
	_ = filepath.Walk(m.Home, func(p string, fi os.FileInfo, err error) error {
		if err == nil && !fi.IsDir() && !strings.HasSuffix(p, "install.json") {
			out[p] = fmt.Sprintf("%d/%d", fi.Sys().(*syscall.Stat_t).Ino, fi.Size())
		}
		return nil
	})
	return out
}

// I-06: unattended without consent, the install stops at enrollment: no
// machine, the engine never started, the resume command printed; lem install
// again resumes. Enrolled to another control plane: refused, nothing
// written.
func TestEnrollmentHandOff(t *testing.T) {
	m := installtest.NewMachine(t)
	from := m.Release(spec("0.1.0"))
	err := m.Installer().Install(ctx, install.InstallOptions{From: from})
	if !errors.Is(err, install.ErrEnrollPending) || !strings.Contains(err.Error(), "lem install") {
		t.Fatalf("no --cp: %v", err)
	}
	m.Enroll.NeedsTerm = true
	err = m.Installer().Install(ctx, install.InstallOptions{From: from, CP: cp})
	if !errors.Is(err, install.ErrEnrollPending) || !strings.Contains(err.Error(), "--expect-issuer") {
		t.Fatalf("needs a terminal: %v", err)
	}
	if m.Sys.Contains("enable --now lem-engine.service") || m.Sys.Running() != "" {
		t.Fatal("the engine was started before enrollment")
	}
	if _, err := os.Stat(filepath.Join(m.L.StateDir(), "enrollment.json")); err == nil {
		t.Fatal("enrolled without consent")
	}
	m.Enroll.NeedsTerm = false
	if err := m.Installer().Install(ctx, install.InstallOptions{From: from, CP: cp}); err != nil {
		t.Fatalf("resume: %v", err)
	}
	if m.Sys.Running() != "0.1.0" {
		t.Fatal("not running after the resume")
	}

	other := installtest.NewMachine(t)
	other.Enrolled("https://other.example", 1)
	before := other.Snapshot()
	err = other.Installer().Install(ctx, install.InstallOptions{From: other.Release(spec("0.1.0")), CP: cp})
	if !errors.Is(err, install.ErrOtherControlPlane) || !maps.Equal(before, other.Snapshot()) {
		t.Fatalf("another cp_origin: %v", err)
	}
}

// The default control plane (the hosted service; cmd/lem sets
// enroll.DefaultCPOrigin): without --cp an unenrolled machine is enrolled
// there, after one line naming it; --cp overrides it; an existing
// enrollment wins over it; --no-enroll stops before enrolling. The fake
// enroller contacts nothing.
func TestDefaultControlPlane(t *testing.T) {
	const hosted = "https://app.lem.gg"
	withDefault := func(m *installtest.Machine) *install.Installer {
		in := m.Installer()
		in.DefaultCP = hosted
		return in
	}

	// No --cp, not enrolled: enrolled to the default, said first.
	m := installtest.NewMachine(t)
	if err := withDefault(m).Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0"))}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if len(m.Enroll.Origins) != 1 || m.Enroll.Origins[0] != hosted || m.Sys.Running() != "0.1.0" {
		t.Fatalf("enrolled to %v, running %q", m.Enroll.Origins, m.Sys.Running())
	}
	if !strings.Contains(m.Lines(), "enrolling this machine to "+hosted+", the hosted service") {
		t.Fatalf("the control plane was not named before enrolling:\n%s", m.Lines())
	}

	// --cp overrides the default.
	m = installtest.NewMachine(t)
	if err := withDefault(m).Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0")), CP: cp}); err != nil {
		t.Fatal(err)
	}
	if len(m.Enroll.Origins) != 1 || m.Enroll.Origins[0] != cp || !strings.Contains(m.Lines(), "enrolling this machine to "+cp) {
		t.Fatalf("--cp: enrolled to %v", m.Enroll.Origins)
	}

	// Enrolled to a self-hosted control plane: no --cp keeps it there.
	m = installtest.NewMachine(t)
	m.Enrolled("https://self.example", 1)
	if err := withDefault(m).Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0"))}); err != nil {
		t.Fatal(err)
	}
	if len(m.Enroll.Origins) != 0 || !strings.Contains(m.Lines(), "enrolled to https://self.example") || strings.Contains(m.Lines(), hosted) {
		t.Fatalf("an existing enrollment was re-pointed: %v\n%s", m.Enroll.Origins, m.Lines())
	}

	// Unattended without consent: stops at enrollment with the one command
	// that finishes it, by absolute paths and without --cp; that command
	// (lem install --from the same directory) then finishes it.
	m = installtest.NewMachine(t)
	m.Enroll.NeedsTerm = true
	from := m.Release(spec("0.1.0"))
	err := withDefault(m).Install(ctx, install.InstallOptions{From: from})
	want := "\n    " + m.L.CurrentBin() + " install --from " + from + "\n"
	if !errors.Is(err, install.ErrEnrollPending) || !strings.Contains(err.Error(), want) || !strings.Contains(err.Error(), "Lem is installed. One step is left") {
		t.Fatalf("unattended: %v", err)
	}
	m.Enroll.NeedsTerm = false
	if err := withDefault(m).Install(ctx, install.InstallOptions{From: from}); err != nil || m.Sys.Running() != "0.1.0" {
		t.Fatalf("the printed command did not finish it: %v", err)
	}

	// --no-enroll: installed, not enrolled, the engine not started.
	m = installtest.NewMachine(t)
	err = withDefault(m).Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0")), NoEnroll: true})
	if !errors.Is(err, install.ErrEnrollPending) || !strings.Contains(err.Error(), "--no-enroll") {
		t.Fatalf("--no-enroll: %v", err)
	}
	if len(m.Enroll.Origins) != 0 || m.Sys.Contains("enable --now lem-engine.service") || m.Sys.Running() != "" {
		t.Fatalf("--no-enroll enrolled %v or started the engine", m.Enroll.Origins)
	}
}

// failingEnroller returns err and enrols nothing.
type failingEnroller struct{ err error }

func (f failingEnroller) Enroll(context.Context, string) error { return f.err }

// Only the states one step from done are ErrEnrollPending (lem install
// exits 3): --no-enroll, no control plane, no terminal to confirm on. A
// declined approver and every other enrollment error are ErrEnrollFailed
// (exit 1), each with its reason; the decline says plainly what it means.
func TestEnrollmentOutcomes(t *testing.T) {
	for _, c := range []struct {
		name    string
		err     error
		pending bool
		want    string
	}{
		{"no terminal", install.ErrEnrollmentNeedsConsent, true, "One step is left"},
		{"declined", install.ErrEnrollmentDeclined, false, "someone else saw it: do not try again until you know who"},
		{"network", errors.New("enroll: dial tcp: connection refused"), false, "enrolling this machine failed: enroll: dial tcp: connection refused"},
	} {
		m := installtest.NewMachine(t)
		in := m.Installer()
		in.DefaultCP = "https://app.lem.gg"
		in.Enroll = failingEnroller{c.err}
		from := m.Release(spec("0.1.0"))
		err := in.Install(ctx, install.InstallOptions{From: from})
		if errors.Is(err, install.ErrEnrollPending) != c.pending || errors.Is(err, install.ErrEnrollFailed) == c.pending ||
			!strings.Contains(err.Error(), c.want) || !strings.Contains(err.Error(), m.L.CurrentBin()+" install --from "+from) {
			t.Errorf("%s: %v", c.name, err)
		}
		if m.Sys.Contains("enable --now lem-engine.service") {
			t.Errorf("%s: the engine was started", c.name)
		}
	}
}

// N1: the printed command names install.sh's staging directory; when a
// later run removed it, the way on is the install line again.
func TestResumeWithTheStagingDirectoryGone(t *testing.T) {
	m := installtest.NewMachine(t)
	gone := filepath.Join(m.L.Lib(), ".staging-0123456789abcdef01234567")
	err := m.Installer().Install(ctx, install.InstallOptions{From: gone, CP: cp})
	if !errors.Is(err, install.ErrLayout) || !strings.Contains(err.Error(), "is gone") ||
		!strings.Contains(err.Error(), "curl -fsSL https://lem.gg/install.sh | sh -s -- --cp "+cp) {
		t.Fatalf("%v", err)
	}
}

// I-07 and §6.3: each preflight refusal is typed and changes nothing.
func TestPreflightRefusals(t *testing.T) {
	for name, c := range map[string]struct {
		setup func(m *installtest.Machine, in *install.Installer)
		want  error
	}{
		"root":                {func(m *installtest.Machine, in *install.Installer) { in.EUID = 0 }, install.ErrRoot},
		"no user manager":     {func(m *installtest.Machine, in *install.Installer) { m.Sys.State = "offline" }, install.ErrNoUserManager},
		"no manager socket":   {func(m *installtest.Machine, in *install.Installer) { in.Layout.RuntimeDir = m.T.TempDir() }, install.ErrNoUserManager},
		"HOME differs":        {func(m *installtest.Machine, in *install.Installer) { m.Sys.Env["HOME"] = "/home/other" }, install.ErrEnvironment},
		"XDG_STATE_HOME set":  {func(m *installtest.Machine, in *install.Installer) { m.Sys.Env["XDG_STATE_HOME"] = "/var/state" }, install.ErrEnvironment},
		"config outside HOME": {func(m *installtest.Machine, in *install.Installer) { in.Layout.ConfigHome = "/etc/xdg" }, install.ErrLayout},
		"HOME on NFS": {func(m *installtest.Machine, in *install.Installer) {
			m.Host.Mounts += "50 22 0:60 / " + filepath.Dir(m.Home) + " rw - nfs4 srv:/home rw\n"
		}, install.ErrNetworkHome},
		"state on sshfs": {func(m *installtest.Machine, in *install.Installer) {
			m.Host.Mounts += "51 22 0:61 / " + m.L.StateHome + " rw - fuse.sshfs h: rw\n"
		}, install.ErrNetworkHome},
		"config on sshfs": {func(m *installtest.Machine, in *install.Installer) {
			m.Host.Mounts += "52 22 0:62 / " + m.L.ConfigHome + " rw - fuse.sshfs h: rw\n"
		}, install.ErrNetworkHome},
		"library on NFS": {func(m *installtest.Machine, in *install.Installer) {
			m.Host.Mounts += "53 22 0:63 / " + filepath.Join(m.Home, ".local") + " rw - nfs srv:/l rw\n"
		}, install.ErrNetworkHome},
		// The library and ~/.local/bin alone (the state directory is not
		// under either), so only their own entries in the check refuse.
		"only ~/.local/lib on NFS": {func(m *installtest.Machine, in *install.Installer) {
			m.Host.Mounts += "54 22 0:64 / " + filepath.Join(m.Home, ".local", "lib") + " rw - nfs4 srv:/lib rw\n"
		}, install.ErrNetworkHome},
		"only ~/.local/bin on NFS": {func(m *installtest.Machine, in *install.Installer) {
			m.Host.Mounts += "55 22 0:65 / " + filepath.Join(m.Home, ".local", "bin") + " rw - nfs4 srv:/bin rw\n"
		}, install.ErrNetworkHome},
		"no tmux":       {func(m *installtest.Machine, in *install.Installer) { in.Env["PATH"] = "/nonexistent" }, install.ErrTmux},
		"tmux 3.1":      {func(m *installtest.Machine, in *install.Installer) { m.Runner.TmuxVersion = "tmux 3.1c" }, install.ErrTmux},
		"tmux nonsense": {func(m *installtest.Machine, in *install.Installer) { m.Runner.TmuxVersion = "what" }, install.ErrTmux},
	} {
		t.Run(name, func(t *testing.T) {
			m := installtest.NewMachine(t)
			from := m.Release(spec("0.1.0"))
			in := m.Installer()
			in.Env = maps.Clone(in.Env)
			c.setup(m, in)
			before := m.Snapshot()
			err := in.Install(ctx, install.InstallOptions{From: from, CP: cp})
			var r *install.Refusal
			if !errors.Is(err, c.want) || !errors.As(err, &r) {
				t.Fatalf("got %v, want %v", err, c.want)
			}
			if !maps.Equal(before, m.Snapshot()) {
				t.Fatal("preflight changed HOME")
			}
		})
	}
	// The tmux hint names the distribution's command.
	m := installtest.NewMachine(t)
	m.Runner.TmuxVersion = "tmux 2.9"
	err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0"))})
	if err == nil || !strings.Contains(err.Error(), "apt install tmux") {
		t.Fatalf("hint: %v", err)
	}
}

// I-07: another lem earlier on PATH is warned about, not refused.
func TestNameCheckWarns(t *testing.T) {
	m := installtest.NewMachine(t)
	other := t.TempDir()
	if err := os.WriteFile(filepath.Join(other, "lem"), []byte("#!/bin/false\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	in := m.Installer()
	in.Env = maps.Clone(in.Env)
	in.Env["PATH"] = other + ":" + in.Env["PATH"]
	if err := in.Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0")), CP: cp}); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(m.Lines(), "warning: on your shell's PATH, `lem` is "+filepath.Join(other, "lem")) {
		t.Fatalf("no warning:\n%s", m.Lines())
	}
}

// R-01, R-02, R-05 at the installer: a tampered tarball, a foreign
// signature or no tarball for this architecture is refused before
// extraction; an existing installation is byte-identical afterwards.
func TestReleaseRefusalsChangeNothing(t *testing.T) {
	m := installed(t, "0.1.0")
	from := m.Release(spec("0.2.0"))
	tgz := filepath.Join(from, "lem_0.2.0_linux_amd64.tar.gz")
	b, _ := os.ReadFile(tgz)
	b[len(b)/3] ^= 0x40
	if err := os.WriteFile(tgz, b, 0o600); err != nil {
		t.Fatal(err)
	}
	before := m.Snapshot()
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: from}); !errors.Is(err, release.ErrHash) {
		t.Fatalf("tampered tarball: %v", err)
	}
	if !maps.Equal(before, m.Snapshot()) {
		t.Fatal("a refused update changed the installation")
	}
	stranger := releasetest.NewKey()
	foreign := t.TempDir()
	if _, err := releasetest.Write(foreign, stranger, spec("0.2.0")); err != nil {
		t.Fatal(err)
	}
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: foreign}); !errors.Is(err, release.ErrUnknownKey) {
		t.Fatalf("foreign key: %v", err)
	}
	arm := m.Release(releasetest.Spec{Version: "0.2.0", Arch: "arm64"})
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: arm}); !errors.Is(err, release.ErrNoTarball) {
		t.Fatalf("arm64 only: %v", err)
	}
	if !maps.Equal(before, m.Snapshot()) {
		t.Fatal("a refused update changed the installation")
	}
	// R-04 through the installer: a signed archive with a symlink.
	evil := m.Release(releasetest.Spec{Version: "0.2.0", Extra: []releasetest.TarEntry{{Name: "SOURCE", Type: '2', Linkname: "/etc/passwd"}}})
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: evil}); !errors.Is(err, release.ErrArchive) {
		t.Fatalf("symlink entry: %v", err)
	}
	if !maps.Equal(before, m.Snapshot()) {
		t.Fatal("a refused archive changed the installation")
	}
}

// R-06: the tarball in --from DIR swapped after it was hashed has no
// effect: only the staged copy is extracted.
func TestSwapAfterHashUsesTheStagedCopy(t *testing.T) {
	m := installtest.NewMachine(t)
	from := m.Release(spec("0.1.0"))
	tgz := filepath.Join(from, "lem_0.1.0_linux_amd64.tar.gz")
	in := m.Installer()
	install.SetHook(in, func(step string) error {
		if step == "staged" {
			evil := releasetest.Tarball([]releasetest.TarEntry{
				{Name: "lem", Body: releasetest.ELF("amd64", "EVIL")},
				{Name: "units/lem-engine.service", Body: []byte(releasetest.DefaultTemplates().Engine)},
				{Name: "units/lem-tmux.service", Body: []byte(releasetest.DefaultTemplates().Tmux)},
				{Name: "units/tmux.conf", Body: []byte("run-shell evil\n")},
			})
			return os.WriteFile(tgz, evil, 0o600)
		}
		return nil
	})
	if err := in.Install(ctx, install.InstallOptions{From: from, CP: cp}); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(m.Read(".local/lib/lem/0.1.0/lem"), "EVIL") || strings.Contains(m.Read(".config/lem/tmux.conf"), "evil") {
		t.Fatal("the swapped tarball was used")
	}
}

// R-13: the embedded templates (what the tarball ships) render under the
// frozen rules; a release whose templates break them, or that systemd
// refuses, changes nothing.
func TestTemplateRefusalsChangeNothing(t *testing.T) {
	for _, n := range []string{"lem-engine.service", "lem-tmux.service", "tmux.conf"} {
		b, err := resources.Units.ReadFile("units/" + n)
		if err != nil {
			t.Fatal(err)
		}
		out, err := install.Render(n, b, "/home/u/.local/lib/lem/current/lem", "/usr/bin/tmux")
		if err != nil {
			t.Fatalf("embedded %s: %v", n, err)
		}
		if strings.Contains(string(out), "@") && n != "tmux.conf" {
			t.Fatalf("%s still holds a token:\n%s", n, out)
		}
	}
	m := installed(t, "0.1.0")
	before := m.Snapshot()
	for name, tpl := range map[string]releasetest.Templates{
		"tmux.conf placeholder": {Conf: "run-shell @TMUX_BIN@\n"},
		"WorkingDirectory":      {Engine: "[Service]\nWorkingDirectory=@LEM_BIN@\nExecStart=@LEM_BIN@ engine run\n"},
		"unknown token":         {Engine: "[Service]\nExecStart=@LEM_BIN@ engine run --home=@HOME@\n"},
	} {
		from := m.Release(releasetest.Spec{Version: "0.2.0", Templates: tpl})
		if err := m.Installer().Update(ctx, install.UpdateOptions{From: from}); !errors.Is(err, install.ErrTemplate) {
			t.Errorf("%s: %v", name, err)
		}
		if !maps.Equal(before, m.Snapshot()) {
			t.Fatalf("%s: the refusal changed the installation", name)
		}
	}
	m.Sys.VerifyErr = errors.New("lem-engine.service: Unknown section")
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))}); !errors.Is(err, install.ErrVerify) {
		t.Fatalf("verify: %v", err)
	}
	if !maps.Equal(before, m.Snapshot()) || m.Sys.Running() != "0.1.0" {
		t.Fatal("a verify refusal changed the installation")
	}
}

// I-09, I-12: an update places the new release's templates (signed data,
// rendered by the old binary), restarts only the engine (the terminal
// server is left alone even though tmux.conf changed), and deletes the
// old previous only once the new version is healthy.
func TestUpdate(t *testing.T) {
	m := installed(t, "0.1.0")
	tmuxPID := m.Sys.PID("lem-tmux.service")
	next := releasetest.DefaultTemplates()
	next.Engine = strings.Replace(next.Engine, "RestartPreventExitStatus=3 4", "RestartPreventExitStatus=3 4\nTimeoutStopSec=30", 1)
	next.Conf = "set -s exit-empty off\nset -g history-limit 20000\n"
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(releasetest.Spec{Version: "0.2.0", Templates: next})}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if link(t, lib(m, "current")) != "0.2.0" || link(t, lib(m, "previous")) != "0.1.0" || m.Sys.Running() != "0.2.0" {
		t.Fatalf("current %s previous %s running %s", link(t, lib(m, "current")), link(t, lib(m, "previous")), m.Sys.Running())
	}
	if !strings.Contains(m.Read(".config/systemd/user/lem-engine.service"), "TimeoutStopSec=30") || !strings.Contains(m.Read(".config/lem/tmux.conf"), "20000") {
		t.Fatal("the new templates were not placed")
	}
	if m.Sys.PID("lem-tmux.service") != tmuxPID || !strings.Contains(m.Lines(), "terminal server restart pending") {
		t.Fatalf("lem-tmux.service was restarted, or the pending restart not said:\n%s", m.Lines())
	}
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.3.0"))}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(lib(m, "0.1.0")); !os.IsNotExist(err) || link(t, lib(m, "previous")) != "0.2.0" {
		t.Fatalf("the old previous was not removed after a healthy update: %v", err)
	}
	r := record(t, m)
	if r.Pending != nil || r.Result != "" {
		t.Fatalf("record %+v", r)
	}
	// An update of the version already installed does nothing.
	m.Out.Reset()
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.3.0"))}); err != nil || !strings.Contains(m.Lines(), "already installed") {
		t.Fatalf("%v %s", err, m.Lines())
	}
	// --restart-terminals, non-interactive: the flag is the answer.
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.3.0")), RestartTerminals: true}); err != nil || m.Sys.PID("lem-tmux.service") == tmuxPID {
		t.Fatalf("--restart-terminals: %v", err)
	}
}

// I-08: an older signed release, or the installed version with other
// hashes, is refused; --allow-downgrade needs an interactive yes.
func TestDowngradeRefused(t *testing.T) {
	m := installed(t, "0.2.0")
	before := m.Snapshot()
	old := m.Release(spec("0.1.0"))
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: old}); !errors.Is(err, install.ErrDowngrade) {
		t.Fatalf("older: %v", err)
	}
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: old, AllowDowngrade: true}); !errors.Is(err, install.ErrDowngrade) {
		t.Fatalf("--allow-downgrade unattended: %v", err)
	}
	other := m.Release(releasetest.Spec{Version: "0.2.0", Commit: strings.Repeat("cd", 20)})
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: other}); !errors.Is(err, install.ErrSameVersion) {
		t.Fatalf("same version, other hashes: %v", err)
	}
	if err := m.Installer().Install(ctx, install.InstallOptions{From: other, CP: cp}); !errors.Is(err, install.ErrSameVersion) {
		t.Fatalf("install, same version, other hashes: %v", err)
	}
	if err := m.Installer().Install(ctx, install.InstallOptions{From: old, CP: cp}); !errors.Is(err, install.ErrDowngrade) {
		t.Fatalf("install of an older version: %v", err)
	}
	if !maps.Equal(before, m.Snapshot()) {
		t.Fatal("a refused downgrade changed the installation")
	}
	m.Prompt.Tty, m.Prompt.Answers = true, []bool{true}
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: old, AllowDowngrade: true}); err != nil || link(t, lib(m, "current")) != "0.1.0" {
		t.Fatalf("an explicit downgrade: %v", err)
	}
}

// I-10, consent: a release whose format lines change needs --accept-format-
// change or an interactive yes; otherwise nothing changes.
func TestFormatChangeConsent(t *testing.T) {
	m := installed(t, "0.1.0")
	m.StateSchema(1)
	before := m.Snapshot()
	migrating := releasetest.Spec{Version: "0.2.0", Formats: []release.Format{{Kind: "enrollment", Schema: 1}, {Kind: "install", Schema: 1}, {Kind: "state", Schema: 2}}}
	from := m.Release(migrating)
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: from}); !errors.Is(err, install.ErrFormatChange) {
		t.Fatalf("unattended: %v", err)
	}
	m.Prompt.Tty, m.Prompt.Answers = true, []bool{false}
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: from}); !errors.Is(err, install.ErrNotConfirmed) {
		t.Fatalf("interactive no: %v", err)
	}
	if !strings.Contains(m.Lines(), "cannot be rolled back automatically") || !maps.Equal(before, m.Snapshot()) {
		t.Fatal("no warning, or a refused format change changed the installation")
	}
	// An unknown kind is not this binary's business: no consent needed.
	extra := releasetest.Spec{Version: "0.2.0", Formats: []release.Format{{Kind: "enrollment", Schema: 1}, {Kind: "install", Schema: 1}, {Kind: "state", Schema: 1}, {Kind: "zebra", Schema: 1}}}
	m.Prompt.Tty = false
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(extra)}); err != nil {
		t.Fatalf("an unknown kind: %v", err)
	}
	m2 := installed(t, "0.1.0")
	if err := m2.Installer().Update(ctx, install.UpdateOptions{From: m2.Release(migrating), AcceptFormatChange: true}); err != nil {
		t.Fatalf("--accept-format-change: %v", err)
	}
}

func behave(fn func(v string) installtest.Engine) func(string) installtest.Engine { return fn }

// I-11: a release that never stays up is rolled back after reset-failed;
// the old version comes up healthy under its own re-rendered units, even
// when the new unit file is one it cannot run under.
// A failed engine unit (no restart coming: its start limit reached, or an
// exit status it is not restarted after) fails the health check at once,
// not after the 60 s timeout, so the rollback's start falls inside the
// start-limit window and depends on its reset-failed (the lifecycle plant
// run on GitHub: a rollback 60 s later got past the limit anyway).
func TestHealthFailsAtOnceWhenTheEngineFailed(t *testing.T) {
	m := installed(t, "0.1.0")
	m.Sys.Behave = behave(func(v string) installtest.Engine {
		return installtest.Engine{Connects: true, CrashLoop: v == "0.2.0"}
	})
	start := m.Clock.Now()
	err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))})
	if !errors.Is(err, install.ErrUnhealthy) || !strings.Contains(err.Error(), "failed and is not restarting") {
		t.Fatalf("got %v\n%s", err, m.Lines())
	}
	// The rollback's own health check takes its 20 s of stability; the
	// failed version must not have used the 60 s timeout before it.
	if took := m.Clock.Now().Sub(start); took >= 60*time.Second {
		t.Fatalf("the update took %s of the clock: the failed unit waited out the timeout", took)
	}
}

func TestRollbackOnCrash(t *testing.T) {
	m := installed(t, "0.1.0")
	oldEngine := m.Read(".config/systemd/user/lem-engine.service")
	bad := releasetest.DefaultTemplates()
	bad.Engine = strings.Replace(bad.Engine, "engine run", "engine run --flag-the-old-binary-rejects", 1)
	m.Sys.Behave = behave(func(v string) installtest.Engine {
		return installtest.Engine{Connects: true, CrashLoop: v == "0.2.0"}
	})
	err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(releasetest.Spec{Version: "0.2.0", Templates: bad})})
	if !errors.Is(err, install.ErrUnhealthy) || !strings.Contains(err.Error(), "rolled back to 0.1.0") {
		t.Fatalf("got %v\n%s", err, m.Lines())
	}
	if link(t, lib(m, "current")) != "0.1.0" || m.Sys.Running() != "0.1.0" {
		t.Fatal("not rolled back")
	}
	if got := m.Read(".config/systemd/user/lem-engine.service"); got != oldEngine {
		t.Fatalf("the old units were not re-rendered:\n%s", got)
	}
	if _, err := os.Stat(lib(m, "0.2.0/lem")); err != nil {
		t.Fatal("the failed version was not kept for diagnosis")
	}
	r := record(t, m)
	if !r.Versions["0.2.0"].Failed || r.Pending != nil || !strings.Contains(r.Result, "rolled back") {
		t.Fatalf("record %+v", r)
	}
	if i, j := lastIndex(m.Sys.Calls, "reset-failed lem-engine.service"), lastIndex(m.Sys.Calls, "start lem-engine.service"); i < 0 || j != i+1 {
		t.Fatalf("no reset-failed right before the rollback's start: %v", m.Sys.Calls)
	}
	// A version marked failed is never a rollback target.
	if err := m.Installer().Update(ctx, install.UpdateOptions{Rollback: true}); !errors.Is(err, install.ErrNoRollbackTarget) {
		t.Fatalf("--rollback after a failed update: %v", err)
	}
	// The rollback target failing too is reported as such.
	m2 := installed(t, "0.1.0")
	m2.Sys.Behave = behave(func(string) installtest.Engine { return installtest.Engine{CrashLoop: true} })
	if err := m2.Installer().Update(ctx, install.UpdateOptions{From: m2.Release(spec("0.2.0"))}); !errors.Is(err, install.ErrRollbackFailed) {
		t.Fatalf("a failed rollback: %v", err)
	}
}

func lastIndex(s []string, v string) int {
	for i := len(s) - 1; i >= 0; i-- {
		if s[i] == v {
			return i
		}
	}
	return -1
}

// I-11 and §8.4: if the old engine was connected, the new one must reach
// connected, judged by status.json's pid = MainPID and since; a stale
// "connected" left by the old engine killed with SIGKILL does not count.
// With the control plane down before the update there is no rollback.
func TestHealthNeedsConnectedByPID(t *testing.T) {
	m := installed(t, "0.1.0")
	m.Sys.Behave = behave(func(v string) installtest.Engine { return installtest.Engine{Connects: v != "0.2.0"} })
	m.Sys.KillHard = true // the old engine's "connected" stays on disk
	err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))})
	if !errors.Is(err, install.ErrUnhealthy) || !strings.Contains(err.Error(), "connect") {
		t.Fatalf("a never-connecting release passed: %v", err)
	}
	if m.Sys.Running() != "0.1.0" {
		t.Fatal("not rolled back")
	}

	// The stale-status case directly: a status.json naming the old pid as
	// connected while the new engine writes nothing.
	m2 := installed(t, "0.1.0")
	oldPID := m2.Sys.PID("lem-engine.service")
	m2.Sys.Behave = behave(func(v string) installtest.Engine {
		if v == "0.2.0" {
			return installtest.Engine{Silent: true, OnStart: func(string, int) { m2.WriteStatus(oldPID, "connected", m2.Clock.Now()) }}
		}
		return installtest.Engine{Connects: true}
	})
	if err := m2.Installer().Update(ctx, install.UpdateOptions{From: m2.Release(spec("0.2.0"))}); !errors.Is(err, install.ErrUnhealthy) {
		t.Fatalf("a stale connected counted: %v", err)
	}

	// S-4: the wall clock stepping (a board without an RTC syncing NTP
	// right after boot) between the unit's start and the engine's write
	// does not make a genuine connected look stale: the pid decides.
	for _, step := range []time.Duration{-10 * time.Minute, 10 * time.Minute} {
		m3 := installed(t, "0.1.0")
		m3.Sys.Behave = behave(func(v string) installtest.Engine {
			if v == "0.2.0" {
				return installtest.Engine{Silent: true, OnStart: func(_ string, pid int) {
					m3.WriteStatus(pid, "connected", m3.Clock.Now().Add(step))
				}}
			}
			return installtest.Engine{Connects: true}
		})
		if err := m3.Installer().Update(ctx, install.UpdateOptions{From: m3.Release(spec("0.2.0"))}); err != nil || m3.Sys.Running() != "0.2.0" {
			t.Fatalf("a clock step of %s rolled back a healthy update: %v", step, err)
		}
	}

	// Control plane down before the update: the old engine was not
	// connected, so a new one that cannot connect either is healthy.
	m4 := installtest.NewMachine(t)
	m4.Sys.Behave = behave(func(string) installtest.Engine { return installtest.Engine{Connects: false} })
	if err := m4.Installer().Install(ctx, install.InstallOptions{From: m4.Release(spec("0.1.0")), CP: cp}); err != nil {
		t.Fatal(err)
	}
	if err := m4.Installer().Update(ctx, install.UpdateOptions{From: m4.Release(spec("0.2.0"))}); err != nil || m4.Sys.Running() != "0.2.0" {
		t.Fatalf("an outage caused a rollback: %v", err)
	}
}

// Revocation during the update (exit status 3) is reported, not rolled
// back (§8.4).
func TestRevokedDuringUpdate(t *testing.T) {
	m := installed(t, "0.1.0")
	m.Sys.Behave = behave(func(v string) installtest.Engine {
		if v == "0.2.0" {
			return installtest.Engine{ExitStatus: 3}
		}
		return installtest.Engine{Connects: true}
	})
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))}); !errors.Is(err, install.ErrRevoked) {
		t.Fatalf("got %v", err)
	}
	if link(t, lib(m, "current")) != "0.2.0" {
		t.Fatal("a revocation was rolled back")
	}
}

// I-10, the floor: a new version that migrated state.json (here while its
// last restart was in flight, so only after the stop) is not rolled back
// across the format change; it stays current, is reset-failed and started
// again, and lem status says why. The floor is read after the stop.
func TestRollbackFloor(t *testing.T) {
	m := installed(t, "0.1.0")
	m.StateSchema(1)
	migrating := releasetest.Spec{Version: "0.2.0", Formats: []release.Format{{Kind: "enrollment", Schema: 1}, {Kind: "install", Schema: 1}, {Kind: "state", Schema: 2}}}
	m.Sys.Behave = behave(func(v string) installtest.Engine {
		if v == "0.2.0" {
			return installtest.Engine{CrashLoop: true}
		}
		return installtest.Engine{Connects: true}
	})
	m.Sys.OnStop = func(version string) {
		if version == "0.2.0" {
			m.StateSchema(2) // the restart systemd had in flight migrates
		}
	}
	err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(migrating), AcceptFormatChange: true})
	if !errors.Is(err, install.ErrRollbackFloor) || !strings.Contains(err.Error(), "the fix is a newer release") {
		t.Fatalf("got %v", err)
	}
	if link(t, lib(m, "current")) != "0.2.0" {
		t.Fatal("rolled back across a format change")
	}
	calls := m.Sys.Calls
	if i, j := lastIndex(calls, "reset-failed lem-engine.service"), lastIndex(calls, "start lem-engine.service"); i < 0 || j != i+1 {
		t.Fatalf("not reset-failed and started again: %v", calls)
	}
	if r := record(t, m); !strings.Contains(r.Result, "cannot roll back across a format change") {
		t.Fatalf("result %q", r.Result)
	}
	lines := strings.Join(install.Report(m.L, m.Host, 0), "\n")
	if !strings.Contains(lines, "cannot roll back across a format change") {
		t.Fatalf("lem status does not say it:\n%s", lines)
	}
}

// sharing is a release that shares (ADR-0010 §16 item 10): its manifest
// keeps `format state 1`, what every engine writes and the consent
// compares, and declares `format statereads 2`, what the rollback floor
// reads; it writes state.json schema 2 once it holds a share. A release
// from before sharing (v0.1.6 and older) is spec's: `format state 1` alone.
func sharing(v string) releasetest.Spec {
	return releasetest.Spec{Version: v, Formats: []release.Format{
		{Kind: "enrollment", Schema: 1}, {Kind: "install", Schema: 1}, {Kind: "state", Schema: 1}, {Kind: "statereads", Schema: 2},
	}}
}

// ADR-0010 §16 item 10: the update to a sharing release asks no consent;
// once a share is written (state.json schema 2), a rollback to a release
// from before sharing is refused by the floor, which reads the schema on
// disk, and one to another sharing release goes through.
func TestRollbackFloorReadsASharedState(t *testing.T) {
	m := installed(t, "0.1.0") // from before sharing
	m.StateSchema(1)
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(sharing("0.2.0"))}); err != nil {
		t.Fatalf("the update to a sharing release asked for consent or failed: %v", err)
	}
	m.StateSchema(2) // 0.2.0 now holds a share
	err := m.Installer().Update(ctx, install.UpdateOptions{Rollback: true})
	if !errors.Is(err, install.ErrRollbackFloor) || !strings.Contains(err.Error(), "schema 2, which version 0.1.0 does not read") {
		t.Fatalf("SECURE: a rollback across a written share to a release that cannot read it was not refused by the floor: %v", err)
	}
	if link(t, lib(m, "current")) != "0.2.0" {
		t.Fatal("SECURE: rolled back across a written share")
	}
	// One sharing release to another: no consent, and the rollback reads
	// the shared state.
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(sharing("0.3.0"))}); err != nil {
		t.Fatalf("the update between sharing releases: %v", err)
	}
	if err := m.Installer().Update(ctx, install.UpdateOptions{Rollback: true}); err != nil {
		t.Fatalf("a rollback to a sharing release with a share written was refused: %v", err)
	}
	if link(t, lib(m, "current")) != "0.2.0" || m.Sys.Running() != "0.2.0" {
		t.Fatal("not rolled back to the sharing release 0.2.0")
	}
	// With schema 1 on disk (no share), a rollback to a release from
	// before sharing goes through, as before.
	m2 := installed(t, "0.1.0")
	m2.StateSchema(1)
	if err := m2.Installer().Update(ctx, install.UpdateOptions{From: m2.Release(sharing("0.2.0"))}); err != nil {
		t.Fatal(err)
	}
	if err := m2.Installer().Update(ctx, install.UpdateOptions{Rollback: true}); err != nil || link(t, lib(m2, "current")) != "0.1.0" {
		t.Fatalf("a rollback with no share written: %v", err)
	}
}

// ADR-0010 §16 item 10, I-11: the automatic rollback of an update that
// never stays up follows the same floor. From one sharing release to
// another that crash-loops, with a share written, it rolls back (the
// machine is not left on a crash-looping engine); onto a release from
// before sharing, with a share written by the failed one, it is refused,
// as that engine cannot read it.
func TestCrashRollbackReadsASharedState(t *testing.T) {
	crash := func(bad string) func(string) installtest.Engine {
		return func(v string) installtest.Engine { return installtest.Engine{Connects: true, CrashLoop: v == bad} }
	}
	m := installed(t, "0.1.0")
	m.StateSchema(1)
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(sharing("0.2.0"))}); err != nil {
		t.Fatal(err)
	}
	m.StateSchema(2) // 0.2.0 holds a share
	m.Sys.Behave = crash("0.3.0")
	err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(sharing("0.3.0"))})
	if !errors.Is(err, install.ErrUnhealthy) || !strings.Contains(err.Error(), "rolled back to 0.2.0") {
		t.Fatalf("the crash rollback between sharing releases with a share written: %v\n%s", err, m.Lines())
	}
	if link(t, lib(m, "current")) != "0.2.0" || m.Sys.Running() != "0.2.0" {
		t.Fatal("not rolled back to the sharing release 0.2.0")
	}
	// Onto a release from before sharing: refused once a share is on disk.
	m2 := installed(t, "0.1.0")
	m2.StateSchema(1)
	m2.Sys.Behave = behave(func(v string) installtest.Engine {
		return installtest.Engine{Connects: v != "0.2.0", CrashLoop: v == "0.2.0"}
	})
	m2.Sys.OnStop = func(version string) {
		if version == "0.2.0" {
			m2.StateSchema(2) // the failed release wrote a share before it failed
		}
	}
	err = m2.Installer().Update(ctx, install.UpdateOptions{From: m2.Release(sharing("0.2.0"))})
	if !errors.Is(err, install.ErrRollbackFloor) {
		t.Fatalf("SECURE: a crash rollback onto a release that cannot read the shared state: %v", err)
	}
	if link(t, lib(m2, "current")) != "0.2.0" {
		t.Fatal("SECURE: rolled back onto a release that cannot read the shared state")
	}
	// With no share written, the same crash rolls back as before.
	m3 := installed(t, "0.1.0")
	m3.StateSchema(1)
	m3.Sys.Behave = crash("0.2.0")
	err = m3.Installer().Update(ctx, install.UpdateOptions{From: m3.Release(sharing("0.2.0"))})
	if !errors.Is(err, install.ErrUnhealthy) || link(t, lib(m3, "current")) != "0.1.0" {
		t.Fatalf("a crash rollback with no share written: %v", err)
	}
}

// ADR-0010 §16 item 10: an explicit downgrade to a release that cannot
// read the state on disk (a share written, a release from before sharing)
// is refused before anything changes; to one that can, it goes through.
func TestDowngradeReadsTheDisk(t *testing.T) {
	m := installed(t, "0.1.0")
	m.StateSchema(1)
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(sharing("0.3.0"))}); err != nil {
		t.Fatal(err)
	}
	m.StateSchema(2)
	before := m.Snapshot()
	m.Prompt.Tty, m.Prompt.Answers = true, []bool{true}
	err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0")), AllowDowngrade: true})
	if !errors.Is(err, install.ErrDowngrade) || !strings.Contains(err.Error(), "does not read") {
		t.Fatalf("a downgrade onto a release that cannot read the shared state: %v", err)
	}
	if !maps.Equal(before, m.Snapshot()) {
		t.Fatal("a refused downgrade changed the installation")
	}
	m.Prompt.Tty, m.Prompt.Answers = true, []bool{true}
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(sharing("0.2.0")), AllowDowngrade: true}); err != nil || link(t, lib(m, "current")) != "0.2.0" {
		t.Fatalf("a downgrade to a sharing release: %v", err)
	}

	// R1 (second review of #190): a share confirmed between the prompt and
	// the switch, written by the engine as it stops, is read too.
	m2 := installed(t, "0.1.0")
	m2.StateSchema(1)
	if err := m2.Installer().Update(ctx, install.UpdateOptions{From: m2.Release(sharing("0.3.0"))}); err != nil {
		t.Fatal(err)
	}
	m2.Sys.OnStop = func(string) { m2.StateSchema(2) }
	m2.Prompt.Tty, m2.Prompt.Answers = true, []bool{true}
	err = m2.Installer().Update(ctx, install.UpdateOptions{From: m2.Release(spec("0.2.0")), AllowDowngrade: true})
	if !errors.Is(err, install.ErrDowngrade) || !strings.Contains(err.Error(), "does not read") {
		t.Fatalf("a downgrade with a share written as the engine stopped: %v", err)
	}
	if link(t, lib(m2, "current")) != "0.3.0" || m2.Sys.Running() != "0.3.0" {
		t.Fatalf("a refused downgrade: current %s, running %q", link(t, lib(m2, "current")), m2.Sys.Running())
	}
}

// --rollback re-checks previous against its recorded hashes, re-renders
// its own units, and leaves no further target.
func TestManualRollback(t *testing.T) {
	m := installed(t, "0.1.0")
	oldEngine := m.Read(".config/systemd/user/lem-engine.service")
	next := releasetest.DefaultTemplates()
	next.Engine += "# 0.2.0\n"
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(releasetest.Spec{Version: "0.2.0", Templates: next})}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(lib(m, "0.1.0/lem"), releasetest.ELF("amd64", "tampered"), 0o755); err != nil {
		t.Fatal(err)
	}
	before := m.Snapshot()
	if err := m.Installer().Update(ctx, install.UpdateOptions{Rollback: true}); !errors.Is(err, install.ErrNotOurs) {
		t.Fatalf("a changed previous: %v", err)
	}
	if !maps.Equal(before, m.Snapshot()) {
		t.Fatal("a refused rollback changed the installation")
	}
	m2 := installed(t, "0.1.0")
	oldEngine = m2.Read(".config/systemd/user/lem-engine.service")
	if err := m2.Installer().Update(ctx, install.UpdateOptions{From: m2.Release(releasetest.Spec{Version: "0.2.0", Templates: next})}); err != nil {
		t.Fatal(err)
	}
	if err := m2.Installer().Update(ctx, install.UpdateOptions{Rollback: true}); err != nil {
		t.Fatalf("--rollback: %v", err)
	}
	if link(t, lib(m2, "current")) != "0.1.0" || m2.Sys.Running() != "0.1.0" || m2.Read(".config/systemd/user/lem-engine.service") != oldEngine {
		t.Fatal("not rolled back to 0.1.0 with its own units")
	}
	if err := m2.Installer().Update(ctx, install.UpdateOptions{Rollback: true}); !errors.Is(err, install.ErrNoRollbackTarget) {
		t.Fatalf("a second --rollback: %v", err)
	}
}

// F6 (owner's checks 2026-12-01): a rollback interrupted and finished by
// the next run is named in the direction it was going. A failed update's
// rollback once read "an earlier rollback from 0.1.0 to 0.2.0".
func TestResumedRollbackNamesItsDirection(t *testing.T) {
	killAt := func(in *install.Installer, at string) {
		install.SetHook(in, func(step string) error {
			if step == at {
				return fmt.Errorf("killed after %q", step)
			}
			return nil
		})
	}
	// A failed update 0.1.0 -> 0.2.0, killed during its rollback.
	m := installed(t, "0.1.0")
	m.Sys.Behave = behave(func(v string) installtest.Engine { return installtest.Engine{Connects: true, CrashLoop: v == "0.2.0"} })
	from := m.Release(spec("0.2.0"))
	in := m.Installer()
	killAt(in, "stopped")
	if err := in.Update(ctx, install.UpdateOptions{From: from}); err == nil || !strings.Contains(err.Error(), "killed after") {
		t.Fatalf("got %v\n%s", err, m.Lines())
	}
	status := strings.Join(install.Report(m.L, m.Host, 0), "\n")
	if want := "interrupted: the rollback to 0.1.0 after the update from 0.1.0 to 0.2.0"; !strings.Contains(status, want) {
		t.Errorf("lem status does not say %q:\n%s", want, status)
	}
	_ = m.Installer().Update(ctx, install.UpdateOptions{From: from})
	if want := "an earlier rollback to 0.1.0 after the update from 0.1.0 to 0.2.0 was interrupted"; !strings.Contains(m.Lines(), want) {
		t.Errorf("the resume does not say %q:\n%s", want, m.Lines())
	}
	if strings.Contains(m.Lines(), "rollback from 0.1.0 to 0.2.0") {
		t.Errorf("the resume names the wrong direction:\n%s", m.Lines())
	}
	if link(t, lib(m, "current")) != "0.1.0" || m.Sys.Running() != "0.1.0" {
		t.Fatal("not rolled back")
	}

	// A --rollback from 0.2.0 to 0.1.0, killed: the same direction.
	m2 := installed(t, "0.1.0")
	if err := m2.Installer().Update(ctx, install.UpdateOptions{From: m2.Release(spec("0.2.0"))}); err != nil {
		t.Fatal(err)
	}
	in = m2.Installer()
	killAt(in, "stopped")
	if err := in.Update(ctx, install.UpdateOptions{Rollback: true}); err == nil || !strings.Contains(err.Error(), "killed after") {
		t.Fatalf("got %v\n%s", err, m2.Lines())
	}
	if err := m2.Installer().Update(ctx, install.UpdateOptions{Rollback: true}); err != nil && !errors.Is(err, install.ErrNoRollbackTarget) {
		t.Fatalf("the next run: %v\n%s", err, m2.Lines())
	}
	if want := "an earlier rollback from 0.2.0 to 0.1.0 was interrupted"; !strings.Contains(m2.Lines(), want) {
		t.Errorf("the resume does not say %q:\n%s", want, m2.Lines())
	}
	if link(t, lib(m2, "current")) != "0.1.0" {
		t.Fatal("the --rollback was not finished")
	}
}

// F5 (owner's checks 2026-12-01): the health check says it has started,
// how long it may take and not to interrupt it, before it waits.
func TestUpdateSaysTheHealthCheckStarted(t *testing.T) {
	m := installed(t, "0.1.0")
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))}); err != nil {
		t.Fatal(err)
	}
	out := m.Lines()
	i := strings.Index(out, "checking that version 0.2.0 is healthy (up to 60 s); do not interrupt")
	if i < 0 {
		t.Fatalf("no health-check line:\n%s", out)
	}
	if j := strings.Index(out, "updated from 0.1.0 to 0.2.0"); j < i {
		t.Fatalf("the health-check line is not before the result:\n%s", out)
	}
}

// I-02: the installer killed after any step converges on the next run,
// current always names a complete version, and no unrecorded file is left.
func TestInterruptedRunsConverge(t *testing.T) {
	type scenario struct {
		name  string
		setup func(t *testing.T) (*installtest.Machine, func(*install.Installer) error, string)
	}
	for _, sc := range []scenario{
		{"install", func(t *testing.T) (*installtest.Machine, func(*install.Installer) error, string) {
			m := installtest.NewMachine(t)
			from := m.Release(spec("0.1.0"))
			return m, func(in *install.Installer) error { return in.Install(ctx, install.InstallOptions{From: from, CP: cp}) }, "0.1.0"
		}},
		{"update", func(t *testing.T) (*installtest.Machine, func(*install.Installer) error, string) {
			m := installed(t, "0.1.0")
			from := m.Release(releasetest.Spec{Version: "0.2.0", Templates: releasetest.Templates{Conf: "set -g history-limit 1\n"}})
			return m, func(in *install.Installer) error { return in.Update(ctx, install.UpdateOptions{From: from}) }, "0.2.0"
		}},
		{"failed update", func(t *testing.T) (*installtest.Machine, func(*install.Installer) error, string) {
			m := installed(t, "0.1.0")
			m.Sys.Behave = behave(func(v string) installtest.Engine { return installtest.Engine{Connects: true, CrashLoop: v == "0.2.0"} })
			from := m.Release(spec("0.2.0"))
			return m, func(in *install.Installer) error { return in.Update(ctx, install.UpdateOptions{From: from}) }, "0.1.0"
		}},
	} {
		t.Run(sc.name, func(t *testing.T) {
			for k := 1; ; k++ {
				m, run, want := sc.setup(t)
				in := m.Installer()
				n := 0
				install.SetHook(in, func(step string) error {
					n++
					if n == k {
						return fmt.Errorf("killed after %q", step)
					}
					return nil
				})
				err := run(in)
				if n < k {
					if k == 1 {
						t.Fatal("no steps")
					}
					return // every step boundary was tried
				}
				if err == nil || !strings.Contains(err.Error(), "killed after") {
					t.Fatalf("k=%d: %v", k, err)
				}
				checkComplete(t, m, k)
				checkRecordedAfterKill(t, m, k)
				err = run(m.Installer())
				if err != nil && !errors.Is(err, install.ErrUnhealthy) {
					t.Fatalf("k=%d: the next run: %v\n%s", k, err, m.Lines())
				}
				if got := link(t, lib(m, "current")); got != want || m.Sys.Running() != want {
					t.Fatalf("k=%d: current %q running %q, want %s", k, got, m.Sys.Running(), want)
				}
				checkComplete(t, m, k)
				checkAllRecorded(t, m, k)
			}
		})
	}
}

// checkComplete: current, if set, names a version with its manifest.
func checkComplete(t *testing.T, m *installtest.Machine, k int) {
	t.Helper()
	if cur := link(t, lib(m, "current")); cur != "" {
		for _, n := range []string{"lem", "units/lem-engine.service", "units/lem-tmux.service", "units/tmux.conf", release.ManifestName} {
			if _, err := os.Stat(lib(m, cur+"/"+n)); err != nil {
				t.Fatalf("k=%d: current names an incomplete version: %v", k, err)
			}
		}
	}
}

// checkAllRecorded: every file and link under the installer's directories
// is in install.json, and no staging or temporary file is left.
func checkAllRecorded(t *testing.T, m *installtest.Machine, k int) {
	t.Helper()
	r := record(t, m)
	for _, root := range []string{m.L.Lib(), m.L.UnitDir(), m.L.ConfDir(), m.L.BinDir()} {
		_ = filepath.Walk(root, func(p string, fi os.FileInfo, err error) error {
			if err != nil || fi.IsDir() || p == lib(m, "install.json") {
				return nil
			}
			if strings.Contains(p, ".staging-") || strings.HasSuffix(p, ".lem-tmp") {
				t.Errorf("k=%d: left behind: %s", k, p)
			}
			if !r.has(p) {
				t.Errorf("k=%d: unrecorded: %s", k, p)
			}
			return nil
		})
	}
}

// checkRecordedAfterKill is the write-ahead rule itself: right after a
// kill, every file or link the installer wrote is already in install.json
// (staging directories go by their marker instead).
func checkRecordedAfterKill(t *testing.T, m *installtest.Machine, k int) {
	t.Helper()
	b, err := os.ReadFile(lib(m, "install.json"))
	if err != nil {
		return // killed before the first record: nothing written but the directories
	}
	var r rec
	if err := json.Unmarshal(b, &r); err != nil {
		t.Fatalf("k=%d: %v", k, err)
	}
	for _, root := range []string{m.L.Lib(), m.L.UnitDir(), m.L.ConfDir(), m.L.BinDir()} {
		_ = filepath.Walk(root, func(p string, fi os.FileInfo, err error) error {
			if err != nil || fi.IsDir() || p == lib(m, "install.json") || strings.Contains(p, ".staging-") {
				return nil
			}
			if !r.has(p) {
				t.Errorf("k=%d: written before it was recorded: %s", k, p)
			}
			return nil
		})
	}
}

// Two runs at once: the second refuses on the lock.
func TestConcurrentRunsRefused(t *testing.T) {
	m := installtest.NewMachine(t)
	from := m.Release(spec("0.1.0"))
	first := m.Installer()
	paused, resume := make(chan struct{}), make(chan struct{})
	install.SetHook(first, func(step string) error {
		if step == "staged" {
			close(paused)
			<-resume
		}
		return nil
	})
	done := make(chan error, 1)
	go func() { done <- first.Install(ctx, install.InstallOptions{From: from, CP: cp}) }()
	<-paused
	second := m.Installer()
	second.Runner = &installtest.Runner{TmuxVersion: "tmux 3.3a"}
	second.Prompt = &installtest.Prompter{}
	second.Out = &strings.Builder{}
	for _, run := range []func() error{
		func() error { return second.Install(ctx, install.InstallOptions{From: from, CP: cp}) },
		func() error { return second.Update(ctx, install.UpdateOptions{From: from}) },
		func() error { return second.Uninstall(ctx, install.UninstallOptions{Yes: true}) },
	} {
		if err := run(); !errors.Is(err, install.ErrLocked) {
			t.Errorf("a concurrent run: %v", err)
		}
	}
	close(resume)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

// A newer install.json is not this binary's: install, update and
// uninstall change nothing (§6.5, §8.6).
func TestNewerRecordChangesNothing(t *testing.T) {
	m := installed(t, "0.1.0")
	if err := os.WriteFile(lib(m, "install.json"), []byte(`{"schema":2,"from_the_future":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	before := m.Snapshot()
	for name, run := range map[string]func() error{
		"install": func() error {
			return m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0")), CP: cp})
		},
		"update":    func() error { return m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))}) },
		"rollback":  func() error { return m.Installer().Update(ctx, install.UpdateOptions{Rollback: true}) },
		"uninstall": func() error { return m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}) },
	} {
		if err := run(); !errors.Is(err, install.ErrNewerRecord) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if !maps.Equal(before, m.Snapshot()) {
		t.Fatal("a newer install.json was overridden")
	}
}

// systemd 249's systemd-analyze --user verify rebinds
// $XDG_RUNTIME_DIR/systemd/private (the fake does the same): the installer
// gives it a private runtime directory inside its staging directory, so
// the running user manager's socket is never touched, and removes what the
// verifier left, by name (the first installer run on GitHub: Ubuntu 22.04's
// user manager became unreachable after the first verify).
func TestVerifyNeverTouchesTheUserManagersSocket(t *testing.T) {
	m := installtest.NewMachine(t)
	private := filepath.Join(m.L.RuntimeDir, "systemd", "private")
	inode := func() uint64 {
		var st syscall.Stat_t
		if err := syscall.Lstat(private, &st); err != nil {
			t.Fatal(err)
		}
		return st.Ino
	}
	before := inode()
	if err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0")), CP: cp}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if got := inode(); got != before {
		t.Fatal("the user manager's private socket was replaced by systemd-analyze verify")
	}
	if len(m.Sys.VerifyRuntimeDirs) != 2 {
		t.Fatalf("verify runs: %v", m.Sys.VerifyRuntimeDirs)
	}
	for _, d := range m.Sys.VerifyRuntimeDirs {
		if !strings.HasPrefix(d, m.L.Lib()+"/.staging-") || strings.HasPrefix(d, m.L.RuntimeDir) {
			t.Fatalf("verify's runtime directory %s is not the installer's own", d)
		}
	}
	if names, _ := filepath.Glob(lib(m, ".staging-*")); len(names) != 0 {
		t.Fatalf("staging left: %v", names)
	}
}

// A run killed during verify leaves render/runtime/systemd/private; the
// next run removes it with the rest of the marked staging directory.
func TestVerifyRuntimeLeftoverIsRemoved(t *testing.T) {
	m := installed(t, "0.1.0")
	sd := lib(m, ".staging-abc/render/runtime/systemd")
	if err := os.MkdirAll(sd, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mknod(filepath.Join(sd, "private"), syscall.S_IFSOCK|0o755, 0); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(lib(m, ".staging-abc/.lem-staging"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0")), CP: cp}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(lib(m, ".staging-abc")); !os.IsNotExist(err) {
		t.Fatalf("the leftover is still there: %v", err)
	}
}

// §6.7: leftover staging directories are removed file by file only if
// marked or recorded; anything else named like one is left alone.
func TestStagingLeftovers(t *testing.T) {
	m := installed(t, "0.1.0")
	marked := lib(m, ".staging-abc")
	foreign := lib(m, ".staging-def")
	for _, d := range []string{marked, foreign} {
		if err := os.Mkdir(d, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(d, "lem"), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(marked, ".lem-staging"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(marked, "notes.txt"), []byte("mine"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(m.Home, lib(m, ".staging-sym")); err != nil {
		t.Fatal(err)
	}
	if err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0")), CP: cp}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(marked, "lem")); !os.IsNotExist(err) {
		t.Fatal("a marked staging leftover was not cleaned")
	}
	if m.Read(".local/lib/lem/.staging-abc/notes.txt") != "mine" || m.Read(".local/lib/lem/.staging-def/lem") != "x" {
		t.Fatal("a file the installer did not put there was removed")
	}
	if _, err := os.Stat(m.Home); err != nil {
		t.Fatal("a symlinked staging name was followed")
	}
}

// I-10 and the coordinator's rule: a machine with no persisted engine state
// (installed, never enrolled or started) needs no format-change consent:
// nothing on disk can make the update impossible to roll back.
func TestNoConsentWithoutPersistedState(t *testing.T) {
	m := installtest.NewMachine(t)
	if err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0"))}); !errors.Is(err, install.ErrEnrollPending) {
		t.Fatalf("first install: %v", err)
	}
	migrating := releasetest.Spec{Version: "0.2.0", Formats: []release.Format{{Kind: "enrollment", Schema: 2}, {Kind: "install", Schema: 2}, {Kind: "state", Schema: 2}}}
	if err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(migrating), CP: cp}); err != nil {
		t.Fatalf("consent asked with no persisted state: %v", err)
	}
	if strings.Contains(m.Lines(), "cannot be rolled back automatically") {
		t.Fatal("the format-change warning was shown")
	}
}

// M-1: lem install over an older installed version is an update and then
// the rest of the install: a non-interactive first install stopped at
// enrollment, resumed with a newer release, ends enrolled and running,
// with the link and linger the flags ask for.
func TestInstallOverAnOlderVersionContinues(t *testing.T) {
	m := installtest.NewMachine(t)
	if err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0"))}); !errors.Is(err, install.ErrEnrollPending) {
		t.Fatalf("first install: %v", err)
	}
	if err := os.Remove(filepath.Join(m.Home, ".local/bin/lem")); err != nil {
		t.Fatal(err)
	}
	err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.2.0")), CP: cp, EnableLinger: true})
	if err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if len(m.Enroll.Origins) != 1 || m.Enroll.Origins[0] != cp {
		t.Fatalf("not enrolled: %v", m.Enroll.Origins)
	}
	if m.Sys.Running() != "0.2.0" || link(t, lib(m, "current")) != "0.2.0" {
		t.Fatalf("running %q, current %q", m.Sys.Running(), link(t, lib(m, "current")))
	}
	if link(t, filepath.Join(m.Home, ".local/bin/lem")) != m.L.CurrentBin() || !m.Sys.LingerOn {
		t.Fatal("the link or linger were skipped")
	}
}

// S-1: the installer takes absolute release directories only (cmd/lem
// makes them absolute); a relative one is refused before anything changes.
func TestRelativeReleaseDirRefused(t *testing.T) {
	m := installtest.NewMachine(t)
	before := m.Snapshot()
	if err := m.Installer().Install(ctx, install.InstallOptions{From: "release", CP: cp}); !errors.Is(err, install.ErrLayout) {
		t.Fatalf("install: %v", err)
	}
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: "release"}); !errors.Is(err, install.ErrLayout) {
		t.Fatalf("update: %v", err)
	}
	if !maps.Equal(before, m.Snapshot()) {
		t.Fatal("a refused relative path changed HOME")
	}
}

// S-2: the old engine crash-looped into its start limit; the update to the
// fix runs reset-failed before it restarts the engine, so the fix is not
// refused by systemd and rolled back to the broken version.
func TestUpdateResetsAFailedEngine(t *testing.T) {
	m := installed(t, "0.1.0")
	m.Sys.Behave = behave(func(v string) installtest.Engine { return installtest.Engine{Connects: true, CrashLoop: v == "0.1.0"} })
	if err := m.Sys.Restart(ctx, "lem-engine.service"); err != nil {
		t.Fatal(err)
	}
	for range installtest.StartLimitBurst {
		_, _ = m.Sys.Show(ctx, "lem-engine.service")
	}
	if err := m.Sys.Start(ctx, "lem-engine.service"); err == nil {
		t.Fatal("the fake did not reach its start limit")
	}
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.1.1"))}); err != nil {
		t.Fatalf("the fix release: %v\n%s", err, m.Lines())
	}
	if link(t, lib(m, "current")) != "0.1.1" || m.Sys.Running() != "0.1.1" {
		t.Fatal("rolled back to the crash-looping version")
	}
}

// S-5: the rollback floor fails closed: a persisted file that exists but
// cannot be read for its schema refuses the rollback.
func TestRollbackFloorRefusesAnUnreadableFile(t *testing.T) {
	for name, content := range map[string]string{"not JSON": "{\"schema\":", "no schema": "{\"state_id\":\"s\"}"} {
		t.Run(name, func(t *testing.T) {
			m := installed(t, "0.1.0")
			m.Sys.Behave = behave(func(v string) installtest.Engine { return installtest.Engine{Connects: true, CrashLoop: v == "0.2.0"} })
			if err := os.WriteFile(filepath.Join(m.L.StateDir(), "state.json"), []byte(content), 0o600); err != nil {
				t.Fatal(err)
			}
			err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))})
			if !errors.Is(err, install.ErrRollbackFloor) || !strings.Contains(err.Error(), "cannot be read") {
				t.Fatalf("got %v", err)
			}
			if link(t, lib(m, "current")) != "0.2.0" {
				t.Fatal("rolled back over an unreadable state.json")
			}
		})
	}
}

// S-8: a planted hard link under a temporary name (install.json.lem-tmp)
// is unlinked, never opened: its other name's content is untouched.
func TestTemporaryNameIsNeverOpened(t *testing.T) {
	m := installtest.NewMachine(t)
	if err := os.MkdirAll(m.L.Lib(), 0o700); err != nil {
		t.Fatal(err)
	}
	canary := filepath.Join(m.Home, "precious.txt")
	if err := os.WriteFile(canary, []byte("precious\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, tmp := range []string{lib(m, "install.json.lem-tmp")} {
		if err := os.Link(canary, tmp); err != nil {
			t.Fatal(err)
		}
	}
	if err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0")), CP: cp}); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(canary); string(b) != "precious\n" {
		t.Fatalf("the hard link's target was overwritten: %q", b)
	}
}

// F-1 (review installer-core-2): an enrolled machine with no state.json
// yet still needs consent for a state schema change, because the new
// engine writes state.json in the new schema on its first start; without
// the consent a crash-looping new engine would end in "cannot roll back
// across a format change". Non-interactive and unflagged: refused, nothing
// changed.
func TestConsentWhenEnrolledWithoutStateFile(t *testing.T) {
	m := installed(t, "0.1.0")
	if err := os.Remove(filepath.Join(m.L.StateDir(), "state.json")); err != nil {
		t.Fatal(err)
	}
	m.Sys.Behave = behave(func(v string) installtest.Engine { return installtest.Engine{Connects: true, CrashLoop: v == "0.2.0"} })
	before := m.Snapshot()
	migrating := releasetest.Spec{Version: "0.2.0", Formats: []release.Format{{Kind: "enrollment", Schema: 1}, {Kind: "install", Schema: 1}, {Kind: "state", Schema: 2}}}
	err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(migrating)})
	if !errors.Is(err, install.ErrFormatChange) {
		t.Fatalf("no consent asked: %v", err)
	}
	if !maps.Equal(before, m.Snapshot()) || link(t, lib(m, "current")) != "0.1.0" {
		t.Fatal("a refused update changed the installation")
	}
}
