// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/release"
	"github.com/lem-app/lem/internal/release/releasetest"
)

func TestVerifyRelease(t *testing.T) {
	commit := strings.Repeat("c", 40)
	k, other := releasetest.NewKey(), releasetest.NewKey()
	manifest := []byte("lem-release v3\nversion 0.3.1\ncommit " + commit + "\ndate 2026-12-26\nformat state 1\n" +
		"file " + strings.Repeat("0", 64) + " 1 lem_0.3.1_linux_amd64.tar.gz\n")
	const comment = "lem-release v3 0.3.1"
	verify := func(manifest, sig []byte) (int, string, string) {
		dir := t.TempDir()
		for name, b := range map[string][]byte{release.ManifestName: manifest, release.SignatureName: sig} {
			if b == nil {
				continue
			}
			if err := os.WriteFile(filepath.Join(dir, name), b, 0o644); err != nil {
				t.Fatal(err)
			}
		}
		var out, errs bytes.Buffer
		code := verifyRelease(releasetest.KeySet(k), []string{dir}, &out, &errs)
		return code, out.String(), errs.String()
	}
	if code, out, errs := verify(manifest, k.Sign(manifest, comment)); code != 0 || out != "0.3.1 "+commit+"\n" {
		t.Fatalf("a signed release: %d %q %q", code, out, errs)
	}
	for name, c := range map[string]struct{ manifest, sig []byte }{
		"no signature":              {manifest, nil},
		"signed by another key":     {manifest, other.Sign(manifest, comment)},
		"changed after signing":     {bytes.Replace(manifest, []byte("0.3.1"), []byte("0.3.2"), 1), k.Sign(manifest, comment)},
		"another version's comment": {manifest, k.Sign(manifest, "lem-release v3 0.3.2")},
	} {
		if code, out, errs := verify(c.manifest, c.sig); code == 0 || out != "" || errs == "" {
			t.Errorf("%s: %d %q %q", name, code, out, errs)
		}
	}
}
