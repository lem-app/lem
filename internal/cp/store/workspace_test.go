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
