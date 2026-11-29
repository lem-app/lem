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
	"crypto/sha256"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/release"
	"github.com/lem-app/lem/internal/release/releasetest"
)

// The licence naming function is frozen with the allowlist (review
// installer-core-1, A5): these names are what every v0.1.0 updater
// accepts, so a change here is a change of the frozen contract.
func TestLicenseNameIsFrozen(t *testing.T) {
	long := "github.com/x/" + strings.Repeat("y", 100)
	for in, want := range map[string]string{
		"go":                         "go",
		"golang.org/x/crypto":        "golang.org_x_crypto",
		"github.com/BurntSushi/toml": "github.com_burntsushi_toml",
		"github.com/pion/webrtc/v4":  "github.com_pion_webrtc_v4",
		"gopkg.in/yaml.v3":           "gopkg.in_yaml.v3",
		"github.com/a/b~c+d":         "github.com_a_b-c-d",
		"modernc.org/sqlite":         "modernc.org_sqlite",
		long:                         "github.com_x_" + strings.Repeat("y", 100),
	} {
		got, err := release.LicenseName(in)
		if err != nil || got != want {
			t.Errorf("LicenseName(%q) = %q, %v; want %q", in, got, err, want)
			continue
		}
		if !release.Allowed("licenses/" + got) {
			t.Errorf("licenses/%s is not on the archive allowlist", got)
		}
	}
	for _, bad := range []string{"", "_leading", "-x", ".hidden", "github.com/" + strings.Repeat("z", 130), "a\nb"} {
		if got, err := release.LicenseName(bad); !errors.Is(err, release.ErrLicenseName) {
			t.Errorf("LicenseName(%q) = %q, %v; want a refusal", bad, got, err)
		}
	}
}

// The pipeline writes manifests only through Encode, which refuses what
// the v1 parser would refuse (a name off the grammar, a duplicate).
func TestManifestEncode(t *testing.T) {
	v, _ := release.ParseVersion("0.1.0")
	m := &release.Manifest{
		Version: v, Commit: strings.Repeat("0a", 20), Date: "2026-11-29",
		Formats: []release.Format{{Kind: "enrollment", Schema: 1}, {Kind: "install", Schema: 1}, {Kind: "state", Schema: 1}},
		Files: []release.File{
			{Name: "install.sh", Size: 3, SHA256: sha256.Sum256([]byte("abc"))},
			{Name: "lem_0.1.0_linux_amd64.tar.gz", Size: 1, SHA256: sha256.Sum256([]byte("x"))},
		},
	}
	b, err := m.Encode()
	if err != nil {
		t.Fatal(err)
	}
	want := "lem-release v1\nversion 0.1.0\ncommit " + strings.Repeat("0a", 20) + "\ndate 2026-11-29\n" +
		"format enrollment 1\nformat install 1\nformat state 1\n" +
		"file ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad 3 install.sh\n" +
		"file 2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881 1 lem_0.1.0_linux_amd64.tar.gz\n"
	if string(b) != want {
		t.Fatalf("encoded:\n%s\nwant:\n%s", b, want)
	}
	for name, mut := range map[string]func(*release.Manifest){
		"upper-case name": func(m *release.Manifest) { m.Files[0].Name = "Install.sh" },
		"duplicate name":  func(m *release.Manifest) { m.Files[1].Name = m.Files[0].Name },
		"no files":        func(m *release.Manifest) { m.Files = nil },
		"bad date":        func(m *release.Manifest) { m.Date = "29.11.2026" },
		"bad kind":        func(m *release.Manifest) { m.Formats[0].Kind = "Enroll" },
	} {
		c := *m
		c.Files = append([]release.File(nil), m.Files...)
		c.Formats = append([]release.Format(nil), m.Formats...)
		mut(&c)
		if _, err := c.Encode(); !errors.Is(err, release.ErrManifest) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// The verification job and release-publish.sh: a detached signature is
// accepted only from a pinned key, prehashed, with both signatures intact.
func TestVerifyDetached(t *testing.T) {
	k, other := releasetest.NewKey(), releasetest.NewKey()
	ks := releasetest.KeySet(k)
	msg := []byte("#!/bin/sh\nmain() { :; }\nmain \"$@\"\n")
	tc, id, err := release.VerifyDetached(ks, msg, k.Sign(msg, "lem install.sh v1 0.1.0"))
	if err != nil || tc != "lem install.sh v1 0.1.0" || id != k.IDString() {
		t.Fatalf("good: %q %q %v", tc, id, err)
	}
	if _, _, err := release.VerifyDetached(ks, msg, other.Sign(msg, "x")); !errors.Is(err, release.ErrUnknownKey) {
		t.Errorf("other key: %v", err)
	}
	if _, _, err := release.VerifyDetached(ks, append(msg, ' '), k.Sign(msg, "x")); !errors.Is(err, release.ErrBadSignature) {
		t.Errorf("altered: %v", err)
	}
	if _, _, err := release.VerifyDetached(ks, msg, k.SignLegacy(msg, "x")); !errors.Is(err, release.ErrLegacySignature) {
		t.Errorf("legacy: %v", err)
	}
	if _, _, err := release.VerifyDetached(release.KeySet{}, msg, k.Sign(msg, "x")); !errors.Is(err, release.ErrNoKeys) {
		t.Errorf("no keys: %v", err)
	}
	v, _ := release.ParseVersion("1.2.3-rc.4")
	if release.InstallScriptComment(v) != "lem install.sh v1 1.2.3-rc.4" || release.ManifestComment(v) != "lem-release v1 1.2.3-rc.4" {
		t.Error("trusted comments")
	}
}

func TestInstallScriptKey(t *testing.T) {
	k := releasetest.NewKey()
	for name, c := range map[string]struct {
		script, want string
		ok           bool
	}{
		"empty key":      {"main() {\n\trelease_key=''\n}\n", "", true},
		"a key":          {"main() {\n\trelease_key='" + k.Public() + "'\n}\n", k.Public(), true},
		"two lines":      {"\trelease_key=''\n\trelease_key=''\n", "", false},
		"none":           {"release_key=''\n", "", false},
		"not a key":      {"\trelease_key='AAAA'\n", "", false},
		"double quoted":  {"\trelease_key=\"" + k.Public() + "\"\n", "", false},
		"trailing words": {"\trelease_key='' # x\n", "", false},
	} {
		got, err := release.InstallScriptKey([]byte(c.script))
		if c.ok != (err == nil) || got != c.want {
			t.Errorf("%s: %q, %v", name, got, err)
		}
	}
}

// install.sh pins exactly the production key set (ADR-0005 §5.1: "K is
// pinned in internal/release/keys.go and install.sh"): both empty before
// the key ceremony, the same single key after it. The release build checks
// the same on the binary it ships.
func TestInstallScriptPinsTheProductionKey(t *testing.T) {
	script, err := os.ReadFile("../../install.sh")
	if err != nil {
		t.Fatal(err)
	}
	key, err := release.InstallScriptKey(script)
	if err != nil {
		t.Fatal(err)
	}
	if release.TestKeysBuild() {
		t.Skip("a test-key build pins test keys; install.sh pins the production key")
	}
	pinned := release.Pinned()
	switch ids := pinned.IDs(); {
	case len(ids) == 0 && key == "":
	case len(ids) == 1 && key != "":
		ks, err := release.NewKeySet(key)
		if err != nil || !ks.Equal(pinned) {
			t.Fatalf("install.sh pins %s, the binary %v", key, ids)
		}
	default:
		t.Fatalf("install.sh pins %q, the binary pins %v: they must be the same single key", key, ids)
	}
}
