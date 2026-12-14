// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build lem_testkeys

package release

// Release builds never set lem_testkeys (release-build.sh refuses it).
var pinnedKeys = [...]string{
	"RWQrkqTID9xELZEFL+SE1sj7tUmHwyrB+aDU+1FzGpih0S1hSMhfJIYn",
}

const testKeysBuild = true
