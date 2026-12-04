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

package release_test

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/release"
	. "github.com/lem-app/lem/internal/release/releasetest"
)

// ADR-0008 §4.4: the darwin tarball's name, darwin/arm64 only.
func TestTarballNameFor(t *testing.T) {
	v, _ := release.ParseVersion("0.2.0")
	for _, c := range []struct{ goos, arch, want string }{
		{"linux", "amd64", "lem_0.2.0_linux_amd64.tar.gz"},
		{"linux", "arm64", "lem_0.2.0_linux_arm64.tar.gz"},
		{"darwin", "arm64", "lem_0.2.0_darwin_arm64.tar.gz"},
	} {
		if got, err := release.TarballNameFor(v, c.goos, c.arch); err != nil || got != c.want {
			t.Errorf("%s/%s: %q %v", c.goos, c.arch, got, err)
		}
	}
	for _, c := range [][2]string{{"darwin", "amd64"}, {"linux", "riscv64"}, {"windows", "amd64"}, {"freebsd", "arm64"}} {
		if _, err := release.TarballNameFor(v, c[0], c[1]); !errors.Is(err, release.ErrUnsupportedArch) {
			t.Errorf("%s/%s: %v", c[0], c[1], err)
		}
	}
	// A Linux name is exactly TarballName's.
	a, _ := release.TarballName(v, "arm64")
	b, _ := release.TarballNameFor(v, "linux", "arm64")
	if a != b {
		t.Fatalf("%s != %s", a, b)
	}
}

// A manifest listing a darwin tarball: the Linux selection never sees it,
// and the darwin selection finds only it.
func TestTarballForDarwin(t *testing.T) {
	m := strings.Replace(goodManifest, "lem_0.1.0_linux_amd64.tar.gz\n",
		"lem_0.1.0_darwin_arm64.tar.gz\nfile 1111111111111111111111111111111111111111111111111111111111111111 2 lem_0.1.0_linux_amd64.tar.gz\n", 1)
	k := NewKey()
	r, err := release.Verify(KeySet(k), []byte(m), k.Sign([]byte(m), "lem-release v2 0.1.0"))
	if err != nil {
		t.Fatal(err)
	}
	if f, err := r.Tarball("amd64"); err != nil || f.Name != "lem_0.1.0_linux_amd64.tar.gz" || f.Size != 2 {
		t.Fatalf("linux/amd64: %v %v", f, err)
	}
	if f, err := r.TarballFor("darwin", "arm64"); err != nil || f.Name != "lem_0.1.0_darwin_arm64.tar.gz" || f.Size != 1 {
		t.Fatalf("darwin/arm64: %v %v", f, err)
	}
	if _, err := r.Tarball("arm64"); !errors.Is(err, release.ErrNoTarball) {
		t.Fatalf("linux/arm64: %v", err)
	}
}

func darwinBase() []TarEntry {
	return []TarEntry{
		{Name: "lem", Body: MachO(0, "lem")},
		{Name: "units/gg.lem.engine.plist", Body: []byte("<plist/>")},
		{Name: "units/gg.lem.tmux.plist", Body: []byte("<plist/>")},
		{Name: "units/tmux.conf", Body: []byte("set -g x\n")},
	}
}

func openDarwin(t *testing.T, tgz []byte) (*release.Archive, error) {
	t.Helper()
	p := filepath.Join(t.TempDir(), "a.tar.gz")
	if err := os.WriteFile(p, tgz, 0o600); err != nil {
		t.Fatal(err)
	}
	f, err := os.Open(p)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { f.Close() })
	return release.OpenArchiveFor(f, "darwin", "arm64")
}

// The darwin allowlist (ADR-0008 §4.4): the two plists in place of the
// two systemd units, a Mach-O arm64 executable in place of an ELF one; the
// Linux set is untouched by it, both ways.
func TestDarwinArchive(t *testing.T) {
	good := append(darwinBase(), TarEntry{Name: "LICENSE", Body: []byte("x")}, TarEntry{Name: "licenses/go", Body: []byte("x")},
		TarEntry{Name: "SOURCE", Body: []byte("x")}, TarEntry{Name: "THIRD_PARTY_NOTICES.md", Body: []byte("x")})
	a, err := openDarwin(t, Tarball(good))
	if err != nil {
		t.Fatal(err)
	}
	if len(a.Entries) != len(good) || a.Entries[0].Mode != 0o755 {
		t.Fatalf("%+v", a.Entries)
	}
	cases := map[string][]TarEntry{
		"a systemd unit":        append(darwinBase(), TarEntry{Name: "units/lem-engine.service", Body: []byte("x")}),
		"an unknown plist":      append(darwinBase(), TarEntry{Name: "units/gg.lem.other.plist", Body: []byte("x")}),
		"an ELF binary":         append([]TarEntry{{Name: "lem", Body: ELF("arm64", "lem")}}, darwinBase()[1:]...),
		"an x86_64 Mach-O":      append([]TarEntry{{Name: "lem", Body: MachO(0x01000007, "lem")}}, darwinBase()[1:]...),
		"no engine plist":       {darwinBase()[0], darwinBase()[2], darwinBase()[3]},
		"no tmux plist":         {darwinBase()[0], darwinBase()[1], darwinBase()[3]},
		"a symlink":             append(darwinBase(), TarEntry{Name: "LICENSE", Type: '2', Linkname: "/etc/passwd"}),
		"a path outside units/": append(darwinBase(), TarEntry{Name: "gg.lem.engine.plist", Body: []byte("x")}),
		"a Mach-O object (not exec)": append([]TarEntry{{Name: "lem", Body: func() []byte {
			b := MachO(0, "lem")
			b[12] = 1 // MH_OBJECT
			return b
		}()}}, darwinBase()[1:]...),
	}
	for name, entries := range cases {
		if _, err := openDarwin(t, Tarball(entries)); !errors.Is(err, release.ErrArchive) {
			t.Errorf("%s: %v", name, err)
		}
	}
	// The Linux check refuses the darwin tarball (no units, not ELF).
	p := filepath.Join(t.TempDir(), "d.tar.gz")
	_ = os.WriteFile(p, Tarball(good), 0o600)
	f, _ := os.Open(p)
	defer f.Close()
	if _, err := release.OpenArchive(f, "arm64"); !errors.Is(err, release.ErrArchive) {
		t.Fatalf("linux check of a darwin tarball: %v", err)
	}
	for _, n := range []string{"units/gg.lem.engine.plist", "units/gg.lem.tmux.plist"} {
		if release.Allowed(n) || !release.AllowedFor("darwin", n) {
			t.Errorf("%s: linux %v, darwin %v", n, release.Allowed(n), release.AllowedFor("darwin", n))
		}
	}
	for _, n := range []string{"units/lem-engine.service", "units/lem-tmux.service"} {
		if !release.Allowed(n) || release.AllowedFor("darwin", n) {
			t.Errorf("%s: linux %v, darwin %v", n, release.Allowed(n), release.AllowedFor("darwin", n))
		}
	}
	if release.AllowedFor("windows", "lem") {
		t.Error("an allowlist for windows")
	}
}
