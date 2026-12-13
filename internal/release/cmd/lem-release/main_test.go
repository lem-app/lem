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
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/release"
	"github.com/lem-app/lem/internal/release/releasetest"
)

// engineTarball is an engine tarball whose lem holds the literal binPin, as
// a build pinning that key does.
func engineTarball(arch, binPin string) []byte {
	tmpl := releasetest.DefaultTemplates()
	return releasetest.Tarball([]releasetest.TarEntry{
		{Name: "lem", Body: releasetest.ELF(arch, "\x00pinnedKeys\x00"+binPin+"\x00")},
		{Name: "units/lem-engine.service", Body: []byte(tmpl.Engine)},
		{Name: "units/lem-tmux.service", Body: []byte(tmpl.Tmux)},
		{Name: "units/tmux.conf", Body: []byte(tmpl.Conf)},
	})
}

// signedDir is a complete release directory signed by k, with install.sh
// pinning pin and both engine binaries pinning pin too.
func signedDir(t *testing.T, k *releasetest.Key, pin string) string {
	return signedDirPins(t, k, pin, pin, pin)
}

// signedDirPins is signedDir with each architecture's binary pinning its
// own literal.
func signedDirPins(t *testing.T, k *releasetest.Key, pin, amd64Pin, arm64Pin string) string {
	return signedDirScript(t, k, amd64Pin, arm64Pin, installScript(pin, "no"))
}

// installScript is a minimal install.sh pinning pin, with its
// macos_builds line set to macos and the one guard line that reads it.
func installScript(pin, macos string) string {
	return "#!/bin/sh\nmain() {\n\trelease_key='" + pin + "'\n\tmacos_builds=" + macos + "\n" + darwinGuardLine + "\n}\nmain \"$@\"\n"
}

// signedDirScript is signedDirPins with this install.sh.
func signedDirScript(t *testing.T, k *releasetest.Key, amd64Pin, arm64Pin, script string) string {
	t.Helper()
	dir := t.TempDir()
	v, _ := release.ParseVersion("0.1.0")
	files := map[string][]byte{
		"lem_0.1.0_linux_amd64.tar.gz": engineTarball("amd64", amd64Pin),
		"lem_0.1.0_linux_arm64.tar.gz": engineTarball("arm64", arm64Pin),
		"lem-0.1.0-src.tar.gz":         []byte("source"),
		"install.sh":                   []byte(script),
	}
	m := &release.Manifest{Version: v, Commit: strings.Repeat("ab", 20), Date: "2026-11-29",
		Formats: []release.Format{{Kind: "enrollment", Schema: 1}}}
	for _, n := range []string{"install.sh", "lem-0.1.0-src.tar.gz", "lem_0.1.0_linux_amd64.tar.gz", "lem_0.1.0_linux_arm64.tar.gz"} {
		write(t, dir, n, files[n])
		f, err := hashFile(filepath.Join(dir, n))
		if err != nil {
			t.Fatal(err)
		}
		m.Files = append(m.Files, f)
	}
	b, err := m.Encode()
	if err != nil {
		t.Fatal(err)
	}
	write(t, dir, release.ManifestName, b)
	write(t, dir, release.SignatureName, k.Sign(b, release.ManifestComment(v)))
	write(t, dir, release.InstallScriptSignatureName, k.Sign(files["install.sh"], release.InstallScriptComment(v)))
	return dir
}

func write(t *testing.T, dir, name string, b []byte) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), b, 0o644); err != nil {
		t.Fatal(err)
	}
}

func pubFile(t *testing.T, k *releasetest.Key) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "k.pub")
	write(t, filepath.Dir(p), "k.pub", []byte("untrusted comment: minisign public key "+k.IDString()+"\n"+k.Public()+"\n"))
	return p
}

