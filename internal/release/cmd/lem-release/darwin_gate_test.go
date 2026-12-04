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

// darwinTarball is a darwin/arm64 engine tarball whose lem holds marker.
func darwinTarball(marker string) []byte {
	tmpl := releasetest.DarwinTemplates()
	return releasetest.Tarball([]releasetest.TarEntry{
		{Name: "lem", Body: releasetest.MachO(0, "\x00pinnedKeys\x00"+marker+"\x00")},
		{Name: "units/gg.lem.engine.plist", Body: []byte(tmpl.Engine)},
		{Name: "units/gg.lem.tmux.plist", Body: []byte(tmpl.Tmux)},
		{Name: "units/tmux.conf", Body: []byte(tmpl.Conf)},
	})
}

// The gate's tests call verifyGate and manifestGate with the state they
// test, both states now, so that the flip of DarwinReleased is one reviewed
// change whose behaviour already has tests. TestDarwinGateCLI ties the
// commands as main runs them to the constant.

// TestDarwinGateCLI (review macos-phase3-1, S1): `lem-release verify` and
// `lem-release manifest`, as main runs them, use DarwinReleased and nothing
// else. A release with the darwin tarball (and install.sh saying yes)
// verifies exactly when the constant says released; one without it (and
// install.sh saying no) exactly when it does not; a release build's darwin
// tarball goes into a manifest exactly when it says released.
func TestDarwinGateCLI(t *testing.T) {
	k := releasetest.NewKey()
	pin := k.Public()
	var out bytes.Buffer
	open := signedDirScript(t, k, pin, pin, installScript(pin, "yes"))
	withDarwin(t, k, open, pin)
	closed := signedDirScript(t, k, pin, pin, installScript(pin, "no"))
	if err := run([]string{"verify", "-pub", pubFile(t, k), open}, &out); (err == nil) != DarwinReleased {
		t.Errorf("lem-release verify of a release with the darwin tarball: %v, DarwinReleased %v", err, DarwinReleased)
	}
	if err := run([]string{"verify", "-pub", pubFile(t, k), closed}, &out); (err == nil) == DarwinReleased {
		t.Errorf("lem-release verify of a release without the darwin tarball: %v, DarwinReleased %v", err, DarwinReleased)
	}
	units := t.TempDir()
	lt, dt := releasetest.DefaultTemplates(), releasetest.DarwinTemplates()
	for n, b := range map[string]string{"lem-engine.service": lt.Engine, "lem-tmux.service": lt.Tmux, "tmux.conf": lt.Conf,
		"gg.lem.engine.plist": dt.Engine, "gg.lem.tmux.plist": dt.Tmux} {
		write(t, units, n, []byte(b))
	}
	formats := filepath.Join(t.TempDir(), "formats")
	write(t, filepath.Dir(formats), "formats", []byte("format enrollment 1\n"))
	dir := t.TempDir()
	for _, arch := range []string{"amd64", "arm64"} {
		write(t, dir, "lem_0.1.0_linux_"+arch+".tar.gz", engineTarball(arch, pin))
	}
	write(t, dir, "lem_0.1.0_darwin_arm64.tar.gz", darwinTarball(pin))
	err := run([]string{"manifest", "-version", "0.1.0", "-commit", strings.Repeat("cd", 20), "-date", "2026-11-29",
		"-formats", formats, "-units", units, "-dir", dir, "-o", filepath.Join(dir, release.ManifestName),
		"lem_0.1.0_linux_arm64.tar.gz", "lem_0.1.0_linux_amd64.tar.gz", "lem_0.1.0_darwin_arm64.tar.gz"}, &out)
	if (err == nil) != DarwinReleased {
		t.Errorf("lem-release manifest with a release build's darwin tarball: %v, DarwinReleased %v", err, DarwinReleased)
	}
}

// withDarwin adds a darwin tarball whose lem pins pin to the signed
// release in d, and signs the manifest again with k.
func withDarwin(t *testing.T, k *releasetest.Key, d, pin string) {
	t.Helper()
	withFile(t, k, d, "lem_0.1.0_darwin_arm64.tar.gz", darwinTarball(pin))
}

// withFile adds the file name (body) to the signed release in d, listed in
// its manifest, and signs the manifest again with k.
func withFile(t *testing.T, k *releasetest.Key, d, name string, body []byte) {
	t.Helper()
	v, _ := release.ParseVersion("0.1.0")
	b, err := os.ReadFile(filepath.Join(d, release.ManifestName))
	if err != nil {
		t.Fatal(err)
	}
	m, err := release.ParseManifest(b)
	if err != nil {
		t.Fatal(err)
	}
	write(t, d, name, body)
	f, err := hashFile(filepath.Join(d, name))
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
}

