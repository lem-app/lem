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

package entitlements_test

import (
	"context"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/entitlements"
)

// The allowance for what is shared with a user (ADR-0015 §8.4) is its own
// limit: by default the same size as the user's own (turn.allowance), or
// turn.shared_allowance; unlimited without turn.allowance, as the own one
// is; each override changes its own pool only. A shared_allowance without
// an allowance is refused: nothing would meter it.
func TestSharedRelayAllowance(t *testing.T) {
	ctx := context.Background()
	for _, c := range []struct {
		name          string
		plans         bool
		allow, shared int64
		wantOwn       int64
		wantShared    int64
	}{
		{"default, plans", true, 50_000_000, 0, 50_000_000, 50_000_000},
		{"default, no plans", false, 50_000_000, 0, 50_000_000, 50_000_000},
		{"set, plans", true, 50_000_000, 10_000_000, 50_000_000, 10_000_000},
		{"set, no plans", false, 50_000_000, 70_000_000, 50_000_000, 70_000_000},
		{"no allowance", true, 0, 0, entitlements.Unlimited, entitlements.Unlimited},
	} {
		t.Run(c.name, func(t *testing.T) {
			cfg := &config.Config{}
			if c.plans {
				cfg = metered(0)
			}
			cfg.TURN.Allowance, cfg.TURN.SharedAllowance = c.allow, c.shared
			db := openDB(t)
			user(t, db, "a", "u_A")
			l := newLookup(t, db, cfg)
			if p := l.Plan("free"); p.RelayBytes != c.wantOwn || p.SharedRelayBytes != c.wantShared {
				t.Fatalf("plan: own %d shared %d, want %d %d", p.RelayBytes, p.SharedRelayBytes, c.wantOwn, c.wantShared)
			}
			override(t, db, "u_A", "relay_shared", 3_000_000)
			e, err := l.For(ctx, "u_A")
			if err != nil || e.SharedRelayBytes != 3_000_000 || e.RelayBytes != c.wantOwn {
				t.Fatalf("relay_shared override: own %d shared %d %v", e.RelayBytes, e.SharedRelayBytes, err)
			}
			override(t, db, "u_A", "relay", 4_000_000)
			if e, err := l.For(ctx, "u_A"); err != nil || e.SharedRelayBytes != 3_000_000 || e.RelayBytes != 4_000_000 {
				t.Fatalf("both overridden: own %d shared %d %v", e.RelayBytes, e.SharedRelayBytes, err)
			}
		})
	}
	cfg := &config.Config{}
	cfg.TURN.SharedAllowance = 1_000_000
	cfg.TURN.URLs, cfg.TURN.Secret = []string{"turn:t:3478"}, "s"
	if err := cfg.Validate(); err == nil || !strings.Contains(err.Error(), "shared_allowance needs a turn allowance") {
		t.Fatalf("a shared_allowance without an allowance: %v", err)
	}
	k, ok := entitlements.KeyByName("relay_shared")
	if !ok || !k.IsRelay() || k.Kind != entitlements.Bytes {
		t.Fatalf("relay_shared key: %+v %v", k, ok)
	}
	if _, ok := entitlements.FreePlan(0).PlanValues()["relay_shared"]; ok {
		t.Fatal("a plans block names relay_shared: it is the deployment's, not a plan's")
	}
}
