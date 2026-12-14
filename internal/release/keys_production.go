// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build !lem_testkeys

package release

// pinnedKeys is the production key set {K}: the one release signing key,
// as `minisign -P` prints it.
// install.sh pins the same key, and lem-release.pub at the repository root
// is its public file.
var pinnedKeys = [...]string{
	// key ID 7203A5CFE7822481
	"RWSBJILnz6UDcj8ZqiBUzX1JgDFI59AHuQnVJtfgTnoc5Mr1S1xFSzQA",
}

const testKeysBuild = false
