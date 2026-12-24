// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store_test

import (
	"context"
	"database/sql"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/store"
)

const (
	sessionColsV20 = `sid, user_id, auth_time, last_auth_at, created_at, last_seen_at, idle_expires_at,
	absolute_expires_at, created_network, created_agent, issuer`
	signInV20 = `INSERT INTO sessions
			(token_hash, sid, user_id, auth_time, last_auth_at, created_at, last_seen_at, idle_expires_at,
			 absolute_expires_at, created_network, created_agent, issuer)
			VALUES (?, ?, 'u_1', NULL, 100, 100, 100, 1000, 5000, '', '', 'https://idp.example.com')`
	touchV20 = `UPDATE sessions SET last_seen_at = ?,
		idle_expires_at = min(?, absolute_expires_at) WHERE sid = ? AND revoked_at IS NULL`
)

func at20(t *testing.T, path string) *sql.DB {
	t.Helper()
	steps := store.Migrations()
	if len(steps) < 21 || steps[20].Version != 21 {
		t.Fatalf("migration 21 missing: %d steps", len(steps))
	}
	old, err := sql.Open("sqlite", "file:"+path+"?_pragma=foreign_keys(1)&_pragma=busy_timeout(10000)&_pragma=journal_mode(WAL)&_txlock=immediate")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { old.Close() })
	if err := store.Migrate(context.Background(), old, steps[:20]); err != nil {
		t.Fatal(err)
	}
	if _, err := old.Exec(`INSERT INTO users (id, issuer, subject, email, email_verified, status, created_at) VALUES
		('u_1', 'https://idp.example.com', 's1', 'alice@example.com', 1, 'active', 1)`); err != nil {
		t.Fatal(err)
	}
	return old
}

func changed(t *testing.T, what string, res sql.Result, err error) {
	t.Helper()
	if err != nil {
		t.Fatalf("%s: %v", what, err)
	}
	if n, err := res.RowsAffected(); err != nil || n != 1 {
		t.Fatalf("%s: %d rows %v", what, n, err)
	}
}

func TestMigration21KeepsWhatIsThere(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "cp.db")
	old := at20(t, path)
	res, err := old.Exec(signInV20, []byte("cookie"), "sid_1")
	changed(t, "a session", res, err)
	_, before := dump(t, old, `SELECT token_hash, revoked_at, `+sessionColsV20+` FROM sessions`)

	db := open(t, path)
	if _, after := dump(t, db.SQL(), `SELECT token_hash, revoked_at, `+sessionColsV20+` FROM sessions`); !reflect.DeepEqual(before, after) {
		t.Fatalf("sessions\n was %v\n now %v", before, after)
	}
	now := time.Unix(200, 0)
	s, err := db.LiveSession(ctx, []byte("cookie"), now)
	if err != nil || s.Short || s.TrustUntil != nil {
		t.Fatalf("a session from before: %+v %v", s, err)
	}
}

// The control plane of the version before, open on the file through the migration.
func TestMigration21UnderTheVersionBefore(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "cp.db")
	old := at20(t, path)
	// Statements it prepared before the schema moved.
	prepared := map[string]*sql.Stmt{}
	for _, q := range []string{signInV20, touchV20} {
		st, err := old.Prepare(q)
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()
		prepared[q] = st
	}
	db := open(t, path)
	now := time.Unix(200, 0)

	res, err := prepared[signInV20].Exec([]byte("cookie"), "sid_1")
	changed(t, "the version before signs in", res, err)
	if s, err := db.LiveSession(ctx, []byte("cookie"), now); err != nil || s.Short {
		t.Fatalf("its session: %+v %v", s, err)
	}

	if _, _, err := db.UntrustSession(ctx, []byte("cookie"), now, 600*time.Second,
		audit.Event{Type: audit.SessionUntrusted}); err != nil {
		t.Fatal(err)
	}
	// It slides a short session as any other, and not past its end.
	res, err = prepared[touchV20].Exec(210, 210+7*24*3600, "sid_1")
	changed(t, "the version before touches a short session", res, err)
	s, err := db.LiveSession(ctx, []byte("cookie"), time.Unix(799, 0))
	if err != nil || !s.Short || s.AbsoluteExpireAt.Unix() != 800 || s.IdleExpiresAt.Unix() != 800 {
		t.Fatalf("the short session after it: %+v %v", s, err)
	}
	if _, err := db.LiveSession(ctx, []byte("cookie"), time.Unix(800, 0)); err != store.ErrNotFound {
		t.Fatalf("the short session at its end: %v", err)
	}
	if err := store.Migrate(ctx, old, store.Migrations()[:20]); err != store.ErrNewerSchema {
		t.Fatalf("the version before opening version 21: %v", err)
	}
}
