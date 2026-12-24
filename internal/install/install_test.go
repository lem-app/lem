// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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

	"github.com/lem-app/lem/internal/install"
	"github.com/lem-app/lem/internal/install/installtest"
	"github.com/lem-app/lem/internal/release"
	"github.com/lem-app/lem/internal/release/releasetest"
	"github.com/lem-app/lem/internal/units"
)

var ctx = context.Background()

const cp = "https://cp.example"

func spec(v string) releasetest.Spec { return releasetest.Spec{Version: v} }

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

func TestFreshInstall(t *testing.T) {
	m := installed(t, "0.1.0")
	if got := link(t, lib(m, "current")); got != "0.1.0" {
		t.Fatalf("current -> %q", got)
	}
	if got := link(t, filepath.Join(m.Home, ".local/bin/lem")); got != m.L.CurrentBin() {
		t.Fatalf("~/.local/bin/lem -> %q", got)
	}
	engine := m.Read(".config/systemd/user/lem-engine.service")
	if !strings.Contains(engine, `ExecStart="`+m.L.CurrentBin()+`" engine run`) || strings.Contains(engine, "TMUX") {
		t.Fatalf("rendered unit:\n%s", engine)
	}
	if _, err := os.Lstat(filepath.Join(m.L.UnitDir(), "lem-tmux.service")); err == nil || m.Read(".config/lem/tmux.conf") != "" {
		t.Fatal("lem-tmux.service or tmux.conf was placed")
	}
	for _, n := range []string{"lem", "units/lem-engine.service", "LICENSE", "SOURCE", release.ManifestName, release.SignatureName} {
		if _, err := os.Stat(lib(m, "0.1.0/"+n)); err != nil {
			t.Errorf("0.1.0/%s: %v", n, err)
		}
	}
	if fi, _ := os.Stat(m.L.Lib()); fi.Mode().Perm() != 0o700 {
		t.Fatalf("library mode %v", fi.Mode())
	}
	if m.Sys.Running() != "0.1.0" || m.Sys.Contains("lem-tmux.service") {
		t.Fatalf("running %q, calls %v", m.Sys.Running(), m.Sys.Calls)
	}
	if len(m.Runner.Calls) != 0 {
		t.Fatalf("tmux was looked at: %v", m.Runner.Calls)
	}
	if len(m.Sys.Verified) != 1 || !strings.Contains(string(m.Sys.Verified[0]), lib(m, "0.1.0/lem")) {
		t.Fatalf("verified %q", m.Sys.Verified)
	}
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

func TestReinstallIsIdempotent(t *testing.T) {
	m := installed(t, "0.1.0")
	from := m.Release(spec("0.1.0"))
	enginePID := m.Sys.PID("lem-engine.service")
	unit := filepath.Join(m.L.UnitDir(), "lem-engine.service")
	edited := m.Read(".config/systemd/user/lem-engine.service") + "Nice=5\n"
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
	if m.Sys.PID("lem-engine.service") != enginePID {
		t.Fatal("a unit was restarted")
	}
	if m.Read(".config/systemd/user/lem-engine.service") != edited || !strings.Contains(m.Lines(), "+ Nice=5") && !strings.Contains(m.Lines(), "- Nice=5") {
		t.Fatalf("the edited unit was not kept and reported:\n%s", m.Lines())
	}
}

// A rewrite by rename changes the inode, which a content compare would miss.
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

func TestEnrollmentHandOff(t *testing.T) {
	m := installtest.NewMachine(t)
	from := m.Release(spec("0.1.0"))
	err := m.Installer().Install(ctx, install.InstallOptions{From: from})
	if !errors.Is(err, install.ErrEnrollPending) || !strings.Contains(err.Error(), "lem install") {
		t.Fatalf("no --cp: %v", err)
	}
	m.Enroll.NeedsTerm = true
	err = m.Installer().Install(ctx, install.InstallOptions{From: from, CP: cp})
	if !errors.Is(err, install.ErrEnrollPending) || !strings.Contains(err.Error(), "shows a link to open in your browser") ||
		!strings.Contains(err.Error(), "run the line Lem's Add machine shows") {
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

func TestDefaultControlPlane(t *testing.T) {
	const hosted = "https://app.lem.gg"
	withDefault := func(m *installtest.Machine) *install.Installer {
		in := m.Installer()
		in.DefaultCP = hosted
		return in
	}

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

	m = installtest.NewMachine(t)
	if err := withDefault(m).Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0")), CP: cp}); err != nil {
		t.Fatal(err)
	}
	if len(m.Enroll.Origins) != 1 || m.Enroll.Origins[0] != cp || !strings.Contains(m.Lines(), "enrolling this machine to "+cp) {
		t.Fatalf("--cp: enrolled to %v", m.Enroll.Origins)
	}

	m = installtest.NewMachine(t)
	m.Enrolled("https://self.example", 1)
	if err := withDefault(m).Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0"))}); err != nil {
		t.Fatal(err)
	}
	if len(m.Enroll.Origins) != 0 || !strings.Contains(m.Lines(), "enrolled to https://self.example") || strings.Contains(m.Lines(), hosted) {
		t.Fatalf("an existing enrollment was re-pointed: %v\n%s", m.Enroll.Origins, m.Lines())
	}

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

	m = installtest.NewMachine(t)
	err = withDefault(m).Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0")), NoEnroll: true})
	if !errors.Is(err, install.ErrEnrollPending) || !strings.Contains(err.Error(), "--no-enroll") {
		t.Fatalf("--no-enroll: %v", err)
	}
	if len(m.Enroll.Origins) != 0 || m.Sys.Contains("enable --now lem-engine.service") || m.Sys.Running() != "" {
		t.Fatalf("--no-enroll enrolled %v or started the engine", m.Enroll.Origins)
	}
}

type failingEnroller struct{ err error }

func (f failingEnroller) Enroll(context.Context, string, string) error { return f.err }

// Only states one step from done are ErrEnrollPending (lem install exits 3);
// every other enrollment error, a used or expired line included, is ErrEnrollFailed (exit 1).
func TestEnrollmentOutcomes(t *testing.T) {
	for _, c := range []struct {
		name    string
		err     error
		pending bool
		want    string
	}{
		{"no terminal", install.ErrEnrollmentNeedsTerminal, true, "One step is left"},
		{"used", errors.New("enroll: this line was already used: make a new one in Lem and run that"), false, "this line was already used"},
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

func TestResumeWithTheStagingDirectoryGone(t *testing.T) {
	m := installtest.NewMachine(t)
	gone := filepath.Join(m.L.Lib(), ".staging-0123456789abcdef01234567")
	err := m.Installer().Install(ctx, install.InstallOptions{From: gone, CP: cp})
	if !errors.Is(err, install.ErrLayout) || !strings.Contains(err.Error(), "is gone") ||
		!strings.Contains(err.Error(), "curl -fsSL https://lem.gg/install.sh | sh -s -- --cp "+cp) {
		t.Fatalf("%v", err)
	}
}

func TestPreflightRefusals(t *testing.T) {
	for name, c := range map[string]struct {
		setup func(m *installtest.Machine, in *install.Installer)
		want  error
	}{
		"root":                {func(m *installtest.Machine, in *install.Installer) { in.EUID = 0 }, install.ErrRoot},
		"no user manager":     {func(m *installtest.Machine, in *install.Installer) { m.Sys.State = "offline" }, install.ErrNoUserManager},
		"no manager socket":   {func(m *installtest.Machine, in *install.Installer) { in.Layout.RuntimeDir = m.T.TempDir() }, install.ErrNoUserManager},
		"kernel 4.12":         {func(m *installtest.Machine, in *install.Installer) { m.Host.Kernel = "4.12.14-lp151\n" }, install.ErrKernel},
		"kernel 3.10":         {func(m *installtest.Machine, in *install.Installer) { m.Host.Kernel = "3.10.0-1160.el7.x86_64\n" }, install.ErrKernel},
		"kernel unknown":      {func(m *installtest.Machine, in *install.Installer) { m.Host.Kernel = "\n" }, install.ErrKernel},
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
		// The state directory is under neither, so only their own entries refuse.
		"only ~/.local/lib on NFS": {func(m *installtest.Machine, in *install.Installer) {
			m.Host.Mounts += "54 22 0:64 / " + filepath.Join(m.Home, ".local", "lib") + " rw - nfs4 srv:/lib rw\n"
		}, install.ErrNetworkHome},
		"only ~/.local/bin on NFS": {func(m *installtest.Machine, in *install.Installer) {
			m.Host.Mounts += "55 22 0:65 / " + filepath.Join(m.Home, ".local", "bin") + " rw - nfs4 srv:/bin rw\n"
		}, install.ErrNetworkHome},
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
}

// The oldest kernel Lem's terminals run on installs, and is told by number, not by text. An
// older one is refused a new version and may still go back to the version before.
func TestKernelMinimum(t *testing.T) {
	for _, k := range []string{"4.13.0-16-generic\n", "4.13\n", "4.100.1\n", "5.4.0\n", "10.0.0-rc1\n"} {
		m := installtest.NewMachine(t)
		m.Host.Kernel = k
		if err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0")), CP: cp}); err != nil {
			t.Errorf("%q: %v", k, err)
		}
	}
	m := installtest.NewMachine(t)
	if err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0")), CP: cp}); err != nil {
		t.Fatal(err)
	}
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))}); err != nil {
		t.Fatal(err)
	}
	m.Host.Kernel = "4.9.337-tegra\n"
	err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.3.0"))})
	if !errors.Is(err, install.ErrKernel) || !strings.Contains(err.Error(), "needs Linux 4.13 or later; this kernel is 4.9.337-tegra") {
		t.Errorf("an update: %v", err)
	}
	if err := m.Installer().Update(ctx, install.UpdateOptions{}); !errors.Is(err, install.ErrKernel) {
		t.Errorf("an update that fetches: %v", err)
	}
	if m.Sys.Running() != "0.2.0" {
		t.Errorf("running %q after the refusals", m.Sys.Running())
	}
	if err := m.Installer().Update(ctx, install.UpdateOptions{Rollback: true}); err != nil || m.Sys.Running() != "0.1.0" {
		t.Errorf("a rollback: %v, running %q", err, m.Sys.Running())
	}
}

