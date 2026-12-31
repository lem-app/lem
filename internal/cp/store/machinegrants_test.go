// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store_test

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func at24(t *testing.T, path string) *sql.DB {
	t.Helper()
	old := at19(t, path)
	steps := store.Migrations()
	if len(steps) < 25 || steps[24].Version != 25 {
		t.Fatalf("migration 25 missing: %d steps", len(steps))
	}
	if err := store.Migrate(context.Background(), old, steps[:24]); err != nil {
		t.Fatal(err)
	}
	return old
}

func accessTo(id, grantee string) wire.MachineGrantItem {
	return wire.MachineGrantItem{ID: id, Resource: "svc_01JDX5Q0Z8K3M4N5P6R7S8T9S1", NotAfter: 1_900_000_000_000,
		Grantee: wire.MachineGrantee{Kind: wire.GranteeMachine, LinkedMachine: wire.LinkedMachine{Machine: grantee, KeyVersion: 1,
			Alg: protocol.KeyAlgEd25519, KeyID: strings.Repeat("A", 43)}}}
}

func grantN(n int) string { return fmt.Sprintf("mgr_01JDX5Q0Z8K3M4N5P6R7S8%04d", n) }

func TestAccessTakenFromAMachineWaitsForTheOneThatHasIt(t *testing.T) {
	ctx, now := context.Background(), time.Unix(1000, 0)
	path := filepath.Join(t.TempDir(), "cp.db")
	at19(t, path)
	db := open(t, path)
	put := func(machine string, at time.Time, items ...wire.MachineGrantItem) []string {
		t.Helper()
		revoked, err := db.PutMachineGrants(ctx, machine, items, at)
		if err != nil {
			t.Fatal(err)
		}
		return revoked
	}
	one, two, three := accessTo(grantN(1), "m_1"), accessTo(grantN(2), "m_1"), accessTo(grantN(3), "m_2")
	if r := put("m_0", now, one, two, three); len(r) != 0 {
		t.Fatalf("nothing was taken away, and it is to give up %v", r)
	}
	ev := audit.Event{ActorID: "u_1", TenantID: "t_1"}
	for name, c := range map[string][2]string{"access it did not report": {"m_0", grantN(9)}, "at another machine": {"m_1", one.ID}} {
		if err := db.RevokeMachineGrant(ctx, c[0], c[1], now, ev); !errors.Is(err, store.ErrNotFound) {
			t.Errorf("%s: %v", name, err)
		}
	}
	for range 2 {
		if err := db.RevokeMachineGrant(ctx, "m_0", one.ID, now, ev); err != nil {
			t.Fatal(err)
		}
	}
	if _, n := dump(t, db.SQL(), `SELECT machine_id, grant_id, actor_user_id FROM audit_events WHERE type = 'machine.access_revoked'`); len(n) != 1 {
		t.Fatalf("records of one act: %v", n)
	}
	later := one
	later.NotAfter++
	if r := put("m_0", now, later, three); !slices.Equal(r, []string{one.ID}) {
		t.Fatalf("it reports the access still, with another end, and is to give up %v", r)
	}
	gs, err := db.MachineGrants(ctx, "m_0")
	if want := []store.MachineGrant{{MachineGrantItem: later, Revoked: true}, {MachineGrantItem: three}}; err != nil || !reflect.DeepEqual(gs, want) {
		t.Fatalf("listed %+v %v, want %+v", gs, err, want)
	}

	wait := now.Add(90 * 24 * time.Hour)
	if err := db.DropOldMachineRevocations(ctx, wait.Add(-time.Second)); err != nil {
		t.Fatal(err)
	}
	if r, err := db.RevokedMachineGrants(ctx, "m_0"); err != nil || !slices.Equal(r, []string{one.ID}) {
		t.Fatalf("a second short of 90 days: %v %v", r, err)
	}
	if err := db.DropOldMachineRevocations(ctx, wait); err != nil {
		t.Fatal(err)
	}
	if gs, err := db.MachineGrants(ctx, "m_0"); err != nil || len(gs) != 1 || gs[0].ID != three.ID {
		t.Fatalf("after 90 days: %+v %v, want what was not taken away", gs, err)
	}

	if err := db.RevokeMachineGrant(ctx, "m_0", three.ID, now, ev); err != nil {
		t.Fatal(err)
	}
	if r := put("m_0", now); len(r) != 0 {
		t.Fatalf("it reports none, and is to give up %v", r)
	}
	if _, left := dump(t, db.SQL(), `SELECT * FROM machine_grants`); len(left) != 0 {
		t.Fatalf("kept of what is gone: %v", left)
	}
}

