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
	"bytes"
	"encoding/base64"
	"errors"
	"math/big"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/release"
	"github.com/lem-app/lem/internal/release/releasetest"
)

const vectors = "testdata/minisign/"

func read(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(vectors + name)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// pubLine is the key line of a minisign .pub file.
func pubLine(t *testing.T, name string) string {
	t.Helper()
	lines := strings.Split(strings.TrimSpace(string(read(t, name))), "\n")
	return lines[len(lines)-1]
}

func keySet(t *testing.T, names ...string) release.KeySet {
	t.Helper()
	var s []string
	for _, n := range names {
		s = append(s, pubLine(t, n))
	}
	ks, err := release.NewKeySet(s...)
	if err != nil {
		t.Fatal(err)
	}
	return ks
}

// Signatures made by the real minisign 0.11 (testdata/minisign-gen) get the
// verdicts §11.2 names; the Go verifier and the real tool agree.
func TestRealMinisignVectors(t *testing.T) {
	manifest := read(t, "manifest.txt")
	a := keySet(t, "test-a.pub")
	ab := keySet(t, "test-a.pub", "test-b.pub")
	for _, c := range []struct {
		sig  string
		ks   release.KeySet
		want error
	}{
		{"ok.minisig", a, nil},
		{"ok.minisig", ab, nil},
		{"wrong-comment.minisig", a, release.ErrTrustedComment},
		{"other-key.minisig", a, release.ErrUnknownKey},
		{"other-key.minisig", ab, nil},
		{"legacy.minisig", a, release.ErrLegacySignature},
		{"ok.minisig", release.KeySet{}, release.ErrNoKeys},
	} {
		r, err := release.Verify(c.ks, manifest, read(t, c.sig))
		if !errors.Is(err, c.want) || (c.want == nil) != (err == nil) {
			t.Errorf("%s with %v: got %v, want %v", c.sig, c.ks.IDs(), err, c.want)
			continue
		}
		if err == nil && (r.Manifest.Version.String() != "0.1.0" || len(r.Manifest.Files) != 2) {
			t.Errorf("%s: parsed %+v", c.sig, r.Manifest)
		}
	}
	// A release from before v0.1.4 (grammar v1, its trusted comment
	// "lem-release v1"), validly signed: refused as old, so that a v0.1.4 lem
	// never installs a version whose units carry the old names.
	if _, err := release.Verify(a, read(t, "v1-manifest.txt"), read(t, "v1-ok.minisig")); !errors.Is(err, release.ErrManifestOld) {
		t.Errorf("v1 release: got %v, want ErrManifestOld", err)
	}
}

// Grammar v1 still parses (the stored manifests of versions installed
// before v0.1.4 are read for their format lines), and says it is v1; the
// rest of the grammar is the same. Delete after v0.2.
func TestManifestGrammarV1StillParses(t *testing.T) {
	m, err := release.ParseManifest([]byte(strings.Replace(goodManifest, "lem-release v2", "lem-release v1", 1)))
	if err != nil || m.Grammar != 1 || m.Version.String() != "0.1.0" {
		t.Fatalf("v1: %+v, %v", m, err)
	}
	if m, err := release.ParseManifest([]byte(goodManifest)); err != nil || m.Grammar != release.ManifestGrammar {
		t.Fatalf("v2: %+v, %v", m, err)
	}
}

// The Go test signer is byte-for-byte the real minisign (Ed25519 is
// deterministic), so test releases signed in Go are real minisign
// releases, and the secret-key parser reads minisign's format.
func TestGoSignerEqualsRealMinisign(t *testing.T) {
	k, err := releasetest.LoadMinisignKey(vectors + "test-a.key")
	if err != nil {
		t.Fatal(err)
	}
	if k.Public() != pubLine(t, "test-a.pub") || k.IDString() != "2D44DC0FC8A4922B" {
		t.Fatalf("public key %s (%s)", k.Public(), k.IDString())
	}
	manifest := read(t, "manifest.txt")
	if got := k.Sign(manifest, "lem-release v2 0.1.0"); !bytes.Equal(got, read(t, "ok.minisig")) {
		t.Fatalf("Go signer:\n%s\nminisign:\n%s", got, read(t, "ok.minisig"))
	}
	if got := k.SignLegacy(manifest, "lem-release v2 0.1.0"); !bytes.Equal(got, read(t, "legacy.minisig")) {
		t.Fatal("legacy signature differs from minisign's")
	}
}

// R-01: any one byte changed in the manifest or its signature is refused,
// except in the untrusted comment's text, which minisign does not sign.
func TestOneByteChangedIsRefused(t *testing.T) {
	manifest, sig := read(t, "manifest.txt"), read(t, "ok.minisig")
	ks := keySet(t, "test-a.pub")
	for i := range manifest {
		m := bytes.Clone(manifest)
		m[i] ^= 0x01
		if _, err := release.Verify(ks, m, sig); err == nil {
			t.Fatalf("manifest byte %d changed: accepted", i)
		}
	}
	untrusted := bytes.IndexByte(sig, '\n')
	for i := range sig {
		if i >= len("untrusted comment: ") && i < untrusted {
			continue
		}
		s := bytes.Clone(sig)
		s[i] ^= 0x01
		if _, err := release.Verify(ks, manifest, s); err == nil {
			t.Fatalf("signature byte %d changed: accepted", i)
		}
	}
}

// R-02: a forged key ID (key B's signature relabelled as A's), a
// non-canonical S, and signature-file format tampering are refused.
func TestForgedSignaturesAreRefused(t *testing.T) {
	manifest := read(t, "manifest.txt")
	ks := keySet(t, "test-a.pub")
	lines := strings.Split(string(read(t, "other-key.minisig")), "\n")
	raw, _ := base64.StdEncoding.DecodeString(lines[1])
	aRaw, _ := base64.StdEncoding.DecodeString(pubLine(t, "test-a.pub"))
	copy(raw[2:10], aRaw[2:10])
	lines[1] = base64.StdEncoding.EncodeToString(raw)
	if _, err := release.Verify(ks, manifest, []byte(strings.Join(lines, "\n"))); !errors.Is(err, release.ErrBadSignature) {
		t.Fatalf("forged key ID: %v", err)
	}

	// S + L encodes the same scalar non-canonically.
	ok := strings.Split(string(read(t, "ok.minisig")), "\n")
	raw, _ = base64.StdEncoding.DecodeString(ok[1])
	s := new(big.Int).SetBytes(reverse(raw[42:74]))
	l, _ := new(big.Int).SetString("7237005577332262213973186563042994240857116359379907606001950938285454250989", 10)
	s.Add(s, l)
	copy(raw[42:74], reverse(s.FillBytes(make([]byte, 32))))
	ok[1] = base64.StdEncoding.EncodeToString(raw)
	if _, err := release.Verify(ks, manifest, []byte(strings.Join(ok, "\n"))); !errors.Is(err, release.ErrBadSignature) {
		t.Fatalf("non-canonical S: %v", err)
	}

	good := string(read(t, "ok.minisig"))
	for name, s := range map[string]string{
		"CRLF":                strings.ReplaceAll(good, "\n", "\r\n"),
		"no final LF":         strings.TrimSuffix(good, "\n"),
		"fifth line":          good + "x\n",
		"no untrusted prefix": strings.Replace(good, "untrusted comment: ", "comment: ", 1),
		"no trusted prefix":   strings.Replace(good, "trusted comment: ", "trusted: ", 1),
		"empty":               "",
	} {
		if _, err := release.Verify(ks, manifest, []byte(s)); !errors.Is(err, release.ErrSignatureFormat) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func reverse(b []byte) []byte {
	out := make([]byte, len(b))
	for i := range b {
		out[len(b)-1-i] = b[i]
	}
	return out
}

const goodManifest = "lem-release v2\nversion 0.1.0\ncommit 0123456789abcdef0123456789abcdef01234567\ndate 2026-11-28\nformat enrollment 1\nformat state 1\nfile " +
	"0000000000000000000000000000000000000000000000000000000000000000 1 lem_0.1.0_linux_amd64.tar.gz\n"

// R-03: the grammar vectors, each validly signed, are refused by the
// parser; a later manifest version has its own error.
func TestManifestGrammar(t *testing.T) {
	k := releasetest.NewKey()
	ks := releasetest.KeySet(k)
	sign := func(m string) error {
		_, err := release.Verify(ks, []byte(m), k.Sign([]byte(m), "lem-release v2 0.1.0"))
		return err
	}
	if err := sign(goodManifest); err != nil {
		t.Fatalf("good manifest: %v", err)
	}
	file := "file 1111111111111111111111111111111111111111111111111111111111111111 2 lem_0.1.0_linux_arm64.tar.gz\n"
	for name, m := range map[string]string{
		"CR":                  strings.Replace(goodManifest, "\n", "\r\n", 1),
		"trailing space":      strings.Replace(goodManifest, "version 0.1.0\n", "version 0.1.0 \n", 1),
		"double space":        strings.Replace(goodManifest, "format state 1", "format  state 1", 1),
		"tab":                 strings.Replace(goodManifest, "format state 1", "format\tstate 1", 1),
		"no final LF":         strings.TrimSuffix(goodManifest, "\n"),
		"empty line":          strings.Replace(goodManifest, "date 2026-11-28\n", "date 2026-11-28\n\n", 1),
		"duplicate version":   strings.Replace(goodManifest, "version 0.1.0\n", "version 0.1.0\nversion 0.1.0\n", 1),
		"lines out of order":  strings.Replace(goodManifest, "version 0.1.0\ncommit 0123456789abcdef0123456789abcdef01234567\n", "commit 0123456789abcdef0123456789abcdef01234567\nversion 0.1.0\n", 1),
		"unknown line":        goodManifest + "image sha256:abc\n",
		"duplicate kind":      strings.Replace(goodManifest, "format state 1\n", "format state 1\nformat state 2\n", 1),
		"kind not a-z":        strings.Replace(goodManifest, "format state 1", "format State 1", 1),
		"schema 0":            strings.Replace(goodManifest, "format state 1", "format state 0", 1),
		"schema leading 0":    strings.Replace(goodManifest, "format state 1", "format state 01", 1),
		"format after file":   goodManifest + "format install 1\n",
		"duplicate name":      goodManifest + strings.Replace(file, "arm64", "amd64", 1),
		"bad name":            goodManifest + strings.Replace(file, "lem_0.1.0", "Lem_0.1.0", 1),
		"name with slash":     goodManifest + strings.Replace(file, "lem_0.1.0", "../lem_0.1.0", 1),
		"upper-case hash":     goodManifest + strings.Replace(file, "1111", "AAAA", 1),
		"short hash":          goodManifest + strings.Replace(file, "1111", "", 1),
		"size leading zero":   goodManifest + strings.Replace(file, " 2 ", " 02 ", 1),
		"no file line":        strings.Split(goodManifest, "file ")[0],
		"bad commit":          strings.Replace(goodManifest, "commit 0123", "commit 0X23", 1),
		"bad date":            strings.Replace(goodManifest, "2026-11-28", "2026-02-30", 1),
		"version leading 0":   strings.Replace(goodManifest, "version 0.1.0", "version 0.01.0", 1),
		"version with v":      strings.Replace(goodManifest, "version 0.1.0", "version v0.1.0", 1),
		"version beta":        strings.Replace(goodManifest, "version 0.1.0", "version 0.1.0-beta.1", 1),
		"non-ASCII":           strings.Replace(goodManifest, "date", "daté", 1),
		"16 KiB + 1":          goodManifest + strings.Repeat("x", release.MaxManifest+1-len(goodManifest)),
		"header v2 with junk": strings.Replace(goodManifest, "lem-release v2", "lem-release v2x", 1),
	} {
		if err := sign(m); !errors.Is(err, release.ErrManifest) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if err := sign(strings.Replace(goodManifest, "lem-release v2", "lem-release v3", 1)); !errors.Is(err, release.ErrManifestVersion) {
		t.Errorf("v3: %v", err)
	}
	// An open set of format kinds: an unknown one passes (I-15's "one more
	// format kind").
	if err := sign(strings.Replace(goodManifest, "format state 1\n", "format state 1\nformat zebra 7\n", 1)); err != nil {
		t.Errorf("an unknown kind: %v", err)
	}
}

// ADR-0010 §16 item 10: `format statereads 2` is a format line of its own
// kind. ParseManifest is unchanged since v0.1.4 (it is v0.1.4's to v0.1.6's
// parser), so those updaters accept it as an unknown kind and compare only
// `format state` (Schema); Reads takes the larger of the two.
func TestManifestReads(t *testing.T) {
	k := releasetest.NewKey()
	m := strings.Replace(goodManifest, "format state 1\n", "format state 1\nformat statereads 2\n", 1)
	r, err := release.Verify(releasetest.KeySet(k), []byte(m), k.Sign([]byte(m), "lem-release v2 0.1.0"))
	if err != nil {
		t.Fatalf("a statereads line: %v", err)
	}
	if n, ok := r.Manifest.Schema("state"); !ok || n != 1 {
		t.Fatalf("Schema(state) %d %v", n, ok)
	}
	if n, ok := r.Manifest.Reads("state"); !ok || n != 2 {
		t.Fatalf("Reads(state) %d %v", n, ok)
	}
	if n, ok := r.Manifest.Reads("enrollment"); !ok || n != 1 {
		t.Fatalf("Reads(enrollment) %d %v", n, ok)
	}
	if _, ok := r.Manifest.Reads("install"); ok {
		t.Fatal("Reads(install) without a line")
	}
	// A reads line below the declared schema reads no less than it.
	low, err := release.ParseManifest([]byte(strings.Replace(goodManifest, "format state 1\n", "format state 3\nformat statereads 2\n", 1)))
	if err != nil {
		t.Fatal(err)
	}
	if n, _ := low.Reads("state"); n != 3 {
		t.Fatalf("Reads(state) %d, want 3", n)
	}
}

// R-03: nothing is parsed before the signature passes. A malformed
// manifest under a bad signature reports the signature, not the grammar.
func TestSignatureBeforeParse(t *testing.T) {
	k, other := releasetest.NewKey(), releasetest.NewKey()
	bad := "lem-release v2\nnonsense\n"
	_, err := release.Verify(releasetest.KeySet(k), []byte(bad), other.Sign([]byte(bad), "x"))
	if !errors.Is(err, release.ErrUnknownKey) {
		t.Fatalf("got %v", err)
	}
	_, err = release.Verify(releasetest.KeySet(k), []byte(bad), k.Sign([]byte(bad+"x"), "x"))
	if !errors.Is(err, release.ErrBadSignature) {
		t.Fatalf("got %v", err)
	}
}

// R-02: a valid signature whose trusted comment names another version.
func TestTrustedCommentNamesTheVersion(t *testing.T) {
	k := releasetest.NewKey()
	for _, tc := range []string{"lem-release v2 0.1.1", "lem-release v2 0.1.0 ", "lem-release v1 0.1.0", "timestamp:1\tfile:lem-release.txt"} {
		_, err := release.Verify(releasetest.KeySet(k), []byte(goodManifest), k.Sign([]byte(goodManifest), tc))
		if !errors.Is(err, release.ErrTrustedComment) {
			t.Errorf("%q: %v", tc, err)
		}
	}
}

// R-12: a binary pinning {K1} accepts a K1-signed release (the one that
// ships a binary pinning {K3}); the updated binary, pinning {K3}, refuses
// a later K1-signed release.
func TestRotation(t *testing.T) {
	k1, k3 := releasetest.NewKey(), releasetest.NewKey()
	sig := k1.Sign([]byte(goodManifest), "lem-release v2 0.1.0")
	if _, err := release.Verify(releasetest.KeySet(k1), []byte(goodManifest), sig); err != nil {
		t.Fatalf("{K1} refuses a K1 release: %v", err)
	}
	if _, err := release.Verify(releasetest.KeySet(k3), []byte(goodManifest), sig); !errors.Is(err, release.ErrUnknownKey) {
		t.Fatalf("{K3} accepts a K1 release: %v", err)
	}
}

// A key set refuses a duplicate key ID and a key that is not a prime-order
// point.
func TestKeySet(t *testing.T) {
	k := releasetest.NewKey()
	if _, err := release.NewKeySet(k.Public(), k.Public()); err == nil {
		t.Fatal("duplicate key accepted")
	}
	small := base64.StdEncoding.EncodeToString(append([]byte("Ed12345678"), make([]byte, 32)...))
	if _, err := release.NewKeySet(small); err == nil {
		t.Fatal("a small-order key accepted")
	}
	if !releasetest.KeySet(k).Equal(releasetest.KeySet(k)) || releasetest.KeySet(k).Equal(releasetest.KeySet(releasetest.NewKey())) {
		t.Fatal("Equal")
	}
}

// R-11's structural half: the pinned set is an array of literals, so
// -ldflags -X (string variables only) cannot replace it.
func TestPinnedKeysAreNotAString(t *testing.T) {
	if k := reflect.TypeOf(release.PinnedKeyText()).Kind(); k != reflect.Array {
		t.Fatalf("pinnedKeys is a %s", k)
	}
}

func TestVersions(t *testing.T) {
	order := []string{"0.0.1", "0.1.0-rc.1", "0.1.0-rc.2", "0.1.0-rc.10", "0.1.0", "0.1.1", "0.10.0", "1.0.0"}
	for i := range order {
		for j := range order {
			a, _ := release.ParseVersion(order[i])
			b, err := release.ParseVersion(order[j])
			if err != nil {
				t.Fatal(err)
			}
			want := 0
			if i < j {
				want = -1
			} else if i > j {
				want = 1
			}
			if got := a.Compare(b); got != want {
				t.Errorf("%s vs %s: %d", order[i], order[j], got)
			}
		}
		if v, _ := release.ParseVersion(order[i]); v.String() != order[i] || !release.IsVersionDir(order[i]) {
			t.Errorf("%s round trip", order[i])
		}
	}
	for _, bad := range []string{"", "1", "1.2", "v1.2.3", "01.2.3", "1.2.3-rc.0", "1.2.3-beta", "1.2.3+b", "1.2.3-rc.1.2", "1234567890.0.0", "..", "current"} {
		if _, err := release.ParseVersion(bad); err == nil || release.IsVersionDir(bad) {
			t.Errorf("%q accepted", bad)
		}
	}
}

// R-05: no tarball for this architecture, or an unsupported one.
func TestTarballSelection(t *testing.T) {
	k := releasetest.NewKey()
	r, err := release.Verify(releasetest.KeySet(k), []byte(goodManifest), k.Sign([]byte(goodManifest), "lem-release v2 0.1.0"))
	if err != nil {
		t.Fatal(err)
	}
	if f, err := r.Tarball("amd64"); err != nil || f.Name != "lem_0.1.0_linux_amd64.tar.gz" {
		t.Fatalf("amd64: %v %v", f, err)
	}
	if _, err := r.Tarball("arm64"); !errors.Is(err, release.ErrNoTarball) {
		t.Fatalf("arm64: %v", err)
	}
	if _, err := r.Tarball("riscv64"); !errors.Is(err, release.ErrUnsupportedArch) {
		t.Fatalf("riscv64: %v", err)
	}
}

func TestReadDirBounds(t *testing.T) {
	k := releasetest.NewKey()
	dir := t.TempDir()
	b, err := releasetest.Write(dir, k, releasetest.Spec{Version: "0.1.0"})
	if err != nil {
		t.Fatal(err)
	}
	r, err := release.ReadDir(releasetest.KeySet(k), dir)
	if err != nil || !bytes.Equal(r.Raw, b.Manifest) {
		t.Fatalf("%v", err)
	}
	big := append(bytes.Clone(b.Manifest), bytes.Repeat([]byte("x"), release.MaxManifest)...)
	if err := os.WriteFile(filepath.Join(dir, release.ManifestName), big, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := release.ReadDir(releasetest.KeySet(k), dir); err == nil {
		t.Fatal("an oversize manifest was read")
	}
}
