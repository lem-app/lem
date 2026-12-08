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
	"testing"

	"github.com/lem-app/lem/internal/cp/adminview"
)

// The admin pages read both relay pools (ADR-0015 §8.4): the Relay page
// has a row per user and pool, each against that pool's allowance (the
// override of relay_shared for the shared pool, never relay's), the
// month's shared part, and users counted once; the Users list sorts by
// both pools together; the User page splits each month by pool; the
// Overview counts users with a pool over its own allowance, each once
// (PR #250 review S3-7: u0, over in both pools, is one user over).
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
	plan := adminview.Allowances{Own: 7_000_000_000, Shared: 5_000_000_000}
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
	d, err := r.User(ctx, u0, now)
	if err != nil || len(d.Relay) != 2 || d.Relay[0].Month != seed.Month || d.Relay[0].Bytes != 3_000_000_000 ||
		d.Relay[0].SharedBytes != 2_000_000_000 || d.Relay[1].SharedBytes != 0 {
		t.Fatalf("user relay months %+v %v", d.Relay, err)
	}
}
