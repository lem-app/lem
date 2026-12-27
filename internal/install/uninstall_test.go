// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package install_test

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"maps"
	"math/big"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/lem-app/lem/internal/agentsetup"
	"github.com/lem-app/lem/internal/install"
	"github.com/lem-app/lem/internal/install/installtest"
)

func plant(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

// Uninstall deletes only the computed set ∩ install.json ∩ ours.
func TestUninstallDeletesOnlyWhatItComputes(t *testing.T) {
	m := installed(t, "0.2.0")
	h := m.Home
	canaries := map[string]string{
		".local/lib/lem/notes.txt":               "mine",
		".local/lib/lem/0.2.0/notes.txt":         "mine",
		".local/lib/lem/0.2.0/licenses/forged":   "an allowlisted name the installer never wrote",
		".local/lib/lem/0.2.0/units/extra.timer": "mine",
		".local/lib/lem/9.9.9/lem":               "a version directory the installer never made",
		".config/systemd/user/other.service":     "[Service]\n",
		".config/lem/my.conf":                    "mine",
		".lem/projects/db":                       "the old Python implementation's data",
		".tmux.conf":                             "set -g mouse on\n",
		".ssh/authorized_keys":                   "ssh-ed25519 AAAA... me\n",
		".local/state/lem/identity.key":          "key material",
	}
	for p, c := range canaries {
		plant(t, filepath.Join(h, p), c)
	}
	edited := m.Read(".config/systemd/user/lem-tmux.service") + "Nice=5\n"
	plant(t, filepath.Join(h, ".config/systemd/user/lem-tmux.service"), edited)
	canaries[".config/systemd/user/lem-tmux.service"] = edited
	// A hostile install.json: it lists authorized_keys with its true hash,
	// ~/.ssh and HOME as made by the installer, and a file outside HOME.
	ak := filepath.Join(h, ".ssh/authorized_keys")
	sum := sha256.Sum256([]byte(canaries[".ssh/authorized_keys"]))
	var r map[string]any
	b, _ := os.ReadFile(lib(m, "install.json"))
	if err := json.Unmarshal(b, &r); err != nil {
		t.Fatal(err)
	}
	r["files"] = append(r["files"].([]any), map[string]any{"path": ak, "sha256": []string{hex.EncodeToString(sum[:])}},
		map[string]any{"path": filepath.Join(h, ".tmux.conf"), "sha256": []string{hex.EncodeToString(sha256.New().Sum(nil))}})
	r["dirs"] = append(r["dirs"].([]any), filepath.Join(h, ".ssh"), h, filepath.Join(h, ".lem"))
	b, _ = json.Marshal(r)
	plant(t, lib(m, "install.json"), string(b))

	if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatal(err)
	}
	for p, c := range canaries {
		if got := m.Read(p); got != c {
			t.Errorf("%s: deleted or changed (%q)", p, got)
		}
	}
	for _, gone := range []string{".local/bin/lem", ".local/lib/lem/current", ".local/lib/lem/0.2.0/lem", ".local/lib/lem/0.2.0/units/lem-engine.service",
		".config/systemd/user/lem-engine.service", ".config/lem/tmux.conf", ".local/lib/lem/install.json"} {
		if _, err := os.Lstat(filepath.Join(h, gone)); !os.IsNotExist(err) {
			t.Errorf("%s was not removed: %v", gone, err)
		}
	}
	if !m.Sys.Contains("disable --now lem-engine.service") || !m.Sys.Contains("disable --now lem-tmux.service") {
		t.Fatal("the units were not stopped and disabled")
	}
	for _, d := range []string{".local/lib/lem/0.2.0", ".config/systemd/user", ".ssh", ".lem/projects"} {
		if fi, err := os.Stat(filepath.Join(h, d)); err != nil || !fi.IsDir() {
			t.Errorf("%s: %v", d, err)
		}
	}
}