// Nothing of this release needs tmux: a machine without one installs it, and tmux is not looked for.
func TestInstallNeedsNoTmux(t *testing.T) {
	m := installtest.NewMachine(t)
	in := m.Installer()
	in.Env = maps.Clone(in.Env)
	in.Env["PATH"] = "/nonexistent"
	m.Runner.TmuxVersion = "tmux 2.9"
	if err := in.Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0")), CP: cp}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if m.Sys.Running() != "0.1.0" || len(m.Runner.Calls) != 0 {
		t.Fatalf("running %q, tmux run %v", m.Sys.Running(), m.Runner.Calls)
	}
}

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
	evil := m.Release(releasetest.Spec{Version: "0.2.0", Extra: []releasetest.TarEntry{{Name: "SOURCE", Type: '2', Linkname: "/etc/passwd"}}})
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: evil}); !errors.Is(err, release.ErrArchive) {
		t.Fatalf("symlink entry: %v", err)
	}
	if !maps.Equal(before, m.Snapshot()) {
		t.Fatal("a refused archive changed the installation")
	}
}

func TestSwapAfterHashUsesTheStagedCopy(t *testing.T) {
	m := installtest.NewMachine(t)
	from := m.Release(spec("0.1.0"))
	tgz := filepath.Join(from, "lem_0.1.0_linux_amd64.tar.gz")
	in := m.Installer()
	install.SetHook(in, func(step string) error {
		if step == "staged" {
			evil := releasetest.Tarball([]releasetest.TarEntry{
				{Name: "lem", Body: releasetest.ELF("amd64", "EVIL")},
				{Name: "units/lem-engine.service", Body: []byte(releasetest.DefaultTemplates().Engine + "# evil\n")},
			})
			return os.WriteFile(tgz, evil, 0o600)
		}
		return nil
	})
	if err := in.Install(ctx, install.InstallOptions{From: from, CP: cp}); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(m.Read(".local/lib/lem/0.1.0/lem"), "EVIL") || strings.Contains(m.Read(".config/systemd/user/lem-engine.service"), "evil") {
		t.Fatal("the swapped tarball was used")
	}
}

