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

package release

// pinnedKeys is the production key set {K} (ADR-0005 §5.1): the one key of
// the signing-key ceremony of 2026-11-29, as `minisign -P` prints it.
// install.sh pins the same key, and lem-release.pub at the repository root
// is its public file.
var pinnedKeys = [...]string{
	// key ID 7203A5CFE7822481
	"RWSBJILnz6UDcj8ZqiBUzX1JgDFI59AHuQnVJtfgTnoc5Mr1S1xFSzQA",
}

const testKeysBuild = false