func TestUninstallRemovesItsOwn(t *testing.T) {
	m := installtest.NewMachine(t)
	plant(t, filepath.Join(m.Home, ".config/keep.txt"), "the user's ~/.config existed before")
	if err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0")), CP: cp}); err != nil {
		t.Fatal(err)
	}
	if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatal(err)
	}
	var left []string
	_ = filepath.Walk(m.Home, func(p string, fi os.FileInfo, err error) error {
		if err == nil {
			rel, _ := filepath.Rel(m.Home, p)
			left = append(left, rel)
		}
		return nil
	})
	slices.Sort(left)
	want := []string{".", ".config", ".config/keep.txt", ".local", ".local/state", ".local/state/lem", ".local/state/lem/enrollment.json", ".local/state/lem/state.json", ".local/state/lem/status.json"}
	if !slices.Equal(left, want) {
		t.Fatalf("left %v\nwant %v", left, want)
	}
}

// install.sh lists the directories it made in its staging marker; a marker
// line naming another directory (an empty ~/.config the user had) is ignored.
func TestUninstallRemovesTheDirectoriesInstallShMade(t *testing.T) {
	m := installtest.NewMachine(t)
	if err := os.Mkdir(filepath.Join(m.Home, ".config"), 0o700); err != nil {
		t.Fatal(err)
	}
	lib := m.L.Lib()
	made := []string{filepath.Join(m.Home, ".local"), filepath.Join(m.Home, ".local/lib"), lib}
	for _, d := range made {
		if err := os.Mkdir(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	stage := filepath.Join(lib, ".staging-0123abcd")
	if err := os.Mkdir(stage, 0o700); err != nil {
		t.Fatal(err)
	}
	marker := strings.Join([]string{lib, made[1], made[0], filepath.Join(m.Home, ".config"), m.Home, "/etc"}, "\n") + "\n"
	plant(t, filepath.Join(stage, ".lem-staging"), marker)
	rel := m.Release(spec("0.1.0"))
	names, err := os.ReadDir(rel)
	if err != nil {
		t.Fatal(err)
	}
	for _, n := range names {
		b, err := os.ReadFile(filepath.Join(rel, n.Name()))
		if err != nil {
			t.Fatal(err)
		}
		plant(t, filepath.Join(stage, n.Name()), string(b))
	}
	if err := m.Installer().Install(ctx, install.InstallOptions{From: stage, CP: cp}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if _, err := os.Stat(stage); !os.IsNotExist(err) {
		t.Fatalf("the staging directory is left: %v", err)
	}
	if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatal(err)
	}
	for _, d := range []string{lib, made[1]} {
		if _, err := os.Lstat(d); !os.IsNotExist(err) {
			t.Errorf("%s, made by install.sh, is left after uninstall (%v)", d, err)
		}
	}
	for _, d := range []string{made[0], filepath.Join(m.Home, ".config"), m.Home} {
		if fi, err := os.Lstat(d); err != nil || !fi.IsDir() {
			t.Errorf("%s was removed (%v)", d, err)
		}
	}
}

// A foreign ~/.local/bin/lem (the Lem editor's, say).
func TestUninstallKeepsAForeignLem(t *testing.T) {
	for name, mk := range map[string]func(p string) error{
		"a file":            func(p string) error { return os.WriteFile(p, []byte("#!/bin/sh\n# the Lem editor\n"), 0o755) },
		"a foreign symlink": func(p string) error { return os.Symlink("/usr/bin/lem-editor", p) },
	} {
		t.Run(name, func(t *testing.T) {
			m := installed(t, "0.1.0")
			p := filepath.Join(m.Home, ".local/bin/lem")
			if err := os.Remove(p); err != nil {
				t.Fatal(err)
			}
			if err := mk(p); err != nil {
				t.Fatal(err)
			}
			// The path is recorded, but a record alone does not make it ours.
			if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
				t.Fatal(err)
			}
			if _, err := os.Lstat(p); err != nil {
				t.Fatalf("the foreign lem was removed: %v", err)
			}
		})
	}
}

func TestUninstallRefusesASymlinkedLibrary(t *testing.T) {
	m := installed(t, "0.1.0")
	elsewhere := filepath.Join(t.TempDir(), "elsewhere")
	if err := os.Rename(m.L.Lib(), elsewhere); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(elsewhere, m.L.Lib()); err != nil {
		t.Fatal(err)
	}
	before := m.Snapshot()
	err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true})
	if !errors.Is(err, install.ErrNotOurs) {
		t.Fatalf("got %v", err)
	}
	if _, err := os.Stat(filepath.Join(elsewhere, "0.1.0", "lem")); err != nil {
		t.Fatal("files behind the symlink were deleted")
	}
	if !maps.Equal(before, m.Snapshot()) || m.Sys.Contains("disable") {
		t.Fatal("a refused uninstall changed something")
	}
}

