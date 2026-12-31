// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store_test

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/store"
)

func open(t *testing.T, path string) *store.DB {
	t.Helper()
	db, err := store.Open(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return db
}

// `lem-control admin` and the server may open a new file at once; each step is
// re-checked under the write lock.
func TestConcurrentOpensMigrateOnce(t *testing.T) {
	for round := range 20 {
		path := filepath.Join(t.TempDir(), fmt.Sprintf("cp%d.db", round))
		var wg sync.WaitGroup
		errs := make(chan error, 6)
		for range 6 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				db, err := store.Open(context.Background(), path)
				if err == nil {
					db.Close()
				}
				errs <- err
			}()
		}
		wg.Wait()
		close(errs)
		for err := range errs {
			if err != nil {
				t.Fatalf("round %d: %v", round, err)
			}
		}
		var n int
		if err := open(t, path).SQL().QueryRow(`SELECT count(*) FROM schema_migrations`).Scan(&n); err != nil ||
			n != len(store.Migrations()) {
			t.Fatalf("round %d: %d migrations recorded (%v)", round, n, err)
		}
	}
}

type applied struct {
	Version int
	Name    string
	Sum     []byte
	At      int64
}

func history(t *testing.T, db *store.DB) []applied {
	t.Helper()
	rows, err := db.SQL().Query(`SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []applied
	for rows.Next() {
		var a applied
		if err := rows.Scan(&a.Version, &a.Name, &a.Sum, &a.At); err != nil {
			t.Fatal(err)
		}
		out = append(out, a)
	}
	return out
}

func tables(t *testing.T, db *store.DB) []string {
	t.Helper()
	rows, err := db.SQL().Query(`SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var n string
		if err := rows.Scan(&n); err != nil {
			t.Fatal(err)
		}
		out = append(out, n)
	}
	sort.Strings(out)
	return out
}

func TestMigrationsFreshDatabase(t *testing.T) {
	path := filepath.Join(t.TempDir(), "cp.db")
	db := open(t, path)
	v, err := db.SchemaVersion(context.Background())
	if err != nil || v != len(store.Migrations()) {
		t.Fatalf("version %d %v", v, err)
	}
	want := []string{"allowlist", "audit_events", "enrollments", "entitlement_overrides", "inventories", "lock_machines", "lock_rosters", "lock_statements", "login_attempts",
		"machine_grants", "machine_keys", "machines", "memberships", "relay_handles", "relay_meter", "relay_usage", "reports", "schema_migrations",
		"sealed_docs", "sealed_keys", "sealed_wraps", "sessions", "shares", "signing_keys", "tab_session_keys", "tab_sessions", "tenants", "user_identities", "users", "workspaces"}
	if got := tables(t, db); !reflect.DeepEqual(got, want) {
		t.Fatalf("tables %v", got)
	}
	fi, err := os.Stat(path)
	if err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("database mode %v %v", fi.Mode(), err)
	}
	var fk int
	if err := db.SQL().QueryRow(`PRAGMA foreign_keys`).Scan(&fk); err != nil || fk != 1 {
		t.Fatalf("foreign_keys = %d %v", fk, err)
	}
}

