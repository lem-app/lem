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

package main

import (
	"os"
	"path/filepath"
	"regexp"
	"time"
)

// macOS re-run logs live in ~/Library/Logs, where nothing else removes them.
// No build tag, so the Linux lane tests the pruning too.

// Must match install.Layout.ReRunLog.
var reRunLogRE = regexp.MustCompile(`^lem-[a-z]+-[0-9]+\.log$`)

const reRunLogAge = 30 * 24 * time.Hour

func pruneReRunLogs(dir string, now time.Time) {
	ents, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, e := range ents {
		if !reRunLogRE.MatchString(e.Name()) {
			continue
		}
		p := filepath.Join(dir, e.Name())
		fi, err := os.Lstat(p)
		if err == nil && fi.Mode().IsRegular() && now.Sub(fi.ModTime()) > reRunLogAge {
			_ = os.Remove(p)
		}
	}
}
