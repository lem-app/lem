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

// The detached re-run's logs on macOS (supervisor_darwin.go), in
// ~/Library/Logs, where nothing else of Lem's removes them. Kept here,
// without a build tag, so the Linux lane tests the pruning too.

// reRunLogRE is the name of a re-run's log (install.Layout.ReRunLog).
var reRunLogRE = regexp.MustCompile(`^lem-[a-z]+-[0-9]+\.log$`)

// reRunLogAge: re-run logs older than this are removed by the next re-run
// (review macos-phase2-1, N3), so they do not pile up.
const reRunLogAge = 30 * 24 * time.Hour

// pruneReRunLogs removes, from dir, regular files named as re-run logs
// whose last change is older than reRunLogAge. Anything else is left (a
// symlink, another name, a directory); an error only means a log stays.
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