func TestMigrationsForwardOnly(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "cp.db")
	db := open(t, path)
	steps := store.Migrations()

	next := append(append([]store.Migration(nil), steps...),
		store.Migration{Version: len(steps) + 1, Name: "test step", SQL: `CREATE TABLE extra (x INTEGER) STRICT`})
	if err := store.Migrate(ctx, db.SQL(), next); err != nil {
		t.Fatal(err)
	}
	if err := store.Migrate(ctx, db.SQL(), next); err != nil {
		t.Fatal(err)
	}
	if h := history(t, db); len(h) != len(next) {
		t.Fatalf("history %v", h)
	}
	if err := store.Migrate(ctx, db.SQL(), steps); !errors.Is(err, store.ErrNewerSchema) {
		t.Fatalf("older code on a newer database: %v", err)
	}
	// Only the comment changed, carrying the checksum the database holds: accepted.
	reworded := append([]store.Migration(nil), next...)
	reworded[0].SQL += "\n-- reworded"
	if err := store.Migrate(ctx, db.SQL(), reworded); err != nil {
		t.Fatalf("reworded comment with its shipped checksum: %v", err)
	}
	// A comment change counts as much as a statement for a step without a shipped
	// checksum.
	for name, edit := range map[string]func(m *store.Migration){
		"shipped value changed":       func(m *store.Migration) { m.Shipped = strings.Repeat("00", 32) },
		"comment of a step without":   func(m *store.Migration) { m.SQL += "\n-- edited" },
		"statement of a step without": func(m *store.Migration) { m.SQL = `CREATE TABLE other (x INTEGER) STRICT` },
	} {
		edited := append([]store.Migration(nil), next...)
		if name == "shipped value changed" {
			edit(&edited[0])
		} else {
			edit(&edited[len(edited)-1])
		}
		if err := store.Migrate(ctx, db.SQL(), edited); !errors.Is(err, store.ErrSchemaHistory) {
			t.Fatalf("edited history (%s): %v", name, err)
		}
	}
	bad := append(append([]store.Migration(nil), next...),
		store.Migration{Version: len(next) + 1, Name: "broken", SQL: `CREATE TABLE half (x INTEGER); SELECT * FROM missing_table;`})
	if err := store.Migrate(ctx, db.SQL(), bad); err == nil {
		t.Fatal("broken step applied")
	}
	var n int
	if err := db.SQL().QueryRow(`SELECT count(*) FROM sqlite_schema WHERE name = 'half'`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("partial step left table: %d %v", n, err)
	}
	if h := history(t, db); len(h) != len(next) {
		t.Fatalf("broken step recorded: %v", h)
	}
}

// Its sign-in time, never later, so no session becomes fresher than it was.
func TestMigration4ExistingSessions(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "cp.db")
	db := open(t, path)
	steps := store.Migrations()
	db.Close()
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	old, err := sql.Open("sqlite", "file:"+path)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	if err := store.Migrate(ctx, old, steps[:3]); err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		`INSERT INTO users (id, issuer, subject, status, created_at) VALUES ('u_1', 'https://i.test', 's', 'active', 1)`,
		`INSERT INTO sessions (token_hash, sid, user_id, auth_time, created_at, last_seen_at, idle_expires_at, absolute_expires_at)
			VALUES (x'01', 'sid-a', 'u_1', 5000, 4000, 4100, 9000, 9000)`,
		`INSERT INTO sessions (token_hash, sid, user_id, auth_time, created_at, last_seen_at, idle_expires_at, absolute_expires_at)
			VALUES (x'02', 'sid-b', 'u_1', NULL, 4200, 4200, 9000, 9000)`,
	} {
		if _, err := old.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	old.Close()
	db = open(t, path)
	for sid, want := range map[string]int64{"sid-a": 4000, "sid-b": 4200} {
		s, err := db.LiveSessionBySID(ctx, sid, time.Unix(4300, 0))
		if err != nil {
			t.Fatal(err)
		}
		if s.LastAuthAt.Unix() != want || s.CreatedNetwork != "" || s.CreatedAgent != "" {
			t.Fatalf("%s after migration: last_auth_at %d (want the sign-in time %d), %q %q",
				sid, s.LastAuthAt.Unix(), want, s.CreatedNetwork, s.CreatedAgent)
		}
	}
}

// Runs on every /v1/me: must use the (tenant_id, type, at) index, not scan.
func TestMachineNoticesUseTheIndex(t *testing.T) {
	db := open(t, filepath.Join(t.TempDir(), "cp.db"))
	rows, err := db.SQL().Query(`EXPLAIN QUERY PLAN `+store.MachineNoticesSQL(), "t_1", 0, 0, 20)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var plan []string
	for rows.Next() {
		var id, parent, notused int
		var detail string
		if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
			t.Fatal(err)
		}
		plan = append(plan, detail)
	}
	uses := 0
	for _, d := range plan {
		if strings.HasPrefix(d, "SCAN") && !strings.Contains(d, "USING") {
			t.Fatalf("the notices query scans a table: %v", plan)
		}
		if strings.Contains(d, "audit_events_tenant_type_at") {
			uses++
		}
	}
	if uses < 3 {
		t.Fatalf("the notices query does not read through the index everywhere: %v", plan)
	}
}

