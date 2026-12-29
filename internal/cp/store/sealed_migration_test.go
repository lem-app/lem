// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store_test

import (
	"context"
	"database/sql"
	"fmt"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/store"
)

const shareColsV19 = shareColsV15 + `, held`

// at19 is a database as the version before leaves it, its connection still open: shares of every
// kind of state on m_0 (its inventory lists term1 and app1), on m_1 (none reported) and on m_2 (its
// inventory cannot be read).
func at19(t *testing.T, path string) *sql.DB {
	t.Helper()
	steps := store.Migrations()
	if len(steps) < 20 || steps[19].Version != 20 {
		t.Fatalf("migration 20 missing: %d steps", len(steps))
	}
	old, err := sql.Open("sqlite", "file:"+path+"?_pragma=foreign_keys(1)&_pragma=busy_timeout(10000)&_pragma=journal_mode(WAL)&_txlock=immediate")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { old.Close() })
	if err := store.Migrate(context.Background(), old, steps[:19]); err != nil {
		t.Fatal(err)
	}
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := old.Exec(q, args...); err != nil {
			t.Fatalf("%v: %s", err, q)
		}
	}
	exec(`INSERT INTO users (id, issuer, subject, email, email_verified, status, created_at) VALUES
		('u_1', 'https://idp.example.com', 's1', 'alice@example.com', 1, 'active', 1),
		('u_bob', 'https://idp.example.com', 's2', 'bob@example.com', 1, 'active', 1)`)
	exec(`INSERT INTO tenants (id, kind, name, personal_of, created_at) VALUES ('t_1', 'personal', 'Alice', 'u_1', 1)`)
	exec(`INSERT INTO memberships (tenant_id, user_id, role, created_at) VALUES ('t_1', 'u_1', 'owner', 1)`)
	exec(`INSERT INTO workspaces (user_id, revision, state, updated_at) VALUES ('u_1', 4, '{"v":1}', 5)`)
	exec(`INSERT INTO enrollments (id, device_code_hash, user_code_hash, device_pub, enroll_challenge, start_ip, start_net,
		status, tenant_id, approver_user_id, poll_interval, created_at, expires_at)
		VALUES ('e_1', randomblob(32), randomblob(32), randomblob(32), randomblob(32), '192.0.2.1', '192.0.2.0/24',
		'confirmed', 't_1', 'u_1', 5, 1, 601)`)
	for i := range 3 {
		exec(`INSERT INTO machines (id, tenant_id, owner_user_id, alias, public_key, key_version, status, enrollment_id, enrolled_at)
			VALUES (?, 't_1', 'u_1', ?, randomblob(32), 1, 'active', 'e_1', 2)`, fmt.Sprintf("m_%d", i), fmt.Sprintf("box %d", i))
	}
	exec(`INSERT INTO inventories (machine_id, state_id, seq, resources, unknown, updated_at) VALUES
		('m_0', 'st', 3, ?, '[]', 5), ('m_2', 'st', 3, '[{"ref":', '[]', 5)`,
		`[{"ref":{"kind":"terminal","id":"`+term1+`"},"label":"déploy ☕","state":"running"},`+
			`{"ref":{"kind":"terminal","id":"`+term2+`"},"label":"`+strings.Repeat("x", 65)+`","state":"running"},`+
			`{"ref":{"kind":"app","id":"`+app1+`"},"label":"grafana","state":"reachable"},`+
			`{"ref":{"kind":"app","id":"`+app2+`"},"label":7,"state":"reachable"}, 5, "text"]`)
	share := func(n int, machine, resource, kind, state string, ended any) {
		role, grantee, at := "terminal.viewer", any("u_bob"), any(10)
		if kind == "app" {
			role = "app.user"
		}
		if state == "invited" {
			grantee, at = nil, nil
		}
		exec(`INSERT INTO shares (id, owner_user_id, tenant_id, machine_id, resource_id, resource_kind, role, state, lifetime,
			grantee_user_id, created_at, invite_expires_at, accepted_at, granted_at, not_after, ended_at)
			VALUES (?, 'u_1', 't_1', ?, ?, ?, ?, ?, 3600, ?, 1, 604801, ?, ?, 9999999999, ?)`,
			shareN(n), machine, resource, kind, role, state, grantee, at, at, ended)
	}
	share(1, "m_0", term1, "terminal", "invited", nil)
	share(2, "m_0", term1, "terminal", "accepted", nil)
	share(3, "m_0", term1, "terminal", "active", nil)
	share(4, "m_0", app1, "app", "active", nil)
	share(5, "m_0", term1, "terminal", "revoked", 40)
	share(6, "m_0", term2, "terminal", "active", nil)
	share(7, "m_0", app2, "app", "active", nil)
	share(8, "m_1", term1, "terminal", "active", nil)
	share(9, "m_2", term1, "terminal", "active", nil)
	return old
}

