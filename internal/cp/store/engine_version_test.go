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
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"path/filepath"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/store"
)

// Migration 10 gives every existing machine an empty engine version and
// changes nothing else of it; a hello's version is kept across a restart.
func TestMigration10EngineVersion(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "cp.db")
	steps := store.Migrations()
	if len(steps) < 10 || steps[9].Version != 10 {
		t.Fatalf("migration 10 missing: %d steps", len(steps))
	}
	// The database at version 9, as a binary before this step left it, with
	// a machine seen once.
	old, err := sql.Open("sqlite", "file:"+path) // the driver the store registers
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

	// A hello records the version and the time; the store reopened (the
	// control plane restarted) still has both, for a machine now offline.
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
	// A later hello replaces it.
	if err := db.RecordHello(ctx, "m_1", "lem-0.1.4", time.Unix(4000, 0)); err != nil {
		t.Fatal(err)
	}
	if m, err := db.MachineByID(ctx, "m_1"); err != nil || m.EngineVersion != "lem-0.1.4" {
		t.Fatalf("second hello: %+v %v", m, err)
	}
}

// A re-key forgets the old key's engine version: the new key's engine has
// not said hello yet.
func TestRekeyClearsEngineVersion(t *testing.T) {
	ctx := context.Background()
	now := time.Unix(1_800_000_000, 0)
	db := open(t, filepath.Join(t.TempDir(), "cp.db"))
	approvedEnrollment(t, db, now)
	m, err := db.ConfirmEnrollment(ctx, store.Confirmation{EnrollmentID: "e_1", NewMachineID: "m_1",
		ContinuityHash: []byte{1}, Now: now})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.RecordHello(ctx, m.ID, "lem-0.1.3", now); err != nil {
		t.Fatal(err)
	}
	pub, _, _ := ed25519.GenerateKey(rand.Reader)
	h := func(s string) []byte { x := sha256.Sum256([]byte(s)); return x[:] }
	if err := db.CreateEnrollment(ctx, store.Enrollment{
		ID: "e_2", DeviceCodeHash: h("dc2"), UserCodeHash: h("uc2"), DevicePub: pub, EnrollChallenge: h("ch2"),
		StartIP: "192.0.2.1", StartNet: "192.0.2.1", PollInterval: 5 * time.Second, CreatedAt: now,
		ExpiresAt: now.Add(10 * time.Minute),
	}, 3, audit.Event{Type: audit.EnrollmentStarted}); err != nil {
		t.Fatal(err)
	}
	if err := db.ApproveEnrollment(ctx, store.Approval{
		EnrollmentID: "e_2", TenantID: m.TenantID, ApproverUserID: m.OwnerUserID, Alias: "box", ReplacesMachineID: m.ID, Now: now,
	}, audit.Event{Type: audit.EnrollmentApproved}); err != nil {
		t.Fatal(err)
	}
	re, err := db.ConfirmEnrollment(ctx, store.Confirmation{EnrollmentID: "e_2", NewMachineID: "m_unused",
		ContinuityHash: []byte{2}, Now: now})
	if err != nil {
		t.Fatal(err)
	}
	if re.ID != m.ID || re.KeyVersion != 2 || re.EngineVersion != "" {
		t.Fatalf("re-keyed: %+v", re)
	}
}
