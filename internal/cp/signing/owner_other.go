// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build !unix

package signing

import "io/fs"

const noFollow = 0

// ownedBySelf fails closed where file ownership cannot be read: the control
// plane runs on Unix.
func ownedBySelf(fs.FileInfo) bool { return false }