func TestTemplateRefusalsChangeNothing(t *testing.T) {
	b, err := units.FS.ReadFile("lem-engine.service")
	if err != nil {
		t.Fatal(err)
	}
	out, err := install.Render("lem-engine.service", b, "/home/u/.local/lib/lem/current/lem", "")
	if err != nil {
		t.Fatalf("embedded lem-engine.service: %v", err)
	}
	if strings.Contains(string(out), "@") {
		t.Fatalf("lem-engine.service still holds a token:\n%s", out)
	}
	// A release from before v3 renders with a tmux, for a rollback to it, and not without one.
	old := releasetest.TmuxTemplates()
	if _, err := install.Render("lem-engine.service", []byte(old.Engine), "/home/u/.local/lib/lem/current/lem", "/usr/bin/tmux"); err != nil {
		t.Fatalf("the old engine unit with a tmux: %v", err)
	}
	if _, err := install.Render("lem-engine.service", []byte(old.Engine), "/home/u/.local/lib/lem/current/lem", ""); !errors.Is(err, install.ErrTemplate) {
		t.Fatalf("the old engine unit with no tmux: %v", err)
	}
	m := installed(t, "0.1.0")
	before := m.Snapshot()
	for name, tpl := range map[string]releasetest.Templates{
		"a tmux placeholder": {Engine: "[Service]\nExecStart=@LEM_BIN@ engine run\nEnvironment=LEM_TMUX_BIN=@TMUX_BIN@\n"},
		"WorkingDirectory":   {Engine: "[Service]\nWorkingDirectory=@LEM_BIN@\nExecStart=@LEM_BIN@ engine run\n"},
		"unknown token":      {Engine: "[Service]\nExecStart=@LEM_BIN@ engine run --home=@HOME@\n"},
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

func TestUpdateRestartsOnlyTheEngine(t *testing.T) {
	m := installed(t, "0.1.0")
	holderPID := m.Sys.StartHolder()
	next := releasetest.DefaultTemplates()
	next.Engine = strings.Replace(next.Engine, "RestartPreventExitStatus=3 4", "RestartPreventExitStatus=3 4\nTimeoutStopSec=30", 1)
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(releasetest.Spec{Version: "0.2.0", Templates: next})}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if link(t, lib(m, "current")) != "0.2.0" || link(t, lib(m, "previous")) != "0.1.0" || m.Sys.Running() != "0.2.0" {
		t.Fatalf("current %s previous %s running %s", link(t, lib(m, "current")), link(t, lib(m, "previous")), m.Sys.Running())
	}
	if !strings.Contains(m.Read(".config/systemd/user/lem-engine.service"), "TimeoutStopSec=30") {
		t.Fatal("the new template was not placed")
	}
	if m.Sys.PID("lem-pty-holder.service") != holderPID {
		t.Fatalf("the holder was restarted: %v", m.Sys.Calls)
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
	m.Out.Reset()
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.3.0"))}); err != nil || !strings.Contains(m.Lines(), "already installed") {
		t.Fatalf("%v %s", err, m.Lines())
	}
}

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

// A failed engine unit must fail the health check at once, not after the 60 s
// timeout, so the rollback starts inside the start-limit window and depends on
// its reset-failed.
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
	if err := m.Installer().Update(ctx, install.UpdateOptions{Rollback: true}); !errors.Is(err, install.ErrNoRollbackTarget) {
		t.Fatalf("--rollback after a failed update: %v", err)
	}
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

// A stale "connected" left by an engine killed with SIGKILL must not count:
// status.json's pid must be the new MainPID.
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

	// A wall clock step (no RTC, NTP syncing after boot) between the unit's start
	// and the engine's write must not make a genuine connected look stale.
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

// The state migrated while the last restart was in flight, so the floor must be
// read after the stop.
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

// A sharing release keeps `format state 1` (what the consent compares) and
// declares `format statereads 2` (what the rollback floor reads).
func sharing(v string) releasetest.Spec {
	return releasetest.Spec{Version: v, Formats: []release.Format{
		{Kind: "enrollment", Schema: 1}, {Kind: "install", Schema: 1}, {Kind: "state", Schema: 1}, {Kind: "statereads", Schema: 2},
	}}
}

func TestRollbackFloorReadsASharedState(t *testing.T) {
	m := installed(t, "0.1.0") // from before sharing
	m.StateSchema(1)
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(sharing("0.2.0"))}); err != nil {
		t.Fatalf("the update to a sharing release asked for consent or failed: %v", err)
	}
	m.StateSchema(2) // 0.2.0 now holds a share
	err := m.Installer().Update(ctx, install.UpdateOptions{Rollback: true})
	if !errors.Is(err, install.ErrRollbackFloor) || !strings.Contains(err.Error(), "schema 2, which version 0.1.0 does not read") {
		t.Fatalf("a rollback across a written share to a release that cannot read it was not refused by the floor: %v", err)
	}
	if link(t, lib(m, "current")) != "0.2.0" {
		t.Fatal("rolled back across a written share")
	}
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(sharing("0.3.0"))}); err != nil {
		t.Fatalf("the update between sharing releases: %v", err)
	}
	if err := m.Installer().Update(ctx, install.UpdateOptions{Rollback: true}); err != nil {
		t.Fatalf("a rollback to a sharing release with a share written was refused: %v", err)
	}
	if link(t, lib(m, "current")) != "0.2.0" || m.Sys.Running() != "0.2.0" {
		t.Fatal("not rolled back to the sharing release 0.2.0")
	}
	m2 := installed(t, "0.1.0")
	m2.StateSchema(1)
	if err := m2.Installer().Update(ctx, install.UpdateOptions{From: m2.Release(sharing("0.2.0"))}); err != nil {
		t.Fatal(err)
	}
	if err := m2.Installer().Update(ctx, install.UpdateOptions{Rollback: true}); err != nil || link(t, lib(m2, "current")) != "0.1.0" {
		t.Fatalf("a rollback with no share written: %v", err)
	}
}

