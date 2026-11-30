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
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/release"
	"github.com/lem-app/lem/internal/release/releasetest"
)

// darwinTarball is a darwin/arm64 agent tarball whose lem holds marker.
func darwinTarball(marker string) []byte {
	tmpl := releasetest.DarwinTemplates()
	return releasetest.Tarball([]releasetest.TarEntry{
		{Name: "lem", Body: releasetest.MachO(0, "\x00pinnedKeys\x00"+marker+"\x00")},
		{Name: "units/gg.lem.agent.plist", Body: []byte(tmpl.Agent)},
		{Name: "units/gg.lem.tmux.plist", Body: []byte(tmpl.Tmux)},
		{Name: "units/tmux.conf", Body: []byte(tmpl.Conf)},
	})
}

// The compiled half of the darwin gate (review macos-installer-1, N1):
// while release.DarwinReleased is false, lem-release manifest lists a
// darwin tarball only from a test-key build (its lem pins test key A), and
// lem-release verify, the gate before publication, refuses any manifest
// that lists one, though correctly signed and hashed.
func TestDarwinGate(t *testing.T) {
	if release.DarwinReleased {
		t.Skip("ADR-0008 phase 3: darwin tarballs are released")
	}
	units := t.TempDir()
	lt, dt := releasetest.DefaultTemplates(), releasetest.DarwinTemplates()
	for n, b := range map[string]string{"lem-agent.service": lt.Agent, "lem-tmux.service": lt.Tmux, "tmux.conf": lt.Conf,
		"gg.lem.agent.plist": dt.Agent, "gg.lem.tmux.plist": dt.Tmux} {
		write(t, units, n, []byte(b))
	}
	formats := filepath.Join(t.TempDir(), "formats")
	write(t, filepath.Dir(formats), "formats", []byte("format enrollment 1\n"))
	build := func(darwinPin string) error {
		dir := t.TempDir()
		for _, arch := range []string{"amd64", "arm64"} {
			write(t, dir, "lem_0.1.0_linux_"+arch+".tar.gz", agentTarball(arch, "k"))
		}
		write(t, dir, "lem_0.1.0_darwin_arm64.tar.gz", darwinTarball(darwinPin))
		return manifest([]string{"-version", "0.1.0", "-commit", strings.Repeat("cd", 20), "-date", "2026-11-29",
			"-formats", formats, "-units", units, "-dir", dir, "-o", filepath.Join(dir, release.ManifestName),
			"lem_0.1.0_linux_arm64.tar.gz", "lem_0.1.0_linux_amd64.tar.gz", "lem_0.1.0_darwin_arm64.tar.gz"})
	}
	if err := build(testKeyA); err != nil {
		t.Fatalf("a test-key build's darwin tarball: %v", err)
	}
	if err := build("RWSBJILnz6UDcj8ZqiBUzX1JgDFI59AHuQnVJtfgTnoc5Mr1S1xFSzQA"); !errors.Is(err, ErrDarwinGate) {
		t.Fatalf("a release build's darwin tarball in a manifest: %v", err)
	}

	// verify: a release otherwise good and signed, plus a darwin tarball.
	k := releasetest.NewKey()
	d := signedDir(t, k, k.Public())
	var out bytes.Buffer
	if err := verify([]string{"-pub", pubFile(t, k), d}, &out); err != nil {
		t.Fatalf("the release without it: %v", err)
	}
	v, _ := release.ParseVersion("0.1.0")
	b, _ := os.ReadFile(filepath.Join(d, release.ManifestName))
	m, err := release.ParseManifest(b)
	if err != nil {
		t.Fatal(err)
	}
	write(t, d, "lem_0.1.0_darwin_arm64.tar.gz", darwinTarball(k.Public()))
	f, err := hashFile(filepath.Join(d, "lem_0.1.0_darwin_arm64.tar.gz"))
	if err != nil {
		t.Fatal(err)
	}
	m.Files = append(m.Files, f)
	slices.SortFunc(m.Files, func(a, b release.File) int { return strings.Compare(a.Name, b.Name) })
	if b, err = m.Encode(); err != nil {
		t.Fatal(err)
	}
	write(t, d, release.ManifestName, b)
	write(t, d, release.SignatureName, k.Sign(b, release.ManifestComment(v)))
	if err := verify([]string{"-pub", pubFile(t, k), d}, &out); !errors.Is(err, ErrDarwinGate) {
		t.Fatalf("verify of a manifest listing a darwin tarball: %v", err)
	}
}

// V2 (review macos-installer-1): the install.sh half of the gate has a
// compiled owner as well. Before ADR-0008 phase 3, lem-release verify
// refuses a release whose install.sh lacks the macos_builds=no line that
// stops a Mac at once (one that says yes, or none), though it is correctly
// signed and pins the right key.
func TestDarwinGateInstallScript(t *testing.T) {
	if release.DarwinReleased {
		t.Skip("ADR-0008 phase 3: install.sh accepts a Mac")
	}
	k := releasetest.NewKey()
	pin := k.Public()
	var out bytes.Buffer
	if err := verify([]string{"-pub", pubFile(t, k), signedDirScript(t, k, pin, pin, installScript(pin, "no"))}, &out); err != nil {
		t.Fatalf("macos_builds=no: %v", err)
	}
	for name, script := range map[string]string{
		"macos_builds=yes": installScript(pin, "yes"),
		"no such line":     "#!/bin/sh\nmain() {\n\trelease_key='" + pin + "'\n}\nmain \"$@\"\n",
		"not indented":     strings.Replace(installScript(pin, "no"), "\tmacos_builds=no", "macos_builds=no", 1),
		// S1 (review macos-phase2-1): the no line, then a yes.
		"no, then yes":    strings.Replace(installScript(pin, "no"), "\tmacos_builds=no\n", "\tmacos_builds=no\n\tmacos_builds=yes\n", 1),
		"no, then a ${=}": strings.Replace(installScript(pin, "no"), "\tmacos_builds=no\n", "\tmacos_builds=no\n\t: ${macos_builds=yes}\n", 1),
		"no twice":        strings.Replace(installScript(pin, "no"), "\tmacos_builds=no\n", "\tmacos_builds=no\n\tmacos_builds=no\n", 1),
	} {
		err := verify([]string{"-pub", pubFile(t, k), signedDirScript(t, k, pin, pin, script)}, &out)
		if !errors.Is(err, ErrDarwinGate) {
			t.Errorf("verify of an install.sh with %s: %v", name, err)
		}
	}
}

// V3 (review macos-installer-1): the gate's two owners, package.sh's
// DARWIN_IN_RELEASE and the compiled release.DarwinReleased, agree, so
// that phase 3 flips both in one reviewed change and neither alone.
func TestDarwinGateOwnersAgree(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "scripts", "release", "package.sh"))
	if err != nil {
		t.Fatal(err)
	}
	// Every assignment, indented, exported or readonly too (review
	// macos-phase2-1, N5), not only the one in column 0.
	assign := regexp.MustCompile(`^\s*((export|readonly|local|declare)\s+)?DARWIN_IN_RELEASE=`)
	var got []string
	for _, l := range strings.Split(string(b), "\n") {
		if assign.MatchString(l) {
			got = append(got, l)
		}
	}
	want := "DARWIN_IN_RELEASE=0"
	if release.DarwinReleased {
		want = "DARWIN_IN_RELEASE=1"
	}
	if len(got) != 1 || got[0] != want {
		t.Fatalf("package.sh sets %q; release.DarwinReleased is %v, so it must set exactly %q", got, release.DarwinReleased, want)
	}
}