// The verification gate: release-publish.sh and the
// release workflows publish nothing this refuses.
func TestVerifyRefusesWhatMustNotBePublished(t *testing.T) {
	// The Linux release, with the darwin gate closed whatever its compiled
	// state: TestDarwinGate* test the gate in both states.
	released := false
	k, other := releasetest.NewKey(), releasetest.NewKey()
	good := signedDir(t, k, k.Public())
	var out bytes.Buffer
	if err := verifyGate(released, []string{"-pub", pubFile(t, k), "-list", good}, &out); err != nil {
		t.Fatalf("a good release: %v", err)
	}
	if got := strings.Fields(out.String()); len(got) != 7 || got[4] != release.ManifestName {
		t.Fatalf("list: %q", got)
	}
	cases := map[string]struct {
		mut  func(dir string)
		want error
	}{
		"unsigned": {func(d string) { _ = os.Remove(filepath.Join(d, release.SignatureName)) }, nil},
		"signed by another key": {func(d string) {
			b, _ := os.ReadFile(filepath.Join(d, release.ManifestName))
			write(t, d, release.SignatureName, other.Sign(b, "lem-release v2 0.1.0"))
		}, release.ErrUnknownKey},
		"legacy signature": {func(d string) {
			b, _ := os.ReadFile(filepath.Join(d, release.ManifestName))
			write(t, d, release.SignatureName, k.SignLegacy(b, "lem-release v2 0.1.0"))
		}, release.ErrLegacySignature},
		"another version's comment": {func(d string) {
			b, _ := os.ReadFile(filepath.Join(d, release.ManifestName))
			write(t, d, release.SignatureName, k.Sign(b, "lem-release v2 0.0.9"))
		}, release.ErrTrustedComment},
		"a tarball changed after signing": {func(d string) {
			write(t, d, "lem_0.1.0_linux_arm64.tar.gz", engineTarball("arm64", "x"))
		}, release.ErrHash},
		"install.sh changed after signing": {func(d string) {
			write(t, d, "install.sh", []byte("#!/bin/sh\nexit 0\n"))
		}, release.ErrHash},
		"install.sh unsigned": {func(d string) { _ = os.Remove(filepath.Join(d, release.InstallScriptSignatureName)) }, nil},
		"install.sh signature for another version": {func(d string) {
			b, _ := os.ReadFile(filepath.Join(d, "install.sh"))
			write(t, d, release.InstallScriptSignatureName, k.Sign(b, "lem install.sh v1 0.2.0"))
		}, release.ErrTrustedComment},
	}
	for name, c := range cases {
		d := signedDir(t, k, k.Public())
		c.mut(d)
		err := verifyGate(released, []string{"-pub", pubFile(t, k), d}, &out)
		if err == nil || (c.want != nil && !errors.Is(err, c.want)) {
			t.Errorf("%s: %v (want %v)", name, err, c.want)
		}
	}
	// install.sh pinning another key, or none, though signed by k.
	for name, pin := range map[string]string{"another key": other.Public(), "no key": ""} {
		if err := verifyGate(released, []string{"-pub", pubFile(t, k), signedDir(t, k, pin)}, &out); err == nil {
			t.Errorf("install.sh pinning %s was accepted", name)
		}
	}
	// What the shipped binaries pin, every architecture, statically.
	for name, pins := range map[string][2]string{
		"the arm64 lem pins another key":       {k.Public(), other.Public()},
		"the amd64 lem pins no key":            {"", k.Public()},
		"the arm64 lem also pins test key A":   {k.Public(), k.Public() + "\x00" + testKeyA},
		"both lem pin test key A (test build)": {testKeyA, testKeyA},
	} {
		d := signedDirPins(t, k, k.Public(), pins[0], pins[1])
		if err := verifyGate(released, []string{"-pub", pubFile(t, k), d}, &out); !errors.Is(err, ErrPins) {
			t.Errorf("%s: %v", name, err)
		}
	}
	// Verified with the wrong public key.
	if err := verifyGate(released, []string{"-pub", pubFile(t, other), good}, &out); !errors.Is(err, release.ErrUnknownKey) {
		t.Errorf("wrong key: %v", err)
	}
	// The production set (the key in lem-release.pub): a release
	// signed by any other key, a throwaway one here, is refused, and so is
	// one with no signature at all.
	if !release.TestKeysBuild() {
		if len(release.Pinned().IDs()) != 1 {
			t.Fatalf("a production build pins %v, not the one release key", release.Pinned().IDs())
		}
		if err := verifyGate(released, []string{"-pinned", good}, &out); !errors.Is(err, release.ErrUnknownKey) {
			t.Errorf("-pinned, a release signed by a throwaway key: %v", err)
		}
		unsigned := signedDir(t, k, k.Public())
		_ = os.Remove(filepath.Join(unsigned, release.SignatureName))
		if err := verifyGate(released, []string{"-pinned", unsigned}, &out); err == nil {
			t.Error("-pinned accepted an unsigned release")
		}
	}
}

