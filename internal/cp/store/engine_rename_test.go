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
	"bytes"
	"context"
	"database/sql"
	"path/filepath"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/store"
)

// Migration 12 on a version-11 database holding what production can: a
// machine with a version and one without, an enrollment with a version
// hint and one without, and audit events with the old refusal reason, with
// other reasons, and the old reason on another type. Every value survives
// under the new column names; only enrollment.denied's 'agent_rejected'
// becomes 'engine_rejected'; nothing else changes.
func TestMigration12EngineRename(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "cp.db")
	steps := store.Migrations()
	if len(steps) < 12 || steps[11].Version != 12 {
		t.Fatalf("migration 12 missing: %d steps", len(steps))
	}
	old, err := sql.Open("sqlite", "file:"+path) // the driver the store registers
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	if err := store.Migrate(ctx, old, steps[:11]); err != nil {
		t.Fatal(err)
	}
	for i, v := range []string{"lem-0.1.3", ""} {
		pub := make([]byte, 32)
		pub[0] = byte(i + 1)
		if _, err := old.Exec(`INSERT INTO machines (id, tenant_id, owner_user_id, alias, public_key, key_version, status,
			enrollment_id, enrolled_at, agent_version) VALUES (?, 't_1', 'u_1', ?, ?, 1, 'active', ?, 1000, ?)`,
			"m_"+string(rune('1'+i)), "box"+string(rune('1'+i)), pub, "e_"+string(rune('1'+i)), v); err != nil {
			t.Fatal(err)
		}
	}
	for i, v := range []string{"0.1.3", ""} {
		b := func(c byte) []byte { return bytes.Repeat([]byte{c + byte(i)}, 32) }
		if _, err := old.Exec(`INSERT INTO enrollments (id, device_code_hash, user_code_hash, device_pub, enroll_challenge,
			hint_hostname, hint_os, hint_agent_version, start_ip, start_net, status, poll_interval, created_at, expires_at)
			VALUES (?, ?, ?, ?, ?, 'host', 'linux', ?, '192.0.2.1', '192.0.2.0/24', 'denied', 5, 1000, 2000)`,
			"e_"+string(rune('1'+i)), b(1), b(10), b(20), b(30), v); err != nil {
			t.Fatal(err)
		}
	}
	events := []struct{ typ, reason string }{
		{"enrollment.denied", "agent_rejected"}, {"enrollment.denied", "agent_rejected"},
		{"enrollment.denied", "approver_disabled"}, {"enrollment.denied", ""},
		{"enrollment.bad_confirm", "agent_rejected"}, {"session.revoked", "logout"},
	}
	for i, e := range events {
		var reason any
		if e.reason != "" {
			reason = e.reason
		}
		if _, err := old.Exec(`INSERT INTO audit_events (at, type, tenant_id, reason) VALUES (?, ?, 't_1', ?)`,
			1000+i, e.typ, reason); err != nil {
			t.Fatal(err)
		}
	}
	old.Close()

	db := open(t, path)
	for id, want := range map[string]string{"m_1": "lem-0.1.3", "m_2": ""} {
		m, err := db.MachineByID(ctx, id)
		if err != nil || m.EngineVersion != want || m.KeyVersion != 1 || m.Status != "active" {
			t.Fatalf("machine %s after migration 12: %+v %v", id, m, err)
		}
	}
	for i, want := range []string{"0.1.3", ""} {
		e, err := db.EnrollmentByDeviceCode(ctx, bytes.Repeat([]byte{1 + byte(i)}, 32))
		if err != nil || e.HintEngineVersion != want || e.HintHostname != "host" || e.HintOS != "linux" {
			t.Fatalf("enrollment %d after migration 12: %+v %v", i, e, err)
		}
	}
	evs, err := db.AuditEvents(ctx, "")
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"engine_rejected", "engine_rejected", "approver_disabled", "", "agent_rejected", "logout"}
	if len(evs) != len(want) {
		t.Fatalf("%d events", len(evs))
	}
	for i, e := range evs {
		if string(e.Type) != events[i].typ || e.Reason != want[i] {
			t.Errorf("event %d: %s %q, want %s %q", i, e.Type, e.Reason, events[i].typ, want[i])
		}
	}
	// A hello after the step writes the renamed column.
	if err := db.RecordHello(ctx, "m_2", "lem-0.1.4", time.Unix(3000, 0)); err != nil {
		t.Fatal(err)
	}
	if m, err := db.MachineByID(ctx, "m_2"); err != nil || m.EngineVersion != "lem-0.1.4" {
		t.Fatalf("hello after migration 12: %+v %v", m, err)
	}
}
