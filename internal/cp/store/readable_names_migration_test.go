// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store_test

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/canary"
	"github.com/lem-app/lem/internal/cp/store"
)

func databaseFiles(t *testing.T, path string) map[string][]byte {
	t.Helper()
	files, err := filepath.Glob(path + "*")
	if err != nil {
		t.Fatal(err)
	}
	out := map[string][]byte{}
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		out[filepath.Base(f)] = b
	}
	return out
}

func TestMigration23LeavesNoReadableName(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "cp.db")
	old := at19(t, path)
	if err := store.Migrate(ctx, old, store.Migrations()[:22]); err != nil {
		t.Fatal(err)
	}
	const earlier, last, broken = "canary-earlier-7731", "canary-last-90e2", "canary-broken-5f1c"
	put := func(machine, resources string) {
		t.Helper()
		if _, err := old.Exec(`UPDATE inventories SET resources = ? WHERE machine_id = ?`, resources, machine); err != nil {
			t.Fatal(err)
		}
	}
	list := func(label string) string {
		return `[{"ref":{"kind":"terminal","id":"` + term1 + `"},"label":"` + label + `","created_at":1767225600123,"state":"running"},` +
			`{"ref":{"kind":"app","id":"` + app1 + `"},"label":"` + label + `","name":"c2VhbGVk","upstream":{"kind":"http","port":5173,"family":"v4"}}]`
	}
	// Longer than what follows, so that pages of it are left free.
	put("m_0", list(strings.Repeat(earlier, 2000)))
	put("m_0", list(last))
	put("m_2", `[{"label":"`+broken+`"`)
	for _, name := range []string{earlier, last, broken} {
		if len(canary.In(databaseFiles(t, path), name)) == 0 {
			t.Fatalf("the search does not find %q before the migration", name)
		}
	}

	db := open(t, path)
	for _, name := range []string{earlier, last, broken} {
		if in := canary.In(databaseFiles(t, path), name); len(in) != 0 {
			t.Errorf("%q is still in %v", name, in)
		}
	}
	want := strings.Replace(strings.Replace(list(last), last, "Terminal", 1), last, "App", 1)
	for machine, want := range map[string]string{"m_0": want, "m_2": "[]"} {
		if inv, err := db.InventoryOf(ctx, machine); err != nil || string(inv.Resources) != want {
			t.Errorf("%s: %s %v, want %s", machine, inv.Resources, err, want)
		}
	}
}

// A reader keeps what it can still read in the WAL: until it is gone the names are too, and the
// migration is not done.
func TestMigration23IsNotDoneWhileAReaderKeepsTheNames(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "cp.db")
	old := at19(t, path)
	if err := store.Migrate(ctx, old, store.Migrations()[:22]); err != nil {
		t.Fatal(err)
	}
	const name = "canary-kept-4c17"
	if _, err := old.Exec(`UPDATE inventories SET resources = ? WHERE machine_id = 'm_0'`,
		`[{"ref":{"kind":"terminal","id":"`+term1+`"},"label":"`+name+`"}]`); err != nil {
		t.Fatal(err)
	}
	connect := func(params string) *sql.DB {
		t.Helper()
		db, err := sql.Open("sqlite", "file:"+path+"?_pragma=busy_timeout(100)"+params)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { db.Close() })
		return db
	}
	reader, err := connect("").Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Rollback() //nolint:errcheck // a no-op after the test's own
	var n int
	if err := reader.QueryRow(`SELECT count(*) FROM inventories`).Scan(&n); err != nil {
		t.Fatal(err)
	}

	db := connect("&_txlock=immediate")
	if err := store.Migrate(ctx, db, store.Migrations()); err == nil || !strings.Contains(err.Error(), "another process is reading the database") {
		t.Fatalf("with a reader: %v", err)
	}
	var version int
	if err := db.QueryRow(`SELECT max(version) FROM schema_migrations`).Scan(&version); err != nil || version != 22 {
		t.Fatalf("with a reader the database is at %d %v", version, err)
	}
	if len(canary.In(databaseFiles(t, path), name)) == 0 {
		t.Fatal("the reader kept no name: this proves nothing")
	}

	if err := reader.Rollback(); err != nil {
		t.Fatal(err)
	}
	if err := store.Migrate(ctx, db, store.Migrations()); err != nil {
		t.Fatalf("once the reader is gone: %v", err)
	}
	if in := canary.In(databaseFiles(t, path), name); len(in) != 0 {
		t.Fatalf("the name is still in %v", in)
	}
}

// Others that open the database at the same time checkpoint it too, for as long as they take.
func TestAnotherCheckpointIsNotTakenForAReader(t *testing.T) {
	const patience = 150 * time.Millisecond
	began := time.Now()
	if err := store.Emptied(context.Background(), patience, time.Hour, func() (busy, frames int, err error) {
		if time.Since(began) < 4*patience {
			return 1, -1, nil
		}
		return 0, 0, nil
	}); err != nil {
		t.Errorf("while another checkpoint ran: %v", err)
	}
	if err := store.Emptied(context.Background(), patience, time.Hour, func() (busy, frames int, err error) { return 1, 3, nil }); err == nil {
		t.Error("done with a reader there")
	}
}

func TestTheWaitForAnotherCheckpointEnds(t *testing.T) {
	logs := captureLog(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	err := store.Emptied(ctx, time.Hour, 300*time.Millisecond, func() (busy, frames int, err error) { return 1, -1, nil })
	if err == nil || !strings.Contains(err.Error(), "another process has been checkpointing the database") {
		t.Errorf("%v", err)
	}
	if n := strings.Count(logs.String(), "waiting while another process checkpoints the database"); n != 1 {
		t.Errorf("said %d times that it waits:\n%s", n, logs)
	}
}

// Of two that ask while a third writes, one waits for the writer, and the other is told of the checkpoint.
func TestSQLiteCountsNoFramesWhileAnotherCheckpoints(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "cp.db")
	writer, err := open(t, path).SQL().Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Rollback() //nolint:errcheck // a no-op after the test's own
	type answer struct {
		busy, frames int
		err          error
	}
	answers := make(chan answer, 2)
	for range 2 {
		db, err := sql.Open("sqlite", "file:"+path+"?_pragma=busy_timeout(60000)")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { db.Close() })
		conn, err := db.Conn(ctx)
		if err != nil {
			t.Fatal(err)
		}
		go func() {
			busy, frames, err := store.Checkpoint(ctx, conn)
			answers <- answer{busy, frames, err}
		}()
	}
	if a := <-answers; a != (answer{1, -1, nil}) {
		t.Errorf("beside another checkpoint: %+v", a)
	}
	if err := writer.Rollback(); err != nil {
		t.Fatal(err)
	}
	if a := <-answers; a.busy != 0 || a.err != nil {
		t.Errorf("once the writer is gone: %+v", a)
	}
}