// Runs on every read of the machine list: one account's removals, not every account's.
func TestRemovedByThemselvesUsesTheIndex(t *testing.T) {
	db := open(t, filepath.Join(t.TempDir(), "cp.db"))
	var id, parent, notused int
	var detail string
	if err := db.SQL().QueryRow(`EXPLAIN QUERY PLAN `+store.RemovedByThemselvesSQL, "t_1", "machine.revoked", store.RemovedByMachine).
		Scan(&id, &parent, &notused, &detail); err != nil {
		t.Fatal(err)
	}
	if want := "audit_events_tenant_type_at (tenant_id=? AND type=?)"; !strings.Contains(detail, want) {
		t.Fatalf("the plan is %q, want %s", detail, want)
	}
}

// Runs on every /v1/me of a long session: the answers of ten minutes, not every account's ever.
func TestTrustGivenUsesTheIndex(t *testing.T) {
	db := open(t, filepath.Join(t.TempDir(), "cp.db"))
	rows, err := db.SQL().Query(`EXPLAIN QUERY PLAN `+store.TrustGivenSQL, "session.trusted", 0, 600, "sid-1")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var plan []string
	for rows.Next() {
		var id, parent, notused int
		var detail string
		if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
			t.Fatal(err)
		}
		plan = append(plan, detail)
	}
	if want := "audit_events_tenant_type_at (tenant_id=? AND type=? AND at>? AND at<?)"; !strings.Contains(strings.Join(plan, "\n"), want) {
		t.Fatalf("the plan is %q, want %s", plan, want)
	}
}

func TestOpenRefusesNewerDatabase(t *testing.T) {
	path := filepath.Join(t.TempDir(), "cp.db")
	db := open(t, path)
	if _, err := db.SQL().Exec(`INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (99, 'future', x'00', 0)`); err != nil {
		t.Fatal(err)
	}
	db.Close()
	if _, err := store.Open(context.Background(), path); !errors.Is(err, store.ErrNewerSchema) {
		t.Fatalf("open: %v", err)
	}
}

func approvedEnrollment(t *testing.T, db *store.DB, now time.Time) ed25519.PublicKey {
	t.Helper()
	ctx := context.Background()
	u, tn, _, err := db.SignInUser(ctx, store.Identity{Issuer: "https://i.test", Subject: "s"}, store.Admission{Open: true}, "u_1", "t_1", "Personal", now)
	if err != nil {
		t.Fatal(err)
	}
	pub, _, _ := ed25519.GenerateKey(rand.Reader)
	h := func(s string) []byte { x := sha256.Sum256([]byte(s)); return x[:] }
	if err := db.CreateEnrollment(ctx, store.Enrollment{
		ID: "e_1", DeviceCodeHash: h("dc"), UserCodeHash: h("uc"), DevicePub: pub, EnrollChallenge: h("ch"),
		HintHostname: "laptop", StartIP: "192.0.2.1", StartNet: "192.0.2.1", PollInterval: 5 * time.Second, CreatedAt: now,
		ExpiresAt: now.Add(10 * time.Minute),
	}, 3, audit.Event{Type: audit.EnrollmentStarted}); err != nil {
		t.Fatal(err)
	}
	if err := db.ApproveEnrollment(ctx, store.Approval{
		EnrollmentID: "e_1", TenantID: tn.ID, ApproverUserID: u.ID, Alias: "box", Now: now,
	}, audit.Event{Type: audit.EnrollmentApproved}); err != nil {
		t.Fatal(err)
	}
	return pub
}

func confirmConcurrently(t *testing.T, db *store.DB, now time.Time, n int) (ok int) {
	t.Helper()
	var wg sync.WaitGroup
	var mu sync.Mutex
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := db.ConfirmEnrollment(context.Background(), store.Confirmation{
				EnrollmentID: "e_1", NewMachineID: fmt.Sprintf("m_%d", i), ContinuityHash: []byte{byte(i)}, Now: now,
			})
			mu.Lock()
			defer mu.Unlock()
			switch {
			case err == nil:
				ok++
			case errors.Is(err, store.ErrConflict):
			default:
				t.Errorf("confirm %d: %v", i, err)
			}
		}()
	}
	wg.Wait()
	return ok
}