func shareN(n int) string { return fmt.Sprintf("shr_01JDX5Q0Z8K3M4N5P6R7S8%04d", n) }

func TestMigration20OnVersion19(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "cp.db")
	old := at19(t, path)
	// Migration 23 rewrites an inventory's resources.
	kept := map[string]string{"shares": shareColsV19, "inventories": "machine_id, state_id, seq, unknown, updated_at"}
	_, names := dump(t, old, `SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
	before := map[string][][]any{}
	for _, n := range names {
		table := n[0].(string)
		if table == "schema_migrations" {
			continue
		}
		if kept[table] == "" {
			kept[table] = "*"
		}
		_, before[table] = dump(t, old, `SELECT `+kept[table]+` FROM `+table+` ORDER BY rowid`)
	}

	db := open(t, path)
	if v, err := db.SchemaVersion(ctx); err != nil || v != len(store.Migrations()) {
		t.Fatalf("version %d %v", v, err)
	}
	for table, cols := range kept {
		if _, after := dump(t, db.SQL(), `SELECT `+cols+` FROM `+table+` ORDER BY rowid`); !reflect.DeepEqual(before[table], after) {
			t.Errorf("%s changed:\nbefore %v\nafter  %v", table, before[table], after)
		}
	}
	for n, want := range map[int]string{1: "déploy ☕", 2: "déploy ☕", 3: "déploy ☕", 4: "grafana",
		5: "", 6: "", 7: "", 8: "", 9: ""} {
		if s, err := db.ShareByID(ctx, shareN(n)); err != nil || s.SharedName != want {
			t.Errorf("share %d (%s) is named %q %v, want %q", n, s.State, s.SharedName, err, want)
		}
	}
	if _, fk := dump(t, db.SQL(), `PRAGMA foreign_key_check`); len(fk) != 0 {
		t.Fatalf("foreign keys: %v", fk)
	}
	if _, integ := dump(t, db.SQL(), `PRAGMA integrity_check`); len(integ) != 1 || integ[0][0] != "ok" {
		t.Fatalf("integrity: %v", integ)
	}
}

// The most a machine may report and more, with many shares: every other write waits for the
// migration, an end to a guest's access among them. Read whole for each item, as an expression over
// the inventory easily is, this takes minutes.
func TestMigration20OnALargeInventory(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	old := at19(t, filepath.Join(t.TempDir(), "cp.db"))
	const items, shares = 3000, 30
	id := func(i int) string { return fmt.Sprintf("trm_01JDX5Q0Z8K3M4N5P6R7S9%04d", i) }
	var list []string
	for i := range items {
		list = append(list, fmt.Sprintf(`{"ref":{"kind":"terminal","id":%q},"label":"terminal %d","state":"running"}`, id(i), i))
	}
	if _, err := old.Exec(`UPDATE inventories SET resources = ? WHERE machine_id = 'm_0'`, "["+strings.Join(list, ",")+"]"); err != nil {
		t.Fatal(err)
	}
	for n := range shares {
		if _, err := old.Exec(`INSERT INTO shares (id, owner_user_id, tenant_id, machine_id, resource_id, resource_kind, role, state,
			lifetime, created_at, invite_expires_at) VALUES (?, 'u_1', 't_1', 'm_0', ?, 'terminal', 'terminal.viewer', 'invited',
			3600, 1, 604801)`, shareN(100+n), id(items-1-n)); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.Migrate(ctx, old, store.Migrations()[:20]); err != nil {
		t.Fatalf("migration 20 on %d items and %d shares: %v", items, shares, err)
	}
	_, got := dump(t, old, `SELECT shared_name FROM shares WHERE id >= '`+shareN(100)+`' ORDER BY id`)
	for n := range shares {
		if want := fmt.Sprintf("terminal %d", items-1-n); got[n][0] != want {
			t.Fatalf("share %d is named %v, want %q", n, got[n][0], want)
		}
	}
}

// The control plane of the version before, open on the file through the migration, with the
// statements it runs: it goes on inviting, ending shares and removing machines, and what it does not
// know of never blocks it nor is left behind to be served.
func TestMigration20UnderTheVersionBefore(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "cp.db")
	old := at19(t, path)
	// A statement it prepared before the schema moved.
	end, err := old.Prepare(`UPDATE shares SET state = ?, token_hash = NULL,
		grantee_user_id = coalesce(?, grantee_user_id), accepted_at = coalesce(?, accepted_at),
		granted_at = coalesce(?, granted_at), not_after = coalesce(?, not_after),
		ended_at = ?, end_reason = ?, revoke_pending = ?,
		invite_sid = CASE WHEN ? THEN invite_sid END, owner_notice_at = coalesce(?, owner_notice_at),
		held = NULL WHERE id = ? AND state = ? RETURNING ` + shareColsV19)
	if err != nil {
		t.Fatal(err)
	}
	defer end.Close()
	db := open(t, path)
	now := time.Unix(100, 0)
	o := store.SealedOwner{TenantID: "t_1", UserID: "u_1"}
	if _, stored, err := db.PutSealed(ctx, o, namesWrite(0, keyN(1), "names", "m_0", "m_1"), now); err != nil || !stored {
		t.Fatalf("sealed names: stored=%v %v", stored, err)
	}

	for n, to := range map[int]string{1: "cancelled", 2: "declined", 3: "revoked", 4: "revoked", 8: "revoked"} {
		from := map[int]string{1: "invited", 2: "accepted"}[n]
		if from == "" {
			from = "active"
		}
		rows, err := end.Query(to, nil, nil, nil, nil, 60, nil, to == "revoked", false, nil, shareN(n), from)
		if err != nil {
			t.Fatalf("the version before cannot end share %d: %v", n, err)
		}
		got := 0
		for rows.Next() {
			got++
		}
		if err := rows.Err(); err != nil || got != 1 {
			t.Fatalf("the version before cannot end share %d: %d rows %v", n, got, err)
		}
		rows.Close()
		s, err := db.ShareByID(ctx, shareN(n))
		if err != nil || string(s.State) != to || s.EndedAt == nil {
			t.Fatalf("share %d ended by the version before: %+v %v", n, s, err)
		}
	}
	if _, named := dump(t, db.SQL(), `SELECT id FROM shares WHERE ended_at IS NOT NULL AND shared_name IS NOT NULL`); len(named) != 0 {
		t.Fatalf("ended shares that kept their name: %v", named)
	}
	for _, q := range []string{
		`INSERT INTO shares (id, owner_user_id, tenant_id, machine_id, resource_id,
			resource_kind, role, state, lifetime, invite_email, token_hash, created_at, invite_expires_at, invite_sid)
			VALUES ('` + shareN(20) + `', 'u_1', 't_1', 'm_0', '` + term1 + `', 'terminal', 'terminal.viewer', 'invited', 3600, NULL,
			randomblob(32), 70, 604870, NULL)`,
		`UPDATE workspaces SET revision = 5, state = '{"v":2}', updated_at = 9 WHERE user_id = 'u_1' AND revision = 4`,
		`UPDATE machines SET status = 'revoked', revoked_at = 80,
			policy_epoch = policy_epoch + 1, continuity_cur_hash = NULL, continuity_pending_hash = NULL
			WHERE id = 'm_0' AND status = 'active'`,
	} {
		if res, err := old.Exec(q); err != nil {
			t.Fatalf("the version before: %v: %s", err, q)
		} else if n, _ := res.RowsAffected(); n != 1 {
			t.Fatalf("the version before: %d rows: %s", n, q)
		}
	}
	if s, err := db.ShareByID(ctx, shareN(20)); err != nil || s.State != store.ShareInvited || s.SharedName != "" {
		t.Fatalf("an invitation by the version before: %+v %v", s, err)
	}
	if d, err := db.Sealed(ctx, o); err != nil || len(d.Wraps) != 1 || d.Wraps[0].MachineID != "m_1" {
		t.Fatalf("the wraps after the version before removed m_0: %s %v", show(d), err)
	}
	// Started again, it refuses the newer database rather than work on part of it.
	if err := store.Migrate(ctx, old, store.Migrations()[:19]); err != store.ErrNewerSchema {
		t.Fatalf("the version before opening version 20: %v", err)
	}
}