// A corrupted install.json can only shrink the set.
func TestUninstallWithACorruptRecordDeletesNothingListed(t *testing.T) {
	m := installed(t, "0.1.0")
	plant(t, lib(m, "install.json"), "{this is not json")
	if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{".local/lib/lem/0.1.0/lem", ".config/systemd/user/lem-engine.service", ".local/lib/lem/install.json"} {
		if _, err := os.Lstat(filepath.Join(m.Home, p)); err != nil {
			t.Errorf("%s deleted without a record: %v", p, err)
		}
	}
}

// The last line says what the account lists: uninstalling does not change it.
func TestUninstallSaysWhatTheAccountStillLists(t *testing.T) {
	still := "This machine is still in your Lem account. To remove it, and any copy of it: " + cp + "/machines"
	for name, c := range map[string]struct {
		opt   install.UninstallOptions
		state func(m *installtest.Machine)
		last  string
	}{
		"enrolled":               {last: still},
		"its state renamed":      {opt: install.UninstallOptions{PurgeState: true}, last: still},
		"not installed any more": {state: func(m *installtest.Machine) { _ = os.RemoveAll(m.L.Lib()) }, last: still},
		"removed by its owner": {state: func(m *installtest.Machine) {
			plant(t, filepath.Join(m.L.StateDir(), "revoked"), "revoked by the control plane (4010)\n")
		}},
		"never enrolled": {state: func(m *installtest.Machine) { _ = os.Remove(filepath.Join(m.L.StateDir(), "enrollment.json")) }},
		"an enrollment nobody can read": {state: func(m *installtest.Machine) {
			plant(t, filepath.Join(m.L.StateDir(), "enrollment.json"), "{")
		}, last: "This machine may still be in your Lem account"},
	} {
		t.Run(name, func(t *testing.T) {
			m := installed(t, "0.1.0")
			if c.state != nil {
				c.state(m)
			}
			m.Out.Reset()
			c.opt.Yes = true
			if err := m.Installer().Uninstall(ctx, c.opt); err != nil {
				t.Fatal(err)
			}
			lines := strings.Split(strings.TrimSpace(m.Lines()), "\n")
			if last := lines[len(lines)-1]; c.last != "" && !strings.HasPrefix(last, c.last) {
				t.Fatalf("the last line is %q, want %q", last, c.last)
			}
			if c.last == "" && strings.Contains(m.Lines(), "in your Lem account") {
				t.Fatalf("an account that does not list the machine is named:\n%s", m.Lines())
			}
		})
	}
}

