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
	"database/sql"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/entitlements"
	"github.com/lem-app/lem/internal/cp/relay"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/turn"
)

// Migration 18 on a version-17 database holding relay handles, a meter
// stream and two months of one user's usage: every handle becomes an own
// handle, every month's bytes the own pool's, nothing else changes (the
// meter's stream and seen_at survive, so a restart keeps its liveness),
// and the shared pool starts empty. Each relay override the operator set
// is copied to relay_shared (SECURE, PR #250 review S2-1): a user cut to
// relay=0 before the step relays nothing through shares after it, and a
// raised one keeps it there too. A relay_shared row already there (an
// operator's, set by an admin command that knew the key) is kept, and
// the step does not fail on it (review N-2). Afterwards a report charges each pool of
// a user apart, through the handle's pool, and the clamp applies per
// pool.
func TestMigration18RelayPools(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "cp.db")
	steps := store.Migrations()
	if len(steps) < 18 || steps[17].Version != 18 {
		t.Fatalf("migration 18 missing: %d steps", len(steps))
	}
	old, err := sql.Open("sqlite", "file:"+path)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	if err := store.Migrate(ctx, old, steps[:17]); err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		`INSERT INTO users (id, issuer, subject, email, display_name, status, created_at) VALUES
			('u_1', 'https://i.test', 's1', 'a@example.test', 'A', 'active', 1000),
			('u_2', 'https://i.test', 's2', 'b@example.test', 'B', 'active', 1000)`,
		`INSERT INTO relay_handles (handle, user_id) VALUES ('aaaaaaaaaaaaaaaa', 'u_1'), ('bbbbbbbbbbbbbbbb', 'u_2')`,
		`INSERT INTO relay_usage (user_id, month, bytes) VALUES ('u_1', '2026-11', 7), ('u_1', '2026-12', 123), ('u_2', '2026-12', 9)`,
		`INSERT INTO relay_meter (coturn_boot, seq, seen_at) VALUES ('0123456789abcdef0123456789abcdef', 41, 1796083200)`,
		`INSERT INTO users (id, issuer, subject, email, display_name, status, created_at) VALUES
			('u_3', 'https://i.test', 's3', 'c@example.test', 'C', 'active', 1000)`,
		`INSERT INTO entitlement_overrides (user_id, key, value, set_at, note) VALUES
			('u_1', 'relay', 0, 1500, 'abuse report r_1'),
			('u_2', 'relay', 100000000000, 1600, 'conference demo'),
			('u_2', 'guest_connections', 3, 1700, 'other key'),
			('u_2', 'relay_shared', 5, 1650, 'set before the step'),
			('u_3', 'relay', -1, 1800, 'trusted')`,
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
	for _, c := range []struct {
		user, pool, month string
		want              int64
	}{
		{"u_1", "own", "2026-11", 7}, {"u_1", "own", "2026-12", 123}, {"u_2", "own", "2026-12", 9},
		{"u_1", "shared", "2026-12", 0}, {"u_2", "shared", "2026-12", 0},
	} {
		if n, err := db.RelayUsage(ctx, c.user, c.pool, c.month); err != nil || n != c.want {
			t.Fatalf("%s %s %s after migration 18: %d %v, want %d", c.user, c.pool, c.month, n, err, c.want)
		}
	}
	hs, err := db.RelayHandleUsage(ctx, "2026-12")
	if err != nil {
		t.Fatal(err)
	}
	want := []store.RelayHandle{{Handle: "aaaaaaaaaaaaaaaa", UserID: "u_1", Pool: "own", Bytes: 123},
		{Handle: "bbbbbbbbbbbbbbbb", UserID: "u_2", Pool: "own", Bytes: 9}}
	if !reflect.DeepEqual(hs, want) {
		t.Fatalf("handles after migration 18: %+v", hs)
	}
	if seen, err := db.RelayMeterSeen(ctx); err != nil || seen.Unix() != 1796083200 {
		t.Fatalf("the meter's last report after migration 18: %v %v", seen, err)
	}
	// Every relay override is now a relay_shared one too, the same value,
	// its note saying where it came from; no other key is copied.
	type ov struct {
		user, key string
		value     int64
		at        int64
		note      string
	}
	rows, err := db.SQL().Query(`SELECT user_id, key, value, set_at, note FROM entitlement_overrides ORDER BY user_id, key`)
	if err != nil {
		t.Fatal(err)
	}
	var ovs []ov
	for rows.Next() {
		var o ov
		if err := rows.Scan(&o.user, &o.key, &o.value, &o.at, &o.note); err != nil {
			t.Fatal(err)
		}
		ovs = append(ovs, o)
	}
	rows.Close()
	wantOv := []ov{
		{"u_1", "relay", 0, 1500, "abuse report r_1"},
		{"u_1", "relay_shared", 0, 1500, "migration 18, from relay: abuse report r_1"},
		{"u_2", "guest_connections", 3, 1700, "other key"},
		{"u_2", "relay", 100000000000, 1600, "conference demo"},
		{"u_2", "relay_shared", 5, 1650, "set before the step"}, // an existing row wins (review N-2)
		{"u_3", "relay", -1, 1800, "trusted"},
		{"u_3", "relay_shared", -1, 1800, "migration 18, from relay: trusted"},
	}
	if !reflect.DeepEqual(ovs, wantOv) {
		t.Fatalf("SECURE: S2-1: overrides after migration 18:\n%+v\nwant\n%+v", ovs, wantOv)
	}
	// So the user cut to relay=0 has no shared relay either.
	cfg := &config.Config{TURN: config.TURN{Allowance: 7_000_000_000}}
	ents, err := entitlements.New(db, cfg)
	if err != nil {
		t.Fatal(err)
	}
	ledger, err := relay.New(ctx, relay.Options{Metered: true, Entitlements: ents, Secret: "s", DB: db,
		Now: func() time.Time { return time.Unix(1796083205, 0) }})
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		user string
		want relay.State
	}{{"u_1", relay.Exhausted}, {"u_2", relay.OK}, {"u_3", relay.OK}} { // u_2: 5 bytes allowed, none used
		if s, err := ledger.Decide(ctx, c.user, turn.Shared); err != nil || s != c.want {
			t.Fatalf("SECURE: S2-1: %s's shared pool after migration 18: %v %v, want %v", c.user, s, err, c.want)
		}
	}
	// The table's checks hold: no third pool.
	if _, err := db.SQL().Exec(`INSERT INTO relay_usage (user_id, pool, month, bytes) VALUES ('u_1', 'visitor', '2026-12', 1)`); err == nil {
		t.Fatal("relay_usage took a pool that is not one")
	}
	if err := db.PutRelayHandle(ctx, "cccccccccccccccc", "u_1", "other"); err == nil {
		t.Fatal("relay_handles took a pool that is not one")
	}

	// u_1's shared handle; a report naming both of u_1's handles, the old
	// seq of the stream and then the next.
	if err := db.PutRelayHandle(ctx, "cccccccccccccccc", "u_1", "shared"); err != nil {
		t.Fatal(err)
	}
	// A handle keeps its first (user, pool).
	if err := db.PutRelayHandle(ctx, "cccccccccccccccc", "u_2", "own"); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 15, 0, 0, 0, 0, time.UTC)
	const rate = 1000
	got, err := db.ApplyRelayReport(ctx, store.RelayReport{Boot: "0123456789abcdef0123456789abcdef", Seq: 41,
		Usage: map[string]int64{"aaaaaaaaaaaaaaaa": 5}}, now, rate, 10*time.Second)
	if err != nil || !got.Duplicate {
		t.Fatalf("the stream's last seq again, after migration 18: %+v %v", got, err)
	}
	got, err = db.ApplyRelayReport(ctx, store.RelayReport{Boot: "0123456789abcdef0123456789abcdef", Seq: 42,
		Usage: map[string]int64{"aaaaaaaaaaaaaaaa": 5, "cccccccccccccccc": 1 << 40}, Span: 10 * time.Second},
		time.Unix(1796083210, 0), rate, 10*time.Second)
	if err != nil || got.Duplicate {
		t.Fatalf("report: %+v %v", got, err)
	}
	own, shared := store.RelayAccount{UserID: "u_1", Pool: "own"}, store.RelayAccount{UserID: "u_1", Pool: "shared"}
	if got.Charged[own] != 5 || got.Charged[shared] != 10*rate || got.Clamped[shared] != 1<<40-10*rate || got.Clamped[own] != 0 {
		t.Fatalf("charged %v clamped %v: want own 5, shared clamped to rate x 10 s on its own", got.Charged, got.Clamped)
	}
	for _, c := range []struct {
		user, pool string
		want       int64
	}{{"u_1", "own", 128}, {"u_1", "shared", 10 * rate}, {"u_2", "own", 9}, {"u_2", "shared", 0}} {
		if n, err := db.RelayUsage(ctx, c.user, c.pool, "2026-12"); err != nil || n != c.want {
			t.Fatalf("%s's %s pool: %d %v, want %d", c.user, c.pool, n, err, c.want)
		}
	}
}