func TestARemovedMachinesAccessIsTakenAway(t *testing.T) {
	ctx, now := context.Background(), time.Unix(1000, 0)
	path := filepath.Join(t.TempDir(), "cp.db")
	at19(t, path)
	db := open(t, path)
	for machine, items := range map[string][]wire.MachineGrantItem{
		"m_0": {accessTo(grantN(1), "m_1"), accessTo(grantN(2), "m_2")},
		"m_1": {accessTo(grantN(3), "m_0")},
		"m_2": {accessTo(grantN(4), "m_1")},
	} {
		if _, err := db.PutMachineGrants(ctx, machine, items, now); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.RevokeMachine(ctx, "m_1", now, audit.Event{Type: audit.MachineRevoked}); err != nil {
		t.Fatal(err)
	}
	if tell, err := db.MachinesToTell(ctx, "m_1"); err != nil || !reflect.DeepEqual(tell, map[string][]string{"m_0": {grantN(1)}, "m_2": {grantN(4)}}) {
		t.Fatalf("to tell: %v %v", tell, err)
	}
	if gs, err := db.MachineGrants(ctx, "m_1"); err != nil || len(gs) != 0 {
		t.Fatalf("its own list: %v %v", gs, err)
	}
	if _, err := db.PutMachineGrants(ctx, "m_1", []wire.MachineGrantItem{accessTo(grantN(3), "m_0")}, now); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("its report, after: %v", err)
	}
	// One that comes later names it too.
	r, err := db.PutMachineGrants(ctx, "m_0", []wire.MachineGrantItem{accessTo(grantN(1), "m_1"), accessTo(grantN(2), "m_2"), accessTo(grantN(5), "m_1")}, now)
	if err != nil || !slices.Equal(r, []string{grantN(1), grantN(5)}) {
		t.Fatalf("to give up: %v %v", r, err)
	}
}

