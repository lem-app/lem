// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store_test

import (
	"os"
	"path/filepath"
	"testing"
)

func TestDatabasePathIsNotADSN(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "cp?_pragma=foreign_keys(0)#x.db")
	db := open(t, path)
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("database not at the literal path: %v", err)
	}
	var fk int
	if err := db.SQL().QueryRow(`PRAGMA foreign_keys`).Scan(&fk); err != nil || fk != 1 {
		t.Fatalf("foreign_keys = %d %v: the path injected a pragma", fk, err)
	}
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if e.Name() == "cp" {
			t.Fatal("the path was cut at '?'")
		}
	}
}
