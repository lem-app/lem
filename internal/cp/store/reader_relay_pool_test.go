// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store_test

import (
	"context"
	"testing"

	"github.com/lem-app/lem/internal/cp/adminview"
)

// Each pool is measured against its own allowance (relay_shared's override
// for the shared pool, never relay's); u0, over in both pools, is one user
// over.
func TestReaderRelayPools(t *testing.T) {
	ctx := context.Background()
	db, r, seed, now := openReader(t)
	u0 := seed.Users[0] // own 3 GB this month
	for _, q := range []string{
		`INSERT INTO relay_usage (user_id, pool, month, bytes) VALUES ('` + u0 + `', 'shared', '` + seed.Month + `', 2000000000)`,
		`INSERT INTO entitlement_overrides (user_id, key, value, set_at, note) VALUES ('` + u0 + `', 'relay_shared', 2000000000, 1, 'test')`,
	} {
		if _, err := db.SQL().Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	plan := adminview.Allowances{Own: 7_000_000_000, Shared: 5_000_000_000, Machines: 4_000_000_000}
	rel, err := r.Relay(ctx, seed.Month, plan)
	if err != nil || len(rel.Users) != 4 || rel.ActiveUsers != 3 || rel.MonthBytes != 20_000_000_000 ||
		rel.MonthSharedBytes != 2_000_000_000 || rel.Over != 2 {
		t.Fatalf("relay %+v %v", rel, err)
	}
	var own, shared *adminview.RelayUser
	for i := range rel.Users {
		if rel.Users[i].UserID == u0 && rel.Users[i].Pool == "own" {
			own = &rel.Users[i]
		}
		if rel.Users[i].UserID == u0 && rel.Users[i].Pool == "shared" {
			shared = &rel.Users[i]
		}
	}
	if own == nil || own.AllowanceBytes != 1_000_000_000 || !own.Overridden || own.Bytes != 3_000_000_000 {
		t.Fatalf("own row %+v", own)
	}
	if shared == nil || shared.AllowanceBytes != 2_000_000_000 || !shared.Overridden || shared.Share != 1 {
		t.Fatalf("shared row %+v", shared)
	}
	if rel.Totals[0].Users != 3 || rel.Totals[0].Bytes != 20_000_000_000 {
		t.Fatalf("totals %+v", rel.Totals)
	}
	o, err := r.Overview(ctx, now, now.AddDate(0, 0, -1), seed.Month, plan)
	if err != nil || o.RelayOver != 2 || o.RelayMonth != 20_000_000_000 {
		t.Fatalf("overview over %d month %d %v", o.RelayOver, o.RelayMonth, err)
	}
	users, _, err := r.Users(ctx, adminview.UserQuery{Limit: 10, Now: now, Month: seed.Month, Sort: "relay"})
	if err != nil {
		t.Fatal(err)
	}
	for _, u := range users {
		if u.ID == u0 && u.RelayMonthBytes != 5_000_000_000 {
			t.Fatalf("users list: %s relayed %d, want both pools' 5 GB", u0, u.RelayMonthBytes)
		}
	}
	if _, err := db.SQL().Exec(`INSERT INTO relay_usage (user_id, pool, month, bytes) VALUES (?, 'machines', ?, 4000000000)`, u0, seed.Month); err != nil {
		t.Fatal(err)
	}
	rel, err = r.Relay(ctx, seed.Month, plan)
	if err != nil || rel.MonthBytes != 24_000_000_000 || rel.MonthSharedBytes != 2_000_000_000 || rel.MonthMachinesBytes != 4_000_000_000 || rel.Over != 2 {
		t.Fatalf("relay with the machines' %+v %v", rel, err)
	}
	for _, u := range rel.Users {
		if u.Pool == "machines" && (u.UserID != u0 || u.AllowanceBytes != 4_000_000_000 || u.Overridden || u.Share != 1) {
			t.Fatalf("machines row %+v", u)
		}
	}
	d, err := r.User(ctx, u0, now)
	if err != nil || len(d.Relay) != 2 || d.Relay[0].Month != seed.Month || d.Relay[0].Bytes != 3_000_000_000 ||
		d.Relay[0].SharedBytes != 2_000_000_000 || d.Relay[0].MachinesBytes != 4_000_000_000 || d.Relay[1].SharedBytes != 0 {
		t.Fatalf("user relay months %+v %v", d.Relay, err)
	}
}