// N1 (review macos-phase3-1): verify refuses a manifest listing any file
// outside a release's closed set, in both gate states, though it is signed
// and hashed; the control-plane tarball is the one optional member.
func TestVerifyClosedSet(t *testing.T) {
	for _, released := range []bool{false, true} {
		k := releasetest.NewKey()
		pin := k.Public()
		macos := map[bool]string{false: "no", true: "yes"}[released]
		dir := func() string {
			d := signedDirScript(t, k, pin, pin, installScript(pin, macos))
			if released {
				withDarwin(t, k, d, pin)
			}
			return d
		}
		var out bytes.Buffer
		d := dir()
		withFile(t, k, d, "lem-control_0.1.0_linux_amd64.tar.gz", []byte("control plane"))
		if err := verifyGate(released, []string{"-pub", pubFile(t, k), d}, &out); err != nil {
			t.Fatalf("released=%v: with the control-plane tarball: %v", released, err)
		}
		for _, name := range []string{"lem_0.1.0_darwin_arm64.tgz", "lem_0.2.0_darwin_arm64.tar.gz", "lem_0.1.0_linux_riscv64.tar.gz",
			"lem-control_0.1.0_linux_arm64.tar.gz", "lem-0.2.0-src.tar.gz", "notes.txt"} {
			d := dir()
			withFile(t, k, d, name, []byte("extra"))
			if err := verifyGate(released, []string{"-pub", pubFile(t, k), d}, &out); !errors.Is(err, ErrUnexpectedFile) {
				t.Errorf("released=%v: a manifest also listing %s: %v", released, name, err)
			}
		}
	}
}