// Asked at a terminal, with yes for an empty answer. Without one nothing is asked, and the machine
// leaves the account only at the flag's word.
func TestUninstallLeavesTheAccount(t *testing.T) {
	const gone = "Removed from your Lem account."
	still := "This machine is still in your Lem account. To remove it, and any copy of it: " + cp + "/machines"
	for name, c := range map[string]struct {
		opt     install.UninstallOptions
		noLib   bool
		tty     bool
		answers []bool
		err     error
		asked   bool
		leaves  int
		says    string
	}{
		"Enter at the question":  {tty: true, answers: []bool{true}, asked: true, leaves: 1, says: gone},
		"no":                     {tty: true, answers: []bool{true, false}, asked: true, says: still},
		"no terminal":            {opt: install.UninstallOptions{Yes: true}, says: still},
		"--yes at a terminal":    {opt: install.UninstallOptions{Yes: true}, tty: true, says: still},
		"told to, no terminal":   {opt: install.UninstallOptions{Yes: true, RemoveFromAccount: true}, leaves: 1, says: gone},
		"told to, at a terminal": {opt: install.UninstallOptions{RemoveFromAccount: true}, tty: true, answers: []bool{true}, leaves: 1, says: gone},
		"told not to":            {opt: install.UninstallOptions{KeepInAccount: true}, tty: true, answers: []bool{true}, says: still},
		"with its state renamed": {opt: install.UninstallOptions{Yes: true, RemoveFromAccount: true, PurgeState: true}, leaves: 1, says: gone},
		"not installed any more": {opt: install.UninstallOptions{Yes: true, RemoveFromAccount: true}, noLib: true, leaves: 1, says: gone},
		"refused":                {opt: install.UninstallOptions{Yes: true, RemoveFromAccount: true}, err: errors.New("refused"), leaves: 1, says: still},
		"unanswered": {opt: install.UninstallOptions{Yes: true, RemoveFromAccount: true}, err: install.ErrLeaveUnanswered, leaves: 1,
			says: "This machine may still be in your Lem account. To remove it, and any copy of it: " + cp + "/machines"},
	} {
		t.Run(name, func(t *testing.T) {
			m := installed(t, "0.1.0")
			m.Out.Reset()
			m.Prompt.Asked = nil
			m.Prompt.Tty, m.Prompt.Answers, m.LeaveErr = c.tty, c.answers, c.err
			if c.noLib {
				if err := os.RemoveAll(m.L.Lib()); err != nil {
					t.Fatal(err)
				}
			}
			if err := m.Installer().Uninstall(ctx, c.opt); err != nil {
				t.Fatalf("%v\n%s", err, m.Lines())
			}
			if _, err := os.Lstat(m.L.Lib()); !os.IsNotExist(err) {
				t.Fatalf("Lem is not uninstalled: %v", err)
			}
			if got := slices.Contains(m.Prompt.Asked, install.LeaveQuestion); got != c.asked {
				t.Errorf("asked %q", m.Prompt.Asked)
			}
			if len(m.Leaves) != c.leaves {
				t.Errorf("the machine left the account %d times, want %d", len(m.Leaves), c.leaves)
			}
			for _, before := range m.Leaves {
				if !c.noLib && !slices.Contains(before, "disable --now lem-engine.service") {
					t.Error("the machine left the account with its engine still running")
				}
			}
			if !strings.Contains(m.Lines(), c.says+"\n") || c.says != still && strings.Contains(m.Lines(), still) || c.says != gone && strings.Contains(m.Lines(), gone) {
				t.Errorf("want %q in:\n%s", c.says, m.Lines())
			}
		})
	}
}

// The person who did not mean to uninstall has not left the account either.
func TestAnUninstallThatIsRefusedLeavesNoAccount(t *testing.T) {
	m := installed(t, "0.1.0")
	if err := m.Installer().Uninstall(ctx, install.UninstallOptions{RemoveFromAccount: true}); !errors.Is(err, install.ErrNotConfirmed) {
		t.Fatalf("without a terminal or --yes: %v", err)
	}
	m.Prompt.Tty, m.Prompt.Answers = true, []bool{false}
	if err := m.Installer().Uninstall(ctx, install.UninstallOptions{RemoveFromAccount: true}); !errors.Is(err, install.ErrNotConfirmed) {
		t.Fatalf("after a no: %v", err)
	}
	if len(m.Leaves) != 0 {
		t.Fatal("the machine left the account")
	}
}

// The run outside Lem's terminal is told the answer given in it: it has no terminal to ask on. Nor is
// what it says seen in this one, which says only what is true however that run ends.
func TestUninstallInsideLemCarriesTheAnswer(t *testing.T) {
	for _, yes := range []bool{true, false} {
		m := installed(t, "0.1.0")
		m.Host.Cgroup = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/lem-pty-holder.service\n"
		m.Prompt.Tty, m.Prompt.Answers = true, []bool{true, yes}
		if err := m.Installer().Uninstall(ctx, install.UninstallOptions{}); err != nil {
			t.Fatal(err)
		}
		want := []string{m.L.CurrentBin(), "uninstall", "--yes"}
		says := "This machine is still in your Lem account. To remove it, and any copy of it: " + cp + "/machines\n"
		if yes {
			says = "If this machine is still at " + cp + "/machines once Lem is uninstalled, remove it there.\n"
			want = append(want, "--remove-from-account")
		}
		if len(m.Sys.Transient) != 1 || !slices.Equal(m.Sys.Transient[0], want) || len(m.Leaves) != 0 {
			t.Fatalf("answered %v: ran %q, left the account %d times", yes, m.Sys.Transient, len(m.Leaves))
		}
		if !strings.Contains(m.Lines(), says) || strings.Contains(m.Lines(), "Removed from your Lem account.") {
			t.Errorf("answered %v: want %q in:\n%s", yes, says, m.Lines())
		}
	}
}

