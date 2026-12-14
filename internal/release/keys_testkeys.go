// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build lem_testkeys

package release

// pinnedKeys of a TEST build: the test key A whose unencrypted secret key
// is internal/release/testdata/minisign/test-a.key (made with real
// minisign, testdata/minisign-gen). Release builds never set lem_testkeys
// (release-build.sh refuses it), and this set never holds the
// production key.
var pinnedKeys = [...]string{
	"RWQrkqTID9xELZEFL+SE1sj7tUmHwyrB+aDU+1FzGpih0S1hSMhfJIYn", // test key A, 2D44DC0FC8A4922B
}

const testKeysBuild = true
