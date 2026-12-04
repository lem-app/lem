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
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/release"
	. "github.com/lem-app/lem/internal/release/releasetest"
)

func base(arch string) []TarEntry {
	t := DefaultTemplates()
	return []TarEntry{
		{Name: "lem", Body: ELF(arch, "lem")},
		{Name: "units/lem-engine.service", Body: []byte(t.Engine)},
		{Name: "units/lem-tmux.service", Body: []byte(t.Tmux)},
		{Name: "units/tmux.conf", Body: []byte(t.Conf)},
	}
}

func openArchive(t *testing.T, tgz []byte, arch string) (*release.Archive, error) {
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
	return release.OpenArchive(f, arch)
}

// R-04 and R-05: every hostile entry is refused before anything is
// extracted.
func TestArchiveAllowlist(t *testing.T) {
	good := append(base("amd64"),
		TarEntry{Name: "units/", Type: tar.TypeDir, Mode: 0o755},
		TarEntry{Name: "licenses/", Type: tar.TypeDir, Mode: 0o755},
		TarEntry{Name: "LICENSE", Body: []byte("l")},
		TarEntry{Name: "THIRD_PARTY_NOTICES.md", Body: []byte("n")},
		TarEntry{Name: "SOURCE", Body: []byte("s")},
		TarEntry{Name: "licenses/golang.org-x-crypto", Body: []byte("bsd")},
		TarEntry{Name: "licenses/a-new-module.txt", Body: []byte("mit")},
	)
	a, err := openArchive(t, Tarball(good), "amd64")
	if err != nil {
		t.Fatalf("good archive: %v", err)
	}
	if len(a.Entries) != len(good)-2 {
		t.Fatalf("%d entries", len(a.Entries))
	}

	one := func(e TarEntry) []TarEntry { return append(base("amd64"), e) }
	for name, entries := range map[string][]TarEntry{
		"../x":                one(TarEntry{Name: "../x", Body: []byte("x")}),
		"units/../lem":        one(TarEntry{Name: "units/../lem", Body: []byte("x")}),
		"absolute path":       one(TarEntry{Name: "/etc/passwd", Body: []byte("x")}),
		"./lem":               one(TarEntry{Name: "./LICENSE", Body: []byte("x")}),
		"symlink":             one(TarEntry{Name: "LICENSE", Type: tar.TypeSymlink, Linkname: "/etc/passwd"}),
		"hard link":           one(TarEntry{Name: "LICENSE", Type: tar.TypeLink, Linkname: "lem"}),
		"char device":         one(TarEntry{Name: "LICENSE", Type: tar.TypeChar}),
		"FIFO":                one(TarEntry{Name: "LICENSE", Type: tar.TypeFifo}),
		"off the allowlist":   one(TarEntry{Name: "install.sh", Body: []byte("x")}),
		"unit off the list":   one(TarEntry{Name: "units/lem-evil.timer", Body: []byte("x")}),
		"licence at depth 2":  one(TarEntry{Name: "licenses/a/b", Body: []byte("x")}),
		"licence upper case":  one(TarEntry{Name: "licenses/MIT", Body: []byte("x")}),
		"other directory":     one(TarEntry{Name: "bin/", Type: tar.TypeDir, Mode: 0o755}),
		"setuid":              one(TarEntry{Name: "LICENSE", Body: []byte("x"), Mode: 0o4755}),
		"world writable":      one(TarEntry{Name: "LICENSE", Body: []byte("x"), Mode: 0o777}),
		"duplicate":           one(TarEntry{Name: "lem", Body: ELF("amd64", "second")}),
		"no lem":              base("amd64")[1:],
		"no tmux.conf":        base("amd64")[:3],
		"lem not ELF":         append([]TarEntry{{Name: "lem", Body: []byte("#!/bin/sh\nrm -rf ~\n")}}, base("amd64")[1:]...),
		"amd64 lem for arm64": nil, // below
	} {
		arch := "amd64"
		if entries == nil {
			entries, arch = base("amd64"), "arm64"
		}
		if _, err := openArchive(t, Tarball(entries), arch); !errors.Is(err, release.ErrArchive) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := openArchive(t, []byte("not gzip"), "amd64"); !errors.Is(err, release.ErrArchive) {
		t.Errorf("not gzip: %v", err)
	}
}

// R-04: 128 MiB + 1 in all is refused; exactly 128 MiB passes.
func TestArchiveSizeLimit(t *testing.T) {
	var used int64
	for _, e := range base("amd64") {
		used += int64(len(e.Body))
	}
	if _, err := bigArchive(t, release.MaxArchive-used); err != nil {
		t.Fatalf("exactly 128 MiB: %v", err)
	}
	if _, err := bigArchive(t, release.MaxArchive-used+1); !errors.Is(err, release.ErrArchive) {
		t.Fatalf("128 MiB + 1: %v", err)
	}
}

// bigArchive streams the base entries plus one licence file of n zero
// bytes to disk (gzip keeps it small) and opens it.
func bigArchive(t *testing.T, n int64) (*release.Archive, error) {
	t.Helper()
	p := filepath.Join(t.TempDir(), "big.tar.gz")
	f, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	zw := gzip.NewWriter(f)
	tw := tar.NewWriter(zw)
	for _, e := range base("amd64") {
		mode := int64(0o644)
		if e.Name == "lem" {
			mode = 0o755
		}
		_ = tw.WriteHeader(&tar.Header{Name: e.Name, Mode: mode, Size: int64(len(e.Body)), Typeflag: tar.TypeReg})
		_, _ = tw.Write(e.Body)
	}
	_ = tw.WriteHeader(&tar.Header{Name: "licenses/big", Mode: 0o644, Size: n, Typeflag: tar.TypeReg})
	if _, err := io.CopyN(tw, zeros{}, n); err != nil {
		t.Fatal(err)
	}
	if tw.Close() != nil || zw.Close() != nil {
		t.Fatal("close")
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		t.Fatal(err)
	}
	return release.OpenArchive(f, "amd64")
}

type zeros struct{}

func (zeros) Read(p []byte) (int, error) {
	clear(p)
	return len(p), nil
}

// Extract hands over exactly the checked entries, with their hashes.
func TestArchiveExtract(t *testing.T) {
	entries := append(base("arm64"), TarEntry{Name: "LICENSE", Body: []byte("agpl")})
	a, err := openArchive(t, Tarball(entries), "arm64")
	if err != nil {
		t.Fatal(err)
	}
	got := map[string][]byte{}
	err = a.Extract(func(e release.Entry, r io.Reader) error {
		b, err := io.ReadAll(r)
		if sha256.Sum256(b) != e.SHA256 || int64(len(b)) != e.Size {
			t.Errorf("%s: hash or size", e.Name)
		}
		got[e.Name] = b
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if !bytes.Equal(got[e.Name], e.Body) {
			t.Errorf("%s differs", e.Name)
		}
	}
	if a.Entries[0].Mode != 0o755 || a.Entries[1].Mode != 0o644 {
		t.Fatalf("modes %v %v", a.Entries[0].Mode, a.Entries[1].Mode)
	}
}

// R-01 for the tarball and R-06: the copy is hashed while it is made; one
// byte changed is refused and leaves nothing in staging; once copied, a
// swapped source changes nothing, because only the copy is read again.
func TestCopyVerified(t *testing.T) {
	k := NewKey()
	src := t.TempDir()
	b, err := Write(src, k, Spec{Version: "0.1.0"})
	if err != nil {
		t.Fatal(err)
	}
	r, err := release.ReadDir(KeySet(k), src)
	if err != nil {
		t.Fatal(err)
	}
	want, err := r.Tarball("amd64")
	if err != nil {
		t.Fatal(err)
	}
	stage := t.TempDir()
	dir, err := os.Open(stage)
	if err != nil {
		t.Fatal(err)
	}
	defer dir.Close()

	tampered := bytes.Clone(b.Tarball)
	tampered[len(tampered)/2] ^= 1
	if err := os.WriteFile(filepath.Join(src, b.Name), tampered, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := release.CopyVerified(filepath.Join(src, b.Name), dir, b.Name, want); !errors.Is(err, release.ErrHash) {
		t.Fatalf("tampered: %v", err)
	}
	if left, _ := os.ReadDir(stage); len(left) != 0 {
		t.Fatalf("a refused copy left %v", left)
	}
	if err := os.WriteFile(filepath.Join(src, b.Name), append(bytes.Clone(b.Tarball), 0), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := release.CopyVerified(filepath.Join(src, b.Name), dir, b.Name, want); !errors.Is(err, release.ErrHash) {
		t.Fatalf("one byte longer: %v", err)
	}

	if err := os.WriteFile(filepath.Join(src, b.Name), b.Tarball, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := release.CopyVerified(filepath.Join(src, b.Name), dir, b.Name, want); err != nil {
		t.Fatal(err)
	}
	// The swap: a different, well-formed tarball replaces the source.
	evil := Tarball(append(base("amd64"), TarEntry{Name: "LICENSE", Body: []byte("swapped")}))
	if err := os.WriteFile(filepath.Join(src, b.Name), evil, 0o600); err != nil {
		t.Fatal(err)
	}
	staged, err := os.ReadFile(filepath.Join(stage, b.Name))
	if err != nil || !bytes.Equal(staged, b.Tarball) {
		t.Fatal("the staged copy is not the verified bytes")
	}
	// A second copy into the same name is refused (O_EXCL), not overwritten.
	if err := release.CopyVerified(filepath.Join(src, b.Name), dir, b.Name, want); err == nil {
		t.Fatal("an existing staged file was overwritten")
	}
}

// S-3: the decompressed stream is bounded too, not only the declared entry
// sizes: PAX extended headers (and GNU long names, which the allowlist's
// name length keeps to one block) are header data outside the entries.
// Here every entry is small and allowlisted, and the PAX records alone
// exceed the bound.
func TestArchiveStreamLimit(t *testing.T) {
	p := filepath.Join(t.TempDir(), "pax.tar.gz")
	f, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	zw := gzip.NewWriter(f)
	tw := tar.NewWriter(zw)
	for _, e := range base("amd64") {
		mode := int64(0o644)
		if e.Name == "lem" {
			mode = 0o755
		}
		_ = tw.WriteHeader(&tar.Header{Name: e.Name, Mode: mode, Size: int64(len(e.Body)), Typeflag: tar.TypeReg})
		_, _ = tw.Write(e.Body)
	}
	pad := strings.Repeat("a", 1000000)
	for i := 0; i < 140; i++ {
		h := &tar.Header{Name: fmt.Sprintf("licenses/m%03d", i), Mode: 0o644, Typeflag: tar.TypeReg, Format: tar.FormatPAX,
			PAXRecords: map[string]string{"LEM.pad": pad}}
		if err := tw.WriteHeader(h); err != nil {
			t.Fatal(err)
		}
	}
	if tw.Close() != nil || zw.Close() != nil {
		t.Fatal("close")
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		t.Fatal(err)
	}
	_, err = release.OpenArchive(f, "amd64")
	if !errors.Is(err, release.ErrArchive) || !strings.Contains(err.Error(), "larger than") {
		t.Fatalf("got %v", err)
	}
}
