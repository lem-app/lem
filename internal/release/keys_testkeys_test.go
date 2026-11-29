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

//go:build lem_testkeys

package release_test

import (
	"slices"
	"testing"

	"github.com/lem-app/lem/internal/release"
)

// R-11, test build: exactly the test key A, so `lem version --keys` of a
// test build never equals the production {K}; it verifies a test-key
// release (what the installer harness signs).
func TestTestBuildPinsOnlyTestKeys(t *testing.T) {
	if !release.TestKeysBuild() {
		t.Fatal("a lem_testkeys build does not say so")
	}
	if ids := release.Pinned().IDs(); !slices.Equal(ids, []string{"2D44DC0FC8A4922B"}) {
		t.Fatalf("pinned %v", ids)
	}
	if _, err := release.Verify(release.Pinned(), read(t, "manifest.txt"), read(t, "ok.minisig")); err != nil {
		t.Fatal(err)
	}
}