func machines(t *testing.T, db *store.DB) int {
	t.Helper()
	var n int
	if err := db.SQL().QueryRow(`SELECT count(*) FROM machines`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// Leaves the conditional consume as the only guard.
func dropUniqueKeys(t *testing.T, db *store.DB) {
	t.Helper()
	for _, q := range []string{
		`DROP INDEX machines_public_key`,
		`ALTER TABLE machine_keys RENAME TO machine_keys_old`,
		`CREATE TABLE machine_keys (public_key BLOB, machine_id TEXT, key_version INTEGER, state TEXT, added_at INTEGER)`,
	} {
		if _, err := db.SQL().Exec(q); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
}

func TestConcurrentConfirm(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	t.Run("both guards", func(t *testing.T) {
		db := open(t, filepath.Join(t.TempDir(), "cp.db"))
		approvedEnrollment(t, db, now)
		if ok := confirmConcurrently(t, db, now, 8); ok != 1 || machines(t, db) != 1 {
			t.Fatalf("%d confirms succeeded, %d machines", ok, machines(t, db))
		}
	})
	t.Run("conditional update alone (unique keys dropped)", func(t *testing.T) {
		db := open(t, filepath.Join(t.TempDir(), "cp.db"))
		approvedEnrollment(t, db, now)
		dropUniqueKeys(t, db)
		if ok := confirmConcurrently(t, db, now, 8); ok != 1 || machines(t, db) != 1 {
			t.Fatalf("%d confirms succeeded, %d machines", ok, machines(t, db))
		}
	})
	t.Run("unique key alone (unconditional update)", func(t *testing.T) {
		db := open(t, filepath.Join(t.TempDir(), "cp.db"))
		approvedEnrollment(t, db, now)
		restore := store.UnconditionalConsume()
		defer restore()
		if ok := confirmConcurrently(t, db, now, 8); ok != 1 || machines(t, db) != 1 {
			t.Fatalf("%d confirms succeeded, %d machines", ok, machines(t, db))
		}
	})
	t.Run("control: with neither guard the race creates several machines", func(t *testing.T) {
		db := open(t, filepath.Join(t.TempDir(), "cp.db"))
		approvedEnrollment(t, db, now)
		dropUniqueKeys(t, db)
		restore := store.UnconditionalConsume()
		defer restore()
		if confirmConcurrently(t, db, now, 8); machines(t, db) < 2 {
			t.Fatalf("%d machines: the test cannot see the attack", machines(t, db))
		}
	})
	t.Run("expired or unapproved enrollments are not consumed", func(t *testing.T) {
		db := open(t, filepath.Join(t.TempDir(), "cp.db"))
		approvedEnrollment(t, db, now)
		if _, err := db.ConfirmEnrollment(context.Background(), store.Confirmation{
			EnrollmentID: "e_1", NewMachineID: "m_x", Now: now.Add(10 * time.Minute),
		}); !errors.Is(err, store.ErrConflict) {
			t.Fatalf("expired: %v", err)
		}
		if _, err := db.ConfirmEnrollment(context.Background(), store.Confirmation{
			EnrollmentID: "e_nope", NewMachineID: "m_y", Now: now,
		}); !errors.Is(err, store.ErrConflict) {
			t.Fatalf("unknown: %v", err)
		}
	})
}

func TestAuditRefusesFreeText(t *testing.T) {
	db := open(t, filepath.Join(t.TempDir(), "cp.db"))
	ctx := context.Background()
	for name, e := range map[string]audit.Event{
		"unknown type":     {Type: "user.said_hello"},
		"text reason":      {Type: audit.SignInFailed, Reason: "Bad token eyJhbGciOi..."},
		"id with space":    {Type: audit.SignInFailed, ActorID: "alice smith"},
		"ip with payload":  {Type: audit.SignInFailed, ClientIP: "1.2.3.4; DROP"},
		"reason too large": {Type: audit.SignInFailed, Reason: string(make([]byte, 65))},
		"value too large":  {Type: audit.EntitlementSet, Reason: "relay=" + strings.Repeat("9", 59)},
		"value with space": {Type: audit.EntitlementSet, Reason: "relay=7 GB"},
		"value with text":  {Type: audit.EntitlementSet, Reason: "relay=7GB;rm"},
		"two values":       {Type: audit.EntitlementSet, Reason: "relay=7=GB"},
		"value alone":      {Type: audit.EntitlementSet, Reason: "=7GB"},
		"empty value":      {Type: audit.EntitlementSet, Reason: "relay="},
		"capital code":     {Type: audit.EntitlementSet, Reason: "Relay=7GB"},
	} {
		if err := db.Record(ctx, e); err == nil {
			t.Errorf("%s recorded", name)
		}
	}
	if err := db.Record(ctx, audit.Event{Type: audit.SignInFailed, Reason: "id_token.nonce", ClientIP: "2001:db8::1"}); err != nil {
		t.Fatal(err)
	}
	if err := db.Record(ctx, audit.Event{Type: audit.EntitlementSet, Reason: "relay=20GB"}); err != nil {
		t.Fatal(err)
	}
	evs, err := db.AuditEvents(ctx, "")
	if err != nil || len(evs) != 2 {
		t.Fatalf("%v %v", evs, err)
	}
}

func hostnameAndAddress(t *testing.T, db *store.DB) (host, ip string) {
	t.Helper()
	if err := db.SQL().QueryRow(`SELECT hint_hostname, start_ip FROM enrollments WHERE id = 'e_1'`).Scan(&host, &ip); err != nil {
		t.Fatal(err)
	}
	return host, ip
}

// The approval page needs them; a finished enrollment does not, and a
// confirmed one is never pruned.
func TestFinishedEnrollmentKeepsNoHostnameOrAddress(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	t.Run("confirmed", func(t *testing.T) {
		db := open(t, filepath.Join(t.TempDir(), "cp.db"))
		approvedEnrollment(t, db, now)
		if h, ip := hostnameAndAddress(t, db); h != "laptop" || ip != "192.0.2.1" {
			t.Fatalf("approved row: %q %q", h, ip)
		}
		if _, err := db.ConfirmEnrollment(context.Background(), store.Confirmation{
			EnrollmentID: "e_1", NewMachineID: "m_1", ContinuityHash: []byte{1}, Now: now,
		}); err != nil {
			t.Fatal(err)
		}
		if h, ip := hostnameAndAddress(t, db); h != "" || ip != "" {
			t.Fatalf("confirmed row keeps %q %q", h, ip)
		}
	})
	t.Run("denied", func(t *testing.T) {
		db := open(t, filepath.Join(t.TempDir(), "cp.db"))
		approvedEnrollment(t, db, now)
		if err := db.DenyEnrollment(context.Background(), "e_1", now, audit.Event{Type: audit.EnrollmentDenied}); err != nil {
			t.Fatal(err)
		}
		if h, ip := hostnameAndAddress(t, db); h != "" || ip != "" {
			t.Fatalf("denied row keeps %q %q", h, ip)
		}
	})
}

func TestAuditKeepsTheNetworkNotTheAddress(t *testing.T) {
	db := open(t, filepath.Join(t.TempDir(), "cp.db"))
	ctx := context.Background()
	for ip, want := range map[string]string{
		"198.51.100.7":    "198.51.100.0/24",
		"2001:db8:1:2::5": "2001:db8:1::/48",
		"198.51.100.0/24": "198.51.100.0/24",
	} {
		if err := db.Record(ctx, audit.Event{Type: audit.SignInFailed, Reason: "id_token.nonce", ClientIP: ip}); err != nil {
			t.Fatal(err)
		}
		var got string
		if err := db.SQL().QueryRow(`SELECT client_ip FROM audit_events ORDER BY id DESC LIMIT 1`).Scan(&got); err != nil {
			t.Fatal(err)
		}
		if got != want {
			t.Errorf("%s stored as %q, want %q", ip, got, want)
		}
	}
}
