// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store_test

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/store"
)

// A user's sealed slots go with the user: no row is left that names a user who is gone, and a
// user's removal is not refused for the slots its browsers wrote.
func TestSealedGoesWithTheUser(t *testing.T) {
	ctx := context.Background()
	db, err := store.Open(ctx, filepath.Join(t.TempDir(), "cp.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	u, _, _, err := db.SignInUser(ctx, store.Identity{Issuer: "https://i.test", Subject: "s"}, store.Admission{Open: true},
		"u", "t_u", "Personal", time.Unix(1_800_000_000, 0))
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := db.PutSealed(ctx, u.ID, "", "roster", 0, []byte("x")); err != nil {
		t.Fatal(err)
	}
	// Only the user's own rows are removed with it: whatever else names the user is cleared first.
	tx, err := db.SQL().BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, `PRAGMA defer_foreign_keys = ON`); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM users WHERE id = ?`, u.ID); err != nil {
		t.Fatal(err)
	}
	var n int
	if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM sealed WHERE user_id = ?`, u.ID).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 0 {
		t.Fatalf("%d sealed rows outlived their user", n)
	}
}
