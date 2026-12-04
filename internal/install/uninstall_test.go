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
	"time"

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

// I-04: uninstall deletes only the computed set ∩ install.json ∩ ours.
// Canaries in and around the installer's directories, a modified unit, a
// foreign ~/.local/bin/lem, and an install.json edited to list
// ~/.ssh/authorized_keys with its true hash all survive; the state
// directory is kept.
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
	// A hostile install.json: it lists authorized_keys (hash matching),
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
	// Directories with canaries stay; nothing was removed recursively.
	for _, d := range []string{".local/lib/lem/0.2.0", ".config/systemd/user", ".ssh", ".lem/projects"} {
		if fi, err := os.Stat(filepath.Join(h, d)); err != nil || !fi.IsDir() {
			t.Errorf("%s: %v", d, err)
		}
	}
}

// I-04: with nothing planted, everything the installer made goes, and the
// directories it made (only those) are removed.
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
	// The state directory (the engine's) and ~/.config with the user's file stay.
	want := []string{".", ".config", ".config/keep.txt", ".local", ".local/state", ".local/state/lem", ".local/state/lem/enrollment.json", ".local/state/lem/state.json", ".local/state/lem/status.json"}
	if !slices.Equal(left, want) {
		t.Fatalf("left %v\nwant %v", left, want)
	}
}

// install.sh makes ~/.local, ~/.local/lib and the library before it hands
// over, and lists them in its staging marker (§6.2). lem install records
// exactly those as the installer's, so uninstall removes them once empty;
// a marker line naming another directory (here an empty ~/.config the user
// had, which uninstall leaves empty) is ignored and the directory kept.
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
	// ~/.local holds the engine's state directory, which is kept; the
	// user's empty ~/.config is not the installer's.
	for _, d := range []string{made[0], filepath.Join(m.Home, ".config"), m.Home} {
		if fi, err := os.Lstat(d); err != nil || !fi.IsDir() {
			t.Errorf("%s was removed (%v)", d, err)
		}
	}
}

// I-04: a foreign ~/.local/bin/lem (the Lem editor's, say) survives, and a
// symlink there into somewhere other than the library does too.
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

// I-04: ~/.local/lib/lem replaced by a symlink refuses, and nothing is
// deleted where it points.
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

// A corrupted install.json can only shrink the set: nothing it would have
// listed is deleted.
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

// --purge-state renames the state directory and deletes nothing in it; it
// needs the confirmations.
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
	// Interactive: the second question, answered no, keeps it.
	m2 := installed(t, "0.1.0")
	m2.Prompt.Tty, m2.Prompt.Answers = true, []bool{true, false}
	if err := m2.Installer().Uninstall(ctx, install.UninstallOptions{PurgeState: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(m2.L.StateDir()); err != nil {
		t.Fatal("purged without the second yes")
	}
}

// I-05: linger only with consent; a refusal prints the sudo command;
// uninstall disables only what this installer enabled.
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

	// The question's default is yes: Enter on a terminal enables linger;
	// without a terminal nothing is assumed (I-05).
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
		t.Fatal("SECURE: linger enabled without a terminal or --enable-linger")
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
	// Linger the user enabled themselves is never touched.
	m4 := installtest.NewMachine(t)
	m4.Sys.LingerOn = true
	if err := m4.Installer().Install(ctx, install.InstallOptions{From: m4.Release(spec("0.1.0")), CP: cp}); err != nil {
		t.Fatal(err)
	}
	if err := m4.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true, DisableLinger: true}); err != nil || !m4.Sys.LingerOn {
		t.Fatalf("disabled linger it did not enable: %v", err)
	}
}

// I-13: typed inside a Lem terminal, uninstall and update
// --restart-terminals ask here, then continue in a transient unit; this
// process removes nothing.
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
	m.Prompt.Tty, m.Prompt.Answers = true, []bool{true}
	from := m.Release(spec("0.2.0"))
	if err := m.Installer().Update(ctx, install.UpdateOptions{From: from, RestartTerminals: true}); err != nil {
		t.Fatal(err)
	}
	if len(m.Sys.Transient) != 2 || !slices.Equal(m.Sys.Transient[1][1:], []string{"update", "--from", from, "--restart-terminals"}) {
		t.Fatalf("transient %v", m.Sys.Transient)
	}
	if link(t, lib(m, "current")) != "0.1.0" {
		t.Fatal("the in-terminal process updated")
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

// S-6, I-14's installer half: --ca-file is copied to
// $XDG_CONFIG_HOME/lem/ca.pem (0600); a file that is not PEM is refused
// before anything changes; a ca.pem the installer did not write is refused,
// not replaced; uninstall removes only the one it wrote.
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

// S-7: a recorded directory inside the library is reached without
// following symlinks. A hostile install.json naming Lib/x/y/z, with Lib/x a
// symlink to a directory outside (opening the parent Lib/x/y by path
// would follow it), removes nothing there, not even an empty
// directory; nor does a recorded directory outside the computed set.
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
