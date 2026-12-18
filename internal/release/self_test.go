// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package release_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/release"
	"github.com/lem-app/lem/internal/release/releasetest"
)

func TestVersionIn(t *testing.T) {
	commit := strings.Repeat("c", 40)
	k, other := releasetest.NewKey(), releasetest.NewKey()
	ks := releasetest.KeySet(k)
	manifest := func(v, c string) []byte {
		return []byte("lem-release v3\nversion " + v + "\ncommit " + c + "\ndate 2026-12-18\nformat state 1\n" +
			"file " + strings.Repeat("0", 64) + " 1 lem_" + v + "_linux_amd64.tar.gz\n")
	}
	dir := func(m, sig []byte) string {
		d := t.TempDir()
		if m != nil {
			if err := os.WriteFile(filepath.Join(d, release.ManifestName), m, 0o644); err != nil {
				t.Fatal(err)
			}
		}
		if sig != nil {
			if err := os.WriteFile(filepath.Join(d, release.SignatureName), sig, 0o644); err != nil {
				t.Fatal(err)
			}
		}
		return d
	}
	signed := func(v, c string, by *releasetest.Key, tc string) string {
		m := manifest(v, c)
		if tc == "" {
			tc = "lem-release v3 " + v
		}
		return dir(m, by.Sign(m, tc))
	}
	ok := signed("0.2.1", commit, k, "")
	if v, found := release.VersionIn(ks, ok, commit); !found || v.String() != "0.2.1" {
		t.Fatalf("a signed manifest of this commit: %v %v", v, found)
	}
	// The candidate's bytes beside the stable manifest read as the stable release, and the other way round.
	if v, found := release.VersionIn(ks, signed("0.2.1-rc.1", commit, k, ""), commit); !found || v.String() != "0.2.1-rc.1" {
		t.Fatalf("a candidate's manifest: %v %v", v, found)
	}
	for name, d := range map[string]string{
		"no manifest":               dir(nil, nil),
		"no signature":              dir(manifest("0.2.1", commit), nil),
		"another commit's manifest": signed("0.2.1", strings.Repeat("d", 40), k, ""),
		"signed by another key":     signed("0.2.1", commit, other, ""),
		"another version's comment": signed("0.2.1", commit, k, "lem-release v3 0.4.0"),
	} {
		if v, found := release.VersionIn(ks, d, commit); found {
			t.Errorf("%s: read version %v", name, v)
		}
	}
	for _, c := range []string{"", "unknown", "dev", strings.Repeat("c", 39)} {
		if _, found := release.VersionIn(ks, ok, c); found {
			t.Errorf("binary commit %q: a version was read", c)
		}
	}
	if _, found := release.VersionIn(release.KeySet{}, ok, commit); found {
		t.Error("a build pinning no key read a version")
	}
}
