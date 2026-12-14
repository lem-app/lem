// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build !lem_testkeys

package release

// Must stay in step with install.sh's pinned key and lem-release.pub.
var pinnedKeys = [...]string{
	// key ID 7203A5CFE7822481
	"RWSBJILnz6UDcj8ZqiBUzX1JgDFI59AHuQnVJtfgTnoc5Mr1S1xFSzQA",
}

const testKeysBuild = false
