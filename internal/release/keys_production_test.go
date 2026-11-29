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
	"testing"

	"github.com/lem-app/lem/internal/release"
)

// R-11, production build: no test key is pinned, the build does not call
// itself a test build, and (until the key ceremony fills in {K}) the
// pinned set is empty, so a release verifies only after the ceremony.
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
	if len(pinned.IDs()) == 0 {
		_, err := release.Verify(pinned, read(t, "manifest.txt"), read(t, "ok.minisig"))
		if !errors.Is(err, release.ErrNoKeys) {
			t.Fatalf("an empty pinned set: %v", err)
		}
	}
	if _, err := release.Verify(pinned, read(t, "manifest.txt"), read(t, "ok.minisig")); err == nil {
		t.Fatal("the production build accepts a test-key release")
	}
}
