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

package release

// pinnedKeys of a TEST build: the test key A whose unencrypted secret key
// is internal/release/testdata/minisign/test-a.key (made with real
// minisign, testdata/minisign-gen). Release builds never set lem_testkeys
// (release-build.sh refuses it, R-11), and this set never holds the
// production key.
var pinnedKeys = [...]string{
	"RWQrkqTID9xELZEFL+SE1sj7tUmHwyrB+aDU+1FzGpih0S1hSMhfJIYn", // test key A, 2D44DC0FC8A4922B
}

const testKeysBuild = true
