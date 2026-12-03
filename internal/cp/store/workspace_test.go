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
	"fmt"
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

// First writers (revision 0, the INSERT) at once: exactly one is stored,
// and every other gets the conflict with what it stored, not an error.
func TestWorkspaceConcurrentFirstWritersOneWins(t *testing.T) {
	ctx := context.Background()
	now := time.UnixMilli(1_700_000_000_000)
	db := open(t, filepath.Join(t.TempDir(), "cp.db"))
	workspaceUser(t, db, "a", "u_a", "t_a", now)
	var wg sync.WaitGroup
	var mu sync.Mutex
	won, lost := 0, 0
	for i := range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			w, ok, err := db.PutWorkspace(ctx, "u_a", 0, []byte(fmt.Sprintf(`{"x":%d}`, i)), now)
			if err != nil {
				t.Error(err)
				return
			}
			mu.Lock()
			defer mu.Unlock()
			if ok {
				won++
			} else if w.Revision == 1 && len(w.State) > 0 {
				lost++
			} else {
				t.Errorf("a lost first write did not get the stored document: %+v", w)
			}
		}()
	}
	wg.Wait()
	if won != 1 || lost != 7 {
		t.Fatalf("%d first writers stored, %d got the conflict; want 1 and 7", won, lost)
	}
}

// The row moving between the read and the write (what the transaction
// rules out, made to happen inside it): the conditional write finds it, and
// the writer gets a conflict with what is stored, on both paths: the
// UPDATE (RowsAffected 0) and the INSERT (the primary key).
func TestWorkspaceWriteThatFindsTheRowMovedConflicts(t *testing.T) {
	ctx := context.Background()
	now := time.UnixMilli(1_700_000_000_000)
	db := open(t, filepath.Join(t.TempDir(), "cp.db"))
	workspaceUser(t, db, "a", "u_a", "t_a", now)

	restore := store.RaceWorkspace(`{"other":1}`)
	w, ok, err := db.PutWorkspace(ctx, "u_a", 0, []byte(`{"mine":1}`), now)
	restore()
	if err != nil || ok || w.Revision != 1 || string(w.State) != `{"other":1}` {
		t.Fatalf("first write over a racing first write: %+v stored=%v %v; want the conflict with the other's", w, ok, err)
	}

	restore = store.RaceWorkspace(`{"other":2}`)
	w, ok, err = db.PutWorkspace(ctx, "u_a", 1, []byte(`{"mine":2}`), now)
	restore()
	if err != nil || ok || w.Revision != 2 || string(w.State) != `{"other":2}` {
		t.Fatalf("write over a racing write: %+v stored=%v %v; want the conflict with the other's", w, ok, err)
	}
	if w, _ := db.Workspace(ctx, "u_a"); w.Revision != 2 || string(w.State) != `{"other":2}` {
		t.Fatalf("stored: %+v", w)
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