// The compiled half of the darwin gate, closed (review macos-installer-1,
// N1): lem-release manifest lists a darwin tarball only from a test-key
// build (its lem pins test key A), and lem-release verify, the gate before
// publication, refuses any manifest that lists one, though correctly signed
// and hashed.
func TestDarwinGate(t *testing.T) {
	released := false
	units := t.TempDir()
	lt, dt := releasetest.DefaultTemplates(), releasetest.DarwinTemplates()
	for n, b := range map[string]string{"lem-engine.service": lt.Engine, "lem-tmux.service": lt.Tmux, "tmux.conf": lt.Conf,
		"gg.lem.engine.plist": dt.Engine, "gg.lem.tmux.plist": dt.Tmux} {
		write(t, units, n, []byte(b))
	}
	formats := filepath.Join(t.TempDir(), "formats")
	write(t, filepath.Dir(formats), "formats", []byte("format enrollment 1\n"))
	build := func(darwinPin string) error {
		dir := t.TempDir()
		for _, arch := range []string{"amd64", "arm64"} {
			write(t, dir, "lem_0.1.0_linux_"+arch+".tar.gz", engineTarball(arch, "k"))
		}
		write(t, dir, "lem_0.1.0_darwin_arm64.tar.gz", darwinTarball(darwinPin))
		return manifestGate(released, []string{"-version", "0.1.0", "-commit", strings.Repeat("cd", 20), "-date", "2026-11-29",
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
	if err := verifyGate(released, []string{"-pub", pubFile(t, k), d}, &out); err != nil {
		t.Fatalf("the release without it: %v", err)
	}
	withDarwin(t, k, d, k.Public())
	if err := verifyGate(released, []string{"-pub", pubFile(t, k), d}, &out); !errors.Is(err, ErrDarwinGate) {
		t.Fatalf("verify of a manifest listing a darwin tarball: %v", err)
	}
}

// The gate open (ADR-0008 phase 3's flip, tested before it): a release
// verifies with the darwin tarball and an install.sh that says yes; it is
// refused without the tarball (every Mac would be left behind), with a
// darwin lem that does not pin the key, and with an install.sh that still
// says no.
func TestDarwinGateOpen(t *testing.T) {
	released := true
	k := releasetest.NewKey()
	pin := k.Public()
	var out bytes.Buffer
	mk := func(macos string, darwin bool, darwinPin string) string {
		d := signedDirScript(t, k, pin, pin, installScript(pin, macos))
		if darwin {
			withDarwin(t, k, d, darwinPin)
		}
		return d
	}
	if err := verifyGate(released, []string{"-pub", pubFile(t, k), "-list", mk("yes", true, pin)}, &out); err != nil {
		t.Fatalf("a release with the darwin tarball and macos_builds=yes: %v", err)
	}
	if !slices.Contains(strings.Fields(out.String()), "lem_0.1.0_darwin_arm64.tar.gz") {
		t.Fatalf("the darwin tarball is not in the list to publish: %q", out.String())
	}
	for name, c := range map[string]struct {
		dir  string
		want error
	}{
		"no darwin tarball":                  {mk("yes", false, ""), ErrDarwinGate},
		"a darwin lem pinning another key":   {mk("yes", true, "RWSBJILnz6UDcj8ZqiBUzX1JgDFI59AHuQnVJtfgTnoc5Mr1S1xFSzQA"), ErrPins},
		"a darwin lem pinning test key A":    {mk("yes", true, testKeyA+"\x00"+pin), ErrPins},
		"install.sh still says no":           {mk("no", true, pin), ErrDarwinGate},
		"install.sh says no, and no tarball": {mk("no", false, ""), ErrDarwinGate},
	} {
		if err := verifyGate(released, []string{"-pub", pubFile(t, k), c.dir}, &out); !errors.Is(err, c.want) {
			t.Errorf("%s: %v, want %v", name, err, c.want)
		}
	}
}

// V2 (review macos-installer-1), S1 and N7 (review macos-phase2-1): the
// install.sh half of the gate has a compiled owner. lem-release verify
// refuses a release whose install.sh mentions macos_builds anywhere but on
// the one assignment the gate's state wants and the one guard line, in any
// form, though it is correctly signed and pins the right key.
func TestDarwinGateInstallScript(t *testing.T) {
	for _, released := range []bool{false, true} {
		want, other := "no", "yes"
		if released {
			want, other = "yes", "no"
		}
		k := releasetest.NewKey()
		pin := k.Public()
		good := installScript(pin, want)
		// A release otherwise as the gate's state wants it: with the
		// darwin tarball once it is open.
		dir := func(script string) string {
			d := signedDirScript(t, k, pin, pin, script)
			if released {
				withDarwin(t, k, d, pin)
			}
			return d
		}
		var out bytes.Buffer
		if err := verifyGate(released, []string{"-pub", pubFile(t, k), dir(good)}, &out); err != nil {
			t.Fatalf("released=%v, macos_builds=%s: %v", released, want, err)
		}
		set := "\tmacos_builds=" + want + "\n"
		after := func(extra string) string { return strings.Replace(good, set, set+extra+"\n", 1) }
		for name, script := range map[string]string{
			"macos_builds=" + other: installScript(pin, other),
			"no such line":          strings.Replace(good, set, "", 1),
			"not indented":          strings.Replace(good, set, strings.TrimPrefix(set, "\t"), 1),
			"no guard line":         strings.Replace(good, darwinGuardLine+"\n", "", 1),
			"the guard twice":       strings.Replace(good, darwinGuardLine+"\n", darwinGuardLine+"\n"+darwinGuardLine+"\n", 1),
			"another guard":         strings.Replace(good, darwinGuardLine, strings.Replace(darwinGuardLine, "= yes ]", "= "+other+" ] && true", 1), 1),
			// S1 (review macos-phase2-1): the line, then another assignment.
			"then " + other:  after("\tmacos_builds=" + other),
			"then a ${=}":    after("\t: ${macos_builds=" + other + "}"),
			"the line twice": after(strings.TrimSuffix(set, "\n")),
			// N7 (review macos-phase2-1): assignments without "macos_builds=".
			"then +=":     after("\tunset macos_builds; macos_builds+=" + other),
			"then for":    after("\tfor macos_builds in " + other + "; do :; done"),
			"then read":   after("\tread -r macos_builds <<EOF"),
			"then unset":  after("\tunset macos_builds"),
			"then export": after("\texport macos_builds"),
			"a comment":   after("\t# macos_builds is " + other),
		} {
			err := verifyGate(released, []string{"-pub", pubFile(t, k), dir(script)}, &out)
			if !errors.Is(err, ErrDarwinGate) || !strings.Contains(err.Error(), "install.sh must mention macos_builds") {
				t.Errorf("released=%v: verify of an install.sh with %s: %v", released, name, err)
			}
		}
	}
}

// V3 (review macos-installer-1): the gate's three owners agree, so that
// phase 3 flips all of them in one reviewed change and none alone:
// package.sh's DARWIN_IN_RELEASE, the compiled DarwinReleased, and
// the tree's install.sh, whose one macos_builds line is what verify wants
// for that state.
func TestDarwinGateOwnersAgree(t *testing.T) {
	root := filepath.Join("..", "..", "..", "..")
	b, err := os.ReadFile(filepath.Join(root, "scripts", "release", "package.sh"))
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
	if DarwinReleased {
		want = "DARWIN_IN_RELEASE=1"
	}
	if len(got) != 1 || got[0] != want {
		t.Fatalf("package.sh sets %q; DarwinReleased is %v, so it must set exactly %q", got, DarwinReleased, want)
	}
	script, err := os.ReadFile(filepath.Join(root, "install.sh"))
	if err != nil {
		t.Fatal(err)
	}
	if err := darwinScript(script, DarwinReleased); err != nil {
		t.Fatalf("the tree's install.sh: %v", err)
	}
}
