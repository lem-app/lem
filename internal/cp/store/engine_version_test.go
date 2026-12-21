// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store_test

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/store"
)

func TestMigration10EngineVersion(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "cp.db")
	steps := store.Migrations()
	if len(steps) < 10 || steps[9].Version != 10 {
		t.Fatalf("migration 10 missing: %d steps", len(steps))
	}
	// As a binary before this step left it, with a machine seen once.
	old, err := sql.Open("sqlite", "file:"+path)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	if err := store.Migrate(ctx, old, steps[:9]); err != nil {
		t.Fatal(err)
	}
	pub := make([]byte, 32)
	pub[0] = 1
	if _, err := old.Exec(`INSERT INTO machines (id, tenant_id, owner_user_id, alias, public_key, key_version, status,
		enrollment_id, enrolled_at, last_seen_at) VALUES ('m_1', 't_1', 'u_1', 'box', ?, 3, 'active', 'e_1', 1000, 2000)`, pub); err != nil {
		t.Fatal(err)
	}
	old.Close()

	db := open(t, path)
	m, err := db.MachineByID(ctx, "m_1")
	if err != nil {
		t.Fatal(err)
	}
	if m.EngineVersion != "" || m.Alias != "box" || m.KeyVersion != 3 || m.LastSeenAt == nil || m.LastSeenAt.Unix() != 2000 {
		t.Fatalf("after migration 10: %+v", m)
	}

	// Reopened as after a control plane restart, for a machine now offline.
	if err := db.RecordHello(ctx, "m_1", "lem-0.1.3", time.Unix(3000, 0)); err != nil {
		t.Fatal(err)
	}
	db.Close()
	db = open(t, path)
	ms, err := db.MachinesByTenant(ctx, "t_1")
	if err != nil {
		t.Fatal(err)
	}
	if len(ms) != 1 || ms[0].EngineVersion != "lem-0.1.3" || ms[0].LastSeenAt == nil || ms[0].LastSeenAt.Unix() != 3000 {
		t.Fatalf("after a restart: %+v", ms)
	}
	if err := db.RecordHello(ctx, "m_1", "lem-0.1.4", time.Unix(4000, 0)); err != nil {
		t.Fatal(err)
	}
	if m, err := db.MachineByID(ctx, "m_1"); err != nil || m.EngineVersion != "lem-0.1.4" {
		t.Fatalf("second hello: %+v %v", m, err)
	}
}