func TestPurgeStateRenames(t *testing.T) {
	m := installed(t, "0.1.0")
	plant(t, filepath.Join(m.L.StateDir(), "identity.key"), "key")
	if err := m.Installer().Uninstall(ctx, install.UninstallOptions{PurgeState: true}); !errors.Is(err, install.ErrNotConfirmed) {
		t.Fatalf("unattended without --yes: %v", err)
	}
	if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true, PurgeState: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(m.L.StateDir()); !os.IsNotExist(err) {
		t.Fatal("the state directory is still there")
	}
	purged := filepath.Join(m.L.StateHome, "lem.purged-"+m.Clock.Now().UTC().Format("20060102T150405Z"))
	if b, err := os.ReadFile(filepath.Join(purged, "identity.key")); err != nil || string(b) != "key" {
		t.Fatalf("the renamed directory lost its key: %v", err)
	}
	if !strings.Contains(m.Lines(), purged) {
		t.Fatal("the new path was not printed")
	}
	m2 := installed(t, "0.1.0")
	m2.Prompt.Tty, m2.Prompt.Answers = true, []bool{true, false}
	if err := m2.Installer().Uninstall(ctx, install.UninstallOptions{PurgeState: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(m2.L.StateDir()); err != nil {
		t.Fatal("purged without the second yes")
	}
}

func TestLingerConsent(t *testing.T) {
	m := installtest.NewMachine(t)
	from := m.Release(spec("0.1.0"))
	m.Prompt.Tty, m.Prompt.Answers = true, []bool{false}
	if err := m.Installer().Install(ctx, install.InstallOptions{From: from, CP: cp}); err != nil {
		t.Fatal(err)
	}
	if m.Sys.LingerOn {
		t.Fatal("linger enabled after no")
	}
	if !slices.Contains(m.Prompt.Asked, install.LingerQuestion) || !strings.Contains(m.Lines(), "loginctl enable-linger (or lem install --enable-linger)") {
		t.Fatalf("the linger question was not asked, or no way to enable it later: %v\n%s", m.Prompt.Asked, m.Lines())
	}
	m.Prompt.Answers = []bool{true}
	if err := m.Installer().Install(ctx, install.InstallOptions{From: from, CP: cp}); err != nil {
		t.Fatal(err)
	}
	if !m.Sys.LingerOn || !record(t, m).Linger {
		t.Fatal("linger not enabled after yes, or not recorded")
	}
	m.Prompt.Tty = false
	if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatal(err)
	}
	if !m.Sys.LingerOn {
		t.Fatal("linger disabled without --disable-linger or a yes")
	}

	m5 := installtest.NewMachine(t)
	m5.Prompt.Tty = true
	if err := m5.Installer().Install(ctx, install.InstallOptions{From: m5.Release(spec("0.1.0")), CP: cp}); err != nil {
		t.Fatal(err)
	}
	if !m5.Sys.LingerOn || !record(t, m5).Linger {
		t.Fatal("Enter at the linger question did not enable it")
	}
	m6 := installtest.NewMachine(t)
	if err := m6.Installer().Install(ctx, install.InstallOptions{From: m6.Release(spec("0.1.0")), CP: cp}); err != nil {
		t.Fatal(err)
	}
	if m6.Sys.LingerOn {
		t.Fatal("linger enabled without a terminal or --enable-linger")
	}

	m2 := installtest.NewMachine(t)
	m2.Sys.LingerErr = errors.New("Access denied")
	if err := m2.Installer().Install(ctx, install.InstallOptions{From: m2.Release(spec("0.1.0")), CP: cp, EnableLinger: true}); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(m2.Lines(), "sudo loginctl enable-linger u") || record(t, m2).Linger {
		t.Fatalf("the refusal:\n%s", m2.Lines())
	}

	m3 := installtest.NewMachine(t)
	m3.Prompt.Tty, m3.Prompt.Answers = true, []bool{false}
	if err := m3.Installer().Install(ctx, install.InstallOptions{From: m3.Release(spec("0.1.0")), CP: cp, EnableLinger: true}); err != nil {
		t.Fatal(err)
	}
	if slices.Contains(m3.Prompt.Asked, install.LingerQuestion) || !m3.Sys.LingerOn {
		t.Fatalf("--enable-linger at a terminal: asked anyway, or linger off: %v", m3.Prompt.Asked)
	}
	if err := m3.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true, DisableLinger: true}); err != nil || m3.Sys.LingerOn {
		t.Fatalf("--disable-linger: %v", err)
	}
	m4 := installtest.NewMachine(t)
	m4.Sys.LingerOn = true
	if err := m4.Installer().Install(ctx, install.InstallOptions{From: m4.Release(spec("0.1.0")), CP: cp}); err != nil {
		t.Fatal(err)
	}
	if err := m4.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true, DisableLinger: true}); err != nil || !m4.Sys.LingerOn {
		t.Fatalf("disabled linger it did not enable: %v", err)
	}
}

