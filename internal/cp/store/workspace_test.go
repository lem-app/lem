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

package store_test

import (
	"context"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/store"
)

func workspaceUser(t *testing.T, db *store.DB, sub, userID, tenantID string, now time.Time) {
	t.Helper()
	if _, _, _, err := db.SignInUser(context.Background(), store.Identity{Issuer: "https://i.test", Subject: sub},
		store.Admission{Open: true}, userID, tenantID, "Personal", now); err != nil {
		t.Fatal(err)
	}
}

func TestWorkspaceCompareAndSet(t *testing.T) {
	ctx := context.Background()
	now := time.UnixMilli(1_700_000_000_000)
	db := open(t, filepath.Join(t.TempDir(), "cp.db"))
	workspaceUser(t, db, "a", "u_a", "t_a", now)
	workspaceUser(t, db, "b", "u_b", "t_b", now)

	if w, err := db.Workspace(ctx, "u_a"); err != nil || w.Revision != 0 || w.State != nil {
		t.Fatalf("none stored: %+v %v", w, err)
	}
	w, ok, err := db.PutWorkspace(ctx, "u_a", 0, []byte(`{"a":1}`), now)
	if err != nil || !ok || w.Revision != 1 {
		t.Fatalf("first write: %+v %v %v", w, ok, err)
	}
	// A stale revision stores nothing and returns what is stored.
	w, ok, err = db.PutWorkspace(ctx, "u_a", 0, []byte(`{"a":2}`), now)
	if err != nil || ok || w.Revision != 1 || string(w.State) != `{"a":1}` {
		t.Fatalf("stale write: %+v %v %v", w, ok, err)
	}
	if _, ok, _ := db.PutWorkspace(ctx, "u_a", 5, []byte(`{"a":2}`), now); ok {
		t.Fatal("a revision from the future was stored")
	}
	w, ok, err = db.PutWorkspace(ctx, "u_a", 1, []byte(`{"a":3}`), now.Add(time.Second))
	if err != nil || !ok || w.Revision != 2 {
		t.Fatalf("second write: %+v %v %v", w, ok, err)
	}
	if w, err := db.Workspace(ctx, "u_a"); err != nil || w.Revision != 2 || string(w.State) != `{"a":3}` {
		t.Fatalf("read back: %+v %v", w, err)
	}
	// One document per user: B's writes and reads are B's own.
	if w, err := db.Workspace(ctx, "u_b"); err != nil || w.Revision != 0 {
		t.Fatalf("B reads A's: %+v %v", w, err)
	}
	if _, ok, err := db.PutWorkspace(ctx, "u_b", 0, []byte(`{"b":1}`), now); err != nil || !ok {
		t.Fatalf("B's first write: %v %v", ok, err)
	}
	if w, _ := db.Workspace(ctx, "u_a"); string(w.State) != `{"a":3}` {
		t.Fatalf("B's write reached A's: %s", w.State)
	}
	// Only users have workspaces.
	if _, _, err := db.PutWorkspace(ctx, "u_nobody", 0, []byte(`{}`), now); err == nil {
		t.Fatal("a workspace for no user was stored")
	}
}

// Writers naming the same revision at once: exactly one is stored.
func TestWorkspaceConcurrentWritersOneWins(t *testing.T) {
	ctx := context.Background()
	now := time.UnixMilli(1_700_000_000_000)
	db := open(t, filepath.Join(t.TempDir(), "cp.db"))
	workspaceUser(t, db, "a", "u_a", "t_a", now)
	if _, _, err := db.PutWorkspace(ctx, "u_a", 0, []byte(`{}`), now); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	var mu sync.Mutex
	won := 0
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, ok, err := db.PutWorkspace(ctx, "u_a", 1, []byte(`{"x":1}`), now)
			if err != nil {
				t.Error(err)
			}
			if ok {
				mu.Lock()
				won++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	if won != 1 {
		t.Fatalf("%d writers of revision 1 were stored", won)
	}
}