// The first release with Lock asks nothing more of a machine that updates to it. Once a machine has
// a lock, no way goes back to an engine that would not know of it and would admit anybody.
func TestNoWayBackPastALock(t *testing.T) {
	locking := func(v string) releasetest.Spec {
		return releasetest.Spec{Version: v, Formats: []release.Format{
			{Kind: "enrollment", Schema: 1}, {Kind: "install", Schema: 1}, {Kind: "lock", Schema: 1}, {Kind: "state", Schema: 1},
		}}
	}
	m := installed(t, "0.1.0")
	m.StateSchema(1)
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(locking("0.2.0"))}); err != nil {
		t.Fatalf("the update to a release with Lock: %v", err)
	}
	if err := m.Installer().Update(ctx, install.UpdateOptions{Rollback: true}); err != nil {
		t.Fatalf("back, with Lock never on: %v", err)
	}
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(locking("0.2.0"))}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(m.L.StateDir(), "lock.json"), []byte(`{"schema":1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := m.Installer().Update(ctx, install.UpdateOptions{Rollback: true}); !errors.Is(err, install.ErrRollbackFloor) || link(t, lib(m, "current")) != "0.2.0" {
		t.Fatalf("back to an engine without Lock: %v", err)
	}
	for _, f := range []func() error{
		func() error { return os.WriteFile(filepath.Join(m.L.StateDir(), "lock.exists"), []byte("1\n"), 0o600) },
		func() error { return os.Remove(filepath.Join(m.L.StateDir(), "lock.json")) },
	} {
		if err := f(); err != nil {
			t.Fatal(err)
		}
	}
	if err := m.Installer().Update(ctx, install.UpdateOptions{Rollback: true}); !errors.Is(err, install.ErrRollbackFloor) || link(t, lib(m, "current")) != "0.2.0" {
		t.Fatalf("back with the lock's file gone and its marker there: %v", err)
	}
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(locking("0.3.0"))}); err != nil {
		t.Fatalf("on to the next: %v", err)
	}
	if err := m.Installer().Update(ctx, install.UpdateOptions{Rollback: true}); err != nil || link(t, lib(m, "current")) != "0.2.0" {
		t.Fatalf("between two that read it: %v", err)
	}
}

// An engine from before a lock's passkeys had names reads no lock that has them, and would admit nobody.
// Until there is one, the update asks nothing and the way back is open.
func TestNoWayBackPastALocksNames(t *testing.T) {
	locking := func(v string, reads int) releasetest.Spec {
		return releasetest.Spec{Version: v, Formats: []release.Format{{Kind: "enrollment", Schema: 1}, {Kind: "install", Schema: 1},
			{Kind: "lock", Schema: 1}, {Kind: "lockreads", Schema: reads}, {Kind: "state", Schema: 1}}}
	}
	m := installed(t, "0.1.0")
	m.StateSchema(1)
	update := func(o install.UpdateOptions) error { return m.Installer().Update(ctx, o) }
	written := func(schema string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(m.L.StateDir(), "lock.json"), []byte(`{"schema":`+schema+`}`), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := update(install.UpdateOptions{From: m.Release(locking("0.2.0", 1))}); err != nil {
		t.Fatal(err)
	}
	written("1")
	if err := update(install.UpdateOptions{From: m.Release(locking("0.3.0", 2))}); err != nil {
		t.Fatalf("with a lock from before names: %v", err)
	}
	if err := update(install.UpdateOptions{Rollback: true}); err != nil {
		t.Fatalf("back, with no name given: %v", err)
	}
	if err := update(install.UpdateOptions{From: m.Release(locking("0.3.0", 2))}); err != nil {
		t.Fatal(err)
	}
	written("2")
	if err := update(install.UpdateOptions{Rollback: true}); !errors.Is(err, install.ErrRollbackFloor) || link(t, lib(m, "current")) != "0.3.0" {
		t.Fatalf("back to an engine that reads no names: %v", err)
	}
}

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
		t.Fatalf("a crash rollback onto a release that cannot read the shared state: %v", err)
	}
	if link(t, lib(m2, "current")) != "0.2.0" {
		t.Fatal("rolled back onto a release that cannot read the shared state")
	}
	m3 := installed(t, "0.1.0")
	m3.StateSchema(1)
	m3.Sys.Behave = crash("0.2.0")
	err = m3.Installer().Update(ctx, install.UpdateOptions{From: m3.Release(sharing("0.2.0"))})
	if !errors.Is(err, install.ErrUnhealthy) || link(t, lib(m3, "current")) != "0.1.0" {
		t.Fatalf("a crash rollback with no share written: %v", err)
	}
}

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

	// A share confirmed between the prompt and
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

func TestResumedRollbackNamesItsDirection(t *testing.T) {
	killAt := func(in *install.Installer, at string) {
		install.SetHook(in, func(step string) error {
			if step == at {
				return fmt.Errorf("killed after %q", step)
			}
			return nil
		})
	}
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

func checkComplete(t *testing.T, m *installtest.Machine, k int) {
	t.Helper()
	if cur := link(t, lib(m, "current")); cur != "" {
		for _, n := range []string{"lem", "units/lem-engine.service", release.ManifestName} {
			if _, err := os.Stat(lib(m, cur+"/"+n)); err != nil {
				t.Fatalf("k=%d: current names an incomplete version: %v", k, err)
			}
		}
	}
}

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

// The write-ahead rule: right after a kill, every file or link written is
// already in install.json (staging directories go by their marker instead).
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
// $XDG_RUNTIME_DIR/systemd/private (the fake does too); the running user
// manager's socket must survive it.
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

// Without reset-failed first, systemd refuses the fix at its start limit and the
// update rolls back to the broken version.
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

// A planted hard link at the temporary name must be unlinked, never opened, or
// its other name's content would be overwritten.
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

// The new engine writes state.json in the new schema on its first start, so a
// schema change needs consent even with no state.json on disk.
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

// An update keeps the holder and its terminals. When the new engine finds it lacks what it
// would use, the person is told once how to restart it and that this closes the terminals; a
// holder that lacks nothing, or a word from another engine, is not mentioned.
func TestUpdateSaysAnOlderHolderWantsARestart(t *testing.T) {
	stop := "systemctl --user stop lem-pty-holder.service"
	for _, c := range []struct {
		name  string
		phase string
		lacks []string
		other bool
		says  bool
	}{
		{"lacks folders", "answers", []string{"folders"}, false, true},
		{"another version", "other-version", nil, false, true},
		{"lacks nothing", "answers", nil, false, false},
		{"another engine's word", "answers", []string{"folders"}, true, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			m := installed(t, "0.1.0")
			if m.L.HolderStopCommand() != stop {
				t.Skip("the stop command checked is the Linux one")
			}
			m.Sys.Behave = behave(func(v string) installtest.Engine {
				return installtest.Engine{Connects: true, OnStart: func(_ string, pid int) {
					if v != "0.2.0" {
						return
					}
					if c.other {
						pid++
					}
					m.WriteHolder(pid, c.phase, c.lacks)
				}}
			})
			if err := m.Installer().Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))}); err != nil {
				t.Fatalf("update: %v\n%s", err, m.Lines())
			}
			out := m.Out.String()
			said := strings.Contains(out, stop) && strings.Contains(out, "closes the terminals open on this machine, and Lem Engine then starts the new one by itself")
			if said != c.says {
				t.Fatalf("said the restart: %v, want %v\n%s", said, c.says, out)
			}
		})
	}
}