// Whoever knows a machine's ID may list access for it, and must not learn of its removal by that.
func TestARemovalIsItsOwnAccountsAloneToKnow(t *testing.T) {
	ctx, now := context.Background(), time.Unix(1000, 0)
	path := filepath.Join(t.TempDir(), "cp.db")
	at19(t, path)
	db := open(t, path)
	for _, q := range []string{
		`INSERT INTO tenants (id, kind, name, personal_of, created_at) VALUES ('t_bob', 'personal', 'Bob', 'u_bob', 1)`,
		`UPDATE machines SET tenant_id = 't_bob', owner_user_id = 'u_bob' WHERE id = 'm_2'`,
	} {
		if _, err := db.SQL().Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	items := []wire.MachineGrantItem{accessTo(grantN(1), "m_1"), accessTo(grantN(2), "m_1")}
	put := func(machine string) []string {
		t.Helper()
		revoked, err := db.PutMachineGrants(ctx, machine, items, now)
		if err != nil {
			t.Fatal(err)
		}
		return revoked
	}
	put("m_0")
	put("m_2")
	if err := db.RevokeMachineGrant(ctx, "m_2", grantN(2), now, audit.Event{TenantID: "t_bob", ActorID: "u_bob"}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.RevokeMachine(ctx, "m_1", now, audit.Event{Type: audit.MachineRevoked}); err != nil {
		t.Fatal(err)
	}
	if r, err := db.RevokedMachineGrants(ctx, "m_2"); err != nil || !slices.Equal(r, []string{grantN(2)}) {
		t.Errorf("the removal took away at another account's machine: %v %v", r, err)
	}
	if tell, err := db.MachinesToTell(ctx, "m_1"); err != nil || !reflect.DeepEqual(tell, map[string][]string{"m_0": {grantN(1), grantN(2)}}) {
		t.Errorf("to tell: %v %v", tell, err)
	}
	items = append(items, accessTo(grantN(3), "m_1"))
	if r := put("m_2"); !slices.Equal(r, []string{grantN(2)}) {
		t.Errorf("another account's machine is to give up %v", r)
	}
	if r := put("m_0"); len(r) != 3 {
		t.Errorf("its own account's is to give up %v", r)
	}
}

// One machine's reports must not keep everybody else's writes waiting.
func TestAReportWritesOnlyWhatDiffers(t *testing.T) {
	ctx, now := context.Background(), time.Unix(1000, 0)
	path := filepath.Join(t.TempDir(), "cp.db")
	old := at19(t, path)
	db := open(t, path)
	items := []wire.MachineGrantItem{accessTo(grantN(1), "m_1"), accessTo(grantN(2), "m_1"), accessTo(grantN(3), "m_2")}
	put := func(ctx context.Context) []string {
		t.Helper()
		revoked, err := db.PutMachineGrants(ctx, "m_0", items, now)
		if err != nil {
			t.Fatal(err)
		}
		return revoked
	}
	put(ctx)
	if err := db.RevokeMachineGrant(ctx, "m_0", grantN(3), now, audit.Event{TenantID: "t_1", ActorID: "u_1"}); err != nil {
		t.Fatal(err)
	}
	writer, err := old.Begin()
	if err != nil {
		t.Fatal(err)
	}
	short, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if r := put(short); !slices.Equal(r, []string{grantN(3)}) {
		t.Errorf("an unchanged report: to give up %v", r)
	}
	if err := writer.Rollback(); err != nil {
		t.Fatal(err)
	}

	for _, on := range []string{"INSERT", "UPDATE", "DELETE"} {
		row := "NEW"
		if on == "DELETE" {
			row = "OLD"
		}
		if _, err := db.SQL().Exec(`CREATE TRIGGER other_rows_` + on + ` BEFORE ` + on + ` ON machine_grants WHEN ` + row + `.grant_id = '` + grantN(1) + `'
			BEGIN SELECT RAISE(ABORT, 'a row that did not change was written'); END`); err != nil {
			t.Fatal(err)
		}
	}
	items[1].NotAfter++
	items = append(items[:2], accessTo(grantN(4), "m_2"))
	put(ctx)
	gs, err := db.MachineGrants(ctx, "m_0")
	if err != nil || len(gs) != 3 || gs[1].NotAfter != items[1].NotAfter || gs[2].ID != grantN(4) {
		t.Errorf("listed %+v %v", gs, err)
	}

	// All that a machine's new key changes, where it kept its key.
	items[1].Grantee.KeyVersion++
	put(ctx)
	if gs, err := db.MachineGrants(ctx, "m_0"); err != nil || gs[1].Grantee.KeyVersion != 2 {
		t.Errorf("under another version of the key: %+v %v", gs, err)
	}
}

func TestTheHoldOnACopyLastsUntilItIsSeen(t *testing.T) {
	ctx, now := context.Background(), time.Unix(1000, 0)
	path := filepath.Join(t.TempDir(), "cp.db")
	at19(t, path)
	db := open(t, path)
	held := func() bool {
		t.Helper()
		h, err := db.HeldAsCopy(ctx, "t_1", "m_0")
		if err != nil {
			t.Fatal(err)
		}
		return h
	}
	alert := audit.Event{Type: audit.MachineCloneAlert, MachineID: "m_0", TenantID: "t_1"}
	rotate := func(presented, next string) {
		t.Helper()
		if err := db.RotateContinuity(ctx, "m_0", []byte(presented), []byte(next), now, alert); err != nil {
			t.Fatal(err)
		}
		if err := db.AckContinuity(ctx, "m_0", []byte(next)); err != nil {
			t.Fatal(err)
		}
	}
	seen := func() {
		t.Helper()
		if err := db.CopySeen(ctx, "m_0", now, audit.Event{TenantID: "t_1", ActorID: "u_1"}); err != nil {
			t.Fatal(err)
		}
	}
	rotate("", "a")
	seen()
	rotate("a", "b")
	if held() {
		t.Fatal("held, and its state was never an older one")
	}
	// All of it in one second: the order is the rows'.
	rotate("a", "c")
	if !held() {
		t.Fatal("not held after an older copy's state")
	}
	rotate("c", "d")
	if !held() {
		t.Fatal("the hold went without anybody having seen it")
	}
	if other, err := db.HeldAsCopy(ctx, "t_1", "m_1"); err != nil || other {
		t.Fatalf("another machine is held: %v %v", other, err)
	}
	seen()
	if held() {
		t.Fatal("held after it was seen")
	}
	rotate("a", "e")
	if !held() {
		t.Fatal("not held at the next")
	}
}

func TestMigration25RelayPools(t *testing.T) {
	path := filepath.Join(t.TempDir(), "cp.db")
	old := at24(t, path)
	for _, q := range []string{
		`INSERT INTO relay_handles (handle, user_id, pool) VALUES ('aaaaaaaaaaaaaaaa', 'u_1', 'own'), ('bbbbbbbbbbbbbbbb', 'u_1', 'shared')`,
		`INSERT INTO relay_usage (user_id, pool, month, bytes) VALUES ('u_1', 'own', '2026-12', 123), ('u_1', 'shared', '2026-12', 9)`,
		`INSERT INTO entitlement_overrides (user_id, key, value, set_at, note) VALUES ('u_1', 'relay', 0, 1500, 'abuse report r_1'),
			('u_1', 'relay_shared', 7, 1500, 'x'), ('u_bob', 'relay', 5, 1600, 'y'), ('u_bob', 'relay_machines', 6, 1700, 'set before')`,
	} {
		if _, err := old.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	tables := []string{"relay_handles", "relay_usage", "machines", "inventories", "audit_events"}
	before := map[string][][]any{}
	for _, table := range tables {
		_, before[table] = dump(t, old, `SELECT * FROM `+table+` ORDER BY 1, 2`)
	}
	db := open(t, path)
	for _, table := range tables {
		if _, after := dump(t, db.SQL(), `SELECT * FROM `+table+` ORDER BY 1, 2`); !reflect.DeepEqual(after, before[table]) {
			t.Errorf("%s after migration 25:\n%v\nwant\n%v", table, after, before[table])
		}
	}
	_, got := dump(t, db.SQL(), `SELECT user_id || ' ' || value || ' ' || set_at || ' ' || note FROM entitlement_overrides WHERE key = 'relay_machines' ORDER BY user_id`)
	if want := [][]any{{"u_1 0 1500 migration 25, from relay: abuse report r_1"}, {"u_bob 6 1700 set before"}}; !reflect.DeepEqual(got, want) {
		t.Errorf("overrides of the machines' pool: %v, want %v", got, want)
	}
	if _, err := db.SQL().Exec(`INSERT INTO relay_usage (user_id, pool, month, bytes) VALUES ('u_1', 'machines', '2026-12', 1)`); err != nil {
		t.Error(err)
	}
	if _, err := db.SQL().Exec(`INSERT INTO relay_usage (user_id, pool, month, bytes) VALUES ('u_1', 'fourth', '2026-12', 1)`); err == nil {
		t.Error("a pool there is not was taken")
	}
	if _, fk := dump(t, db.SQL(), `PRAGMA foreign_key_check`); len(fk) != 0 {
		t.Errorf("foreign keys: %v", fk)
	}
	if _, integ := dump(t, db.SQL(), `PRAGMA integrity_check`); len(integ) != 1 || integ[0][0] != "ok" {
		t.Errorf("integrity: %v", integ)
	}
}

// Every other write waits for it, an end to somebody's access among them.
func TestMigration25OnALargeDatabase(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	old := at24(t, filepath.Join(t.TempDir(), "cp.db"))
	for _, q := range []string{
		`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 1000)
			INSERT INTO users (id, issuer, subject, email, status, created_at) SELECT 'u_n' || i, 'https://i.test', 'n' || i, '', 'active', 1 FROM n`,
		`INSERT INTO relay_handles (handle, user_id, pool) SELECT printf('%016d', rowid), id, 'own' FROM users`,
		`WITH RECURSIVE m(i) AS (SELECT 10 UNION ALL SELECT i+1 FROM m WHERE i < 33)
			INSERT INTO relay_usage (user_id, pool, month, bytes) SELECT id, 'own', '20' || i || '-12', 5 FROM users, m`,
	} {
		if _, err := old.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.Migrate(ctx, old, store.Migrations()[:25]); err != nil {
		t.Fatalf("1,000 users with 24 months of relay each: %v", err)
	}
	if _, n := dump(t, old, `SELECT count(*) FROM relay_usage`); n[0][0] != int64(1002*24) {
		t.Fatalf("%v rows of usage", n[0][0])
	}
}

// The control plane of the version before, open on the file through the migration, goes on counting what is
// relayed and removing machines. What it does not know of never blocks it, nor is honoured after.
func TestMigration25UnderTheVersionBefore(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "cp.db")
	old := at24(t, path)
	add, err := old.Prepare(`INSERT INTO relay_usage (user_id, pool, month, bytes) VALUES (?, ?, ?, ?)
		ON CONFLICT (user_id, pool, month) DO UPDATE SET bytes = bytes + excluded.bytes`)
	if err != nil {
		t.Fatal(err)
	}
	defer add.Close()
	db := open(t, path)
	now := time.Unix(1000, 0)
	items := []wire.MachineGrantItem{accessTo(grantN(1), "m_1")}
	if _, err := db.PutMachineGrants(ctx, "m_0", items, now); err != nil {
		t.Fatal(err)
	}
	if _, err := add.Exec("u_1", "shared", "2026-12", 5); err != nil {
		t.Fatalf("the version before cannot count: %v", err)
	}
	if n, err := db.RelayUsage(ctx, "u_1", "shared", "2026-12"); err != nil || n != 5 {
		t.Fatalf("counted %d %v", n, err)
	}
	if _, err := old.Exec(`UPDATE machines SET status = 'revoked', revoked_at = 60, policy_epoch = policy_epoch + 1 WHERE id = 'm_1'`); err != nil {
		t.Fatalf("the version before cannot remove a machine: %v", err)
	}
	if r, err := db.PutMachineGrants(ctx, "m_0", items, now); err != nil || !slices.Equal(r, []string{grantN(1)}) {
		t.Fatalf("access of a machine the version before removed: to give up %v %v", r, err)
	}
}

// It is asked at every request of a machine's, however many events there are.
func TestHeldAsCopyUsesTheIndex(t *testing.T) {
	db := open(t, filepath.Join(t.TempDir(), "cp.db"))
	rows, err := db.SQL().Query(`EXPLAIN QUERY PLAN `+store.HeldAsCopySQL, "t_1", "m_1", "machine.clone_or_rollback", "machine.copy_seen")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var plan []string
	uses := 0
	for rows.Next() {
		var id, parent, notused int
		var detail string
		if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
			t.Fatal(err)
		}
		plan = append(plan, detail)
		if strings.Contains(detail, "audit_events_tenant_type_at (tenant_id=? AND type=?)") {
			uses++
		}
	}
	if uses != 2 {
		t.Fatalf("the plan is %v, want both reads through the index", plan)
	}
}
