// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