// The literal the gate refuses is test key A's, as keys_testkeys.go pins it.
func TestTestKeyALiteral(t *testing.T) {
	k, err := releasetest.LoadMinisignKey("../../testdata/minisign/test-a.key")
	if err != nil {
		t.Fatal(err)
	}
	if k.Public() != testKeyA {
		t.Fatalf("test key A is %s, the gate refuses %s", k.Public(), testKeyA)
	}
	ks := releasetest.KeySet(k)
	if got := ks.Literals(); len(got) != 1 || got[0] != testKeyA {
		t.Fatalf("Literals: %v", got)
	}
}

// The units/ template check and the installer's archive check run before
// anything is signed.
func TestManifestChecksTheTarballs(t *testing.T) {
	units := t.TempDir()
	tmpl := releasetest.DefaultTemplates()
	write(t, units, "lem-engine.service", []byte(tmpl.Engine))
	write(t, units, "lem-tmux.service", []byte(tmpl.Tmux))
	write(t, units, "tmux.conf", []byte(tmpl.Conf))
	formats := filepath.Join(t.TempDir(), "formats")
	write(t, filepath.Dir(formats), "formats", []byte("format enrollment 1\nformat install 1\nformat state 1\n"))
	build := func(engine string, arm64Binary []byte) (string, error) {
		dir := t.TempDir()
		for _, arch := range []string{"amd64", "arm64"} {
			bin := releasetest.ELF(arch, "lem")
			if arch == "arm64" && arm64Binary != nil {
				bin = arm64Binary
			}
			tgz := releasetest.Tarball([]releasetest.TarEntry{
				{Name: "lem", Body: bin},
				{Name: "units/lem-engine.service", Body: []byte(engine)},
				{Name: "units/lem-tmux.service", Body: []byte(tmpl.Tmux)},
				{Name: "units/tmux.conf", Body: []byte(tmpl.Conf)},
				{Name: "LICENSE", Body: []byte("x")},
			})
			write(t, dir, "lem_0.1.0_linux_"+arch+".tar.gz", tgz)
		}
		out := filepath.Join(dir, release.ManifestName)
		return out, manifestGate(false, []string{"-version", "0.1.0", "-commit", strings.Repeat("cd", 20), "-date", "2026-11-29",
			"-formats", formats, "-units", units, "-dir", dir, "-o", out,
			"lem_0.1.0_linux_arm64.tar.gz", "lem_0.1.0_linux_amd64.tar.gz"})
	}
	out, err := build(tmpl.Engine, nil)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(out)
	if m, err := release.ParseManifest(b); err != nil || len(m.Files) != 2 || m.Files[0].Name != "lem_0.1.0_linux_amd64.tar.gz" || len(m.Formats) != 3 {
		t.Fatalf("manifest %v:\n%s", err, b)
	}
	if _, err := build(tmpl.Engine+"# changed\n", nil); err == nil || !strings.Contains(err.Error(), "differs from the source tree's template") {
		t.Errorf("a unit differing from the template: %v", err)
	}
	if _, err := build(tmpl.Engine, releasetest.ELF("amd64", "lem")); !errors.Is(err, release.ErrArchive) {
		t.Errorf("an amd64 binary in the arm64 tarball: %v", err)
	}
}