func TestInsideLemReRunsInATransientUnit(t *testing.T) {
	m := installed(t, "0.1.0")
	m.Host.Cgroup = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/lem-tmux.service\n"
	before := m.Snapshot()
	if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true, PurgeState: true}); err != nil {
		t.Fatal(err)
	}
	if len(m.Sys.Transient) != 1 || !slices.Equal(m.Sys.Transient[0][1:], []string{"uninstall", "--yes", "--purge-state"}) {
		t.Fatalf("transient %v", m.Sys.Transient)
	}
	if !maps.Equal(before, m.Snapshot()) || m.Sys.Contains("disable") {
		t.Fatal("the in-terminal process removed something")
	}
	if !strings.Contains(m.Lines(), "journalctl --user -u lem-uninstall-") || !strings.Contains(m.Lines(), "removes that access") {
		t.Fatalf("output:\n%s", m.Lines())
	}
}

func caPEM(t *testing.T) []byte {
	t.Helper()
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "self-hosted CA"}, NotBefore: time.Now().Add(-time.Hour),
		NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &k.PublicKey, k)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}

func TestCAFile(t *testing.T) {
	ca := caPEM(t)
	file := filepath.Join(t.TempDir(), "ca.pem")
	plant(t, file, string(ca))
	m := installtest.NewMachine(t)
	if err := m.Installer().Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0")), CP: cp, CAFile: file}); err != nil {
		t.Fatal(err)
	}
	dst := filepath.Join(m.L.ConfDir(), "ca.pem")
	fi, err := os.Stat(dst)
	if err != nil || fi.Mode().Perm() != 0o600 || m.Read(".config/lem/ca.pem") != string(ca) {
		t.Fatalf("ca.pem: %v %v", fi, err)
	}
	if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dst); !os.IsNotExist(err) {
		t.Fatal("uninstall kept the ca.pem it wrote")
	}

	m2 := installtest.NewMachine(t)
	bad := filepath.Join(t.TempDir(), "bad.pem")
	plant(t, bad, "not a certificate\n")
	before := m2.Snapshot()
	if err := m2.Installer().Install(ctx, install.InstallOptions{From: m2.Release(spec("0.1.0")), CP: cp, CAFile: bad}); !errors.Is(err, install.ErrLayout) {
		t.Fatalf("a non-PEM --ca-file: %v", err)
	}
	if !maps.Equal(before, m2.Snapshot()) {
		t.Fatal("a refused --ca-file changed HOME")
	}

	m3 := installtest.NewMachine(t)
	plant(t, filepath.Join(m3.L.ConfDir(), "ca.pem"), "the user's own CA\n")
	if err := m3.Installer().Install(ctx, install.InstallOptions{From: m3.Release(spec("0.1.0")), CP: cp, CAFile: file}); !errors.Is(err, install.ErrNotOurs) {
		t.Fatalf("a foreign ca.pem: %v", err)
	}
	if m3.Read(".config/lem/ca.pem") != "the user's own CA\n" || link(t, lib(m3, "current")) != "" {
		t.Fatal("a foreign ca.pem was replaced, or the install switched before refusing")
	}
	if err := m3.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatal(err)
	}
	if m3.Read(".config/lem/ca.pem") != "the user's own CA\n" {
		t.Fatal("uninstall removed a ca.pem it did not write")
	}
}

