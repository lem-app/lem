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
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// N3 (review macos-phase2-1): the next re-run removes re-run logs older
// than 30 days, and nothing else.
func TestPruneReRunLogs(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	old := now.Add(-31 * 24 * time.Hour)
	files := map[string]time.Time{
		"lem-uninstall-1700000000.log": old,                           // removed
		"lem-update-1700000001.log":    old,                           // removed
		"lem-uninstall-1764400000.log": now.Add(-29 * 24 * time.Hour), // recent: kept
		"other-app.log":                old,                           // not ours: kept
		"lem-uninstall-x.log":          old,                           // not the name: kept
	}
	for n, mt := range files {
		p := filepath.Join(dir, n)
		if err := os.WriteFile(p, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(p, mt, mt); err != nil {
			t.Fatal(err)
		}
	}
	// A symlink with a log's name, to a file elsewhere: neither goes. The
	// link itself is old too (Lutimes: Chtimes would follow it), so only
	// the regular-file check keeps it (review macos-phase2-1, N8).
	target := filepath.Join(t.TempDir(), "keep")
	if err := os.WriteFile(target, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(target, old, old); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "lem-update-1600000000.log")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	tv := unix.NsecToTimeval(old.UnixNano())
	if err := unix.Lutimes(link, []unix.Timeval{tv, tv}); err != nil {
		t.Fatal(err)
	}
	if fi, err := os.Lstat(link); err != nil || now.Sub(fi.ModTime()) <= reRunLogAge {
		t.Fatalf("the link's own mtime is not old: %v %v", fi, err)
	}
	pruneReRunLogs(dir, now)
	for n, gone := range map[string]bool{
		"lem-uninstall-1700000000.log": true, "lem-update-1700000001.log": true,
		"lem-uninstall-1764400000.log": false, "other-app.log": false, "lem-uninstall-x.log": false,
		"lem-update-1600000000.log": false,
	} {
		_, err := os.Lstat(filepath.Join(dir, n))
		if gone != os.IsNotExist(err) {
			t.Errorf("%s: removed %v, want %v", n, os.IsNotExist(err), gone)
		}
	}
	if _, err := os.Stat(target); err != nil {
		t.Fatal("a symlink's target was removed")
	}
}
