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

//go:build !lem_testkeys

package release_test

import (
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/release"
)

// R-11, production build: the build does not call itself a test build, it
// pins exactly the key of the ceremony of 2026-11-29 (lem-release.pub at the
// repository root, its public file of record) and no test key, and so a
// release signed by test key A is refused as signed by an unknown key.
func TestProductionBuildPinsNoTestKey(t *testing.T) {
	if release.TestKeysBuild() {
		t.Fatal("a build without lem_testkeys says it is a test build")
	}
	pinned := release.Pinned()
	for _, id := range pinned.IDs() {
		if id == "2D44DC0FC8A4922B" {
			t.Fatal("the production build pins test key A")
		}
	}
	pub, err := os.ReadFile("../../lem-release.pub")
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimRight(string(pub), "\n"), "\n")
	if len(lines) != 2 {
		t.Fatalf("lem-release.pub has %d lines, not a comment and a key", len(lines))
	}
	file, err := release.NewKeySet(lines[1])
	if err != nil {
		t.Fatalf("lem-release.pub: %v", err)
	}
	if ids := pinned.IDs(); len(ids) != 1 || !file.Equal(pinned) {
		t.Fatalf("the binary pins %v, lem-release.pub holds %v: they must be the same single key", ids, file.IDs())
	}
	if _, err := release.Verify(pinned, read(t, "manifest.txt"), read(t, "ok.minisig")); !errors.Is(err, release.ErrUnknownKey) {
		t.Fatalf("the production build and a test-key release: %v", err)
	}
}