// Lib/x is a symlink to a directory outside: opening Lib/x/y by path
// would follow it.
func TestUninstallFollowsNoSymlinkToRemoveADirectory(t *testing.T) {
	m := installed(t, "0.1.0")
	outside := filepath.Join(m.Home, "elsewhere")
	for _, d := range []string{filepath.Join(outside, "y", "z"), filepath.Join(m.Home, "empty")} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(outside, lib(m, "x")); err != nil {
		t.Fatal(err)
	}
	var r map[string]any
	b, _ := os.ReadFile(lib(m, "install.json"))
	if err := json.Unmarshal(b, &r); err != nil {
		t.Fatal(err)
	}
	r["dirs"] = append(r["dirs"].([]any), lib(m, "x/y/z"), lib(m, "x/y"), lib(m, "x"), filepath.Join(m.Home, "empty"))
	b, _ = json.Marshal(r)
	plant(t, lib(m, "install.json"), string(b))
	if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatal(err)
	}
	for _, d := range []string{filepath.Join(outside, "y", "z"), filepath.Join(outside, "y"), filepath.Join(m.Home, "empty")} {
		if fi, err := os.Stat(d); err != nil || !fi.IsDir() {
			t.Errorf("%s was removed: %v", d, err)
		}
	}
}

// Uninstalling takes the plugin out of Claude's settings and leaves the rest of them; settings
// it cannot change safely stay as they are, are named, and do not stop it.
func TestUninstallTakesThePluginOutOfClaude(t *testing.T) {
	for _, broken := range []bool{false, true} {
		m := installed(t, "0.2.0")
		file := filepath.Join(m.Home, ".claude", "settings.json")
		mine := "{\n  \"theme\": \"dark\"\n}\n"
		plant(t, file, mine)
		set := agentsetup.Setup{Lib: m.L.Lib(), ConfigDir: filepath.Dir(file),
			Plugin: fstest.MapFS{"lem-agent/hooks/register.js": {Data: []byte("//")}}}
		p, err := set.Plan(agentsetup.Install)
		if err == nil {
			err = set.Apply(agentsetup.Install, p.Digest)
		}
		if err != nil {
			t.Fatal(err)
		}
		declined := m.Installer().Uninstall(ctx, install.UninstallOptions{})
		if declined == nil || !strings.Contains(m.Lines(), "out of Claude Code's settings, "+file) {
			t.Errorf("broken %v: not said before the yes (%v)\n%s", broken, declined, m.Lines())
		}
		if broken {
			mine = m.Read(".claude/settings.json") + "// mine\n"
			plant(t, file, mine)
		}
		if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
			t.Fatalf("%v\n%s", err, m.Lines())
		}
		if got := m.Read(".claude/settings.json"); got != mine {
			t.Errorf("broken %v: the settings are now\n%s", broken, got)
		}
		if said := strings.Contains(m.Lines(), "lem-agent@lem"); said != broken {
			t.Errorf("broken %v: the user was told %v\n%s", broken, said, m.Lines())
		}
		if _, err := os.Lstat(m.L.Lib()); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("broken %v: %s is still there: %v", broken, m.L.Lib(), err)
		}
	}
}

// Someone who never had the plugin is told nothing of it, whatever is in their settings.
func TestUninstallWithoutThePluginSaysNothingOfIt(t *testing.T) {
	m := installed(t, "0.2.0")
	plant(t, filepath.Join(m.Home, ".claude", "settings.json"), "{ // mine\n}")
	if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if strings.Contains(m.Lines(), "plugin") {
		t.Errorf("%s", m.Lines())
	}
}
