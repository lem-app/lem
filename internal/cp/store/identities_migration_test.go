// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store_test

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"

	"github.com/lem-app/lem/internal/cp/store"
)

// Every user becomes exactly its one identity, every session is its user's issuer's, and a login
// attempt in flight stays a plain sign-in.
func TestMigration19OnVersion18(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "cp.db")
	steps := store.Migrations()
	if len(steps) < 19 || steps[18].Version != 19 {
		t.Fatalf("migration 19 missing: %d steps", len(steps))
	}
	old, err := sql.Open("sqlite", "file:"+path)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	if err := store.Migrate(ctx, old, steps[:18]); err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		`INSERT INTO users (id, issuer, subject, email, email_verified, display_name, status, created_at) VALUES
			('u_1', 'https://a.test', 's1', 'a@example.test', 1, 'A', 'active', 1000),
			('u_2', 'https://b.test', '42', '', 0, '', 'disabled', 2000)`,
		`INSERT INTO sessions (token_hash, sid, user_id, created_at, last_seen_at, idle_expires_at, absolute_expires_at,
			revoked_at, last_auth_at) VALUES
			(x'01', 'sid_live', 'u_1', 1, 1, 9999999999, 9999999999, NULL, 1),
			(x'02', 'sid_gone', 'u_2', 1, 1, 9999999999, 9999999999, 5, 1)`,
		`INSERT INTO login_attempts (cookie_hash, state_hash, nonce_hash, pkce_verifier, issuer_slug, return_to,
			step_up_sid, client_net, created_at, expires_at) VALUES
			(x'03', x'04', x'05', 'v', 'idp', '/', NULL, '192.0.2.0/24', 1, 9999999999)`,
	} {
		if _, err := old.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	old.Close()

	db := open(t, path)
	if v, err := db.SchemaVersion(ctx); err != nil || v != len(steps) {
		t.Fatalf("version %d %v", v, err)
	}
	type row struct {
		issuer, subject, user, email string
		verified                     bool
		created                      int64
	}
	rows, err := db.SQL().Query(`SELECT issuer, subject, user_id, email, email_verified, created_at FROM user_identities ORDER BY user_id`)
	if err != nil {
		t.Fatal(err)
	}
	var got []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.issuer, &r.subject, &r.user, &r.email, &r.verified, &r.created); err != nil {
			t.Fatal(err)
		}
		got = append(got, r)
	}
	rows.Close()
	want := []row{{"https://a.test", "s1", "u_1", "a@example.test", true, 1000}, {"https://b.test", "42", "u_2", "", false, 2000}}
	if len(got) != len(want) || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("identities %+v", got)
	}
	for sid, iss := range map[string]string{"sid_live": "https://a.test", "sid_gone": "https://b.test"} {
		var g string
		if err := db.SQL().QueryRow(`SELECT issuer FROM sessions WHERE sid = ?`, sid).Scan(&g); err != nil || g != iss {
			t.Fatalf("%s issuer %q %v, want %q", sid, g, err, iss)
		}
	}
	var link sql.NullString
	if err := db.SQL().QueryRow(`SELECT link_sid FROM login_attempts`).Scan(&link); err != nil || link.Valid {
		t.Fatalf("the attempt in flight has link_sid %v %v", link, err)
	}
	for q, n := range map[string]int{`SELECT count(*) FROM users`: 2, `SELECT count(*) FROM sessions`: 2,
		`SELECT count(*) FROM sessions WHERE revoked_at IS NULL`: 1} {
		var c int
		if err := db.SQL().QueryRow(q).Scan(&c); err != nil || c != n {
			t.Fatalf("%s: %d %v, want %d", q, c, err, n)
		}
	}
}
