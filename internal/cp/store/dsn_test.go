// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store_test

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
)

// A '?' or '#' in the database path is part of the file name, never DSN
// parameters.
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

// Record stamps events with the injected clock.
func TestRecordUsesTheClock(t *testing.T) {
	db := open(t, filepath.Join(t.TempDir(), "cp.db"))
	at := time.Unix(1_900_000_000, 0)
	db.SetClock(func() time.Time { return at })
	if err := db.Record(context.Background(), audit.Event{Type: audit.SignInFailed, Reason: "state"}); err != nil {
		t.Fatal(err)
	}
	evs, err := db.AuditEvents(context.Background(), audit.SignInFailed)
	if err != nil || len(evs) != 1 || !evs[0].At.Equal(at) {
		t.Fatalf("%+v %v", evs, err)
	}
}
