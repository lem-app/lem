// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package entitlements_test

import (
	"context"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/entitlements"
)

// A shared_allowance without an allowance is refused: nothing would meter it.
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

func TestMachinesRelayAllowance(t *testing.T) {
	ctx := context.Background()
	for _, c := range []struct {
		name            string
		plans           bool
		allow, machines int64
		want            int64
	}{
		{"default, plans", true, 50_000_000, 0, 5_000_000_000},
		{"default, no plans", false, 50_000_000, 0, 5_000_000_000},
		{"set, plans", true, 50_000_000, 10_000_000, 10_000_000},
		{"set, no plans", false, 50_000_000, 70_000_000, 70_000_000},
		{"no allowance", true, 0, 0, entitlements.Unlimited},
	} {
		t.Run(c.name, func(t *testing.T) {
			cfg := &config.Config{}
			if c.plans {
				cfg = metered(0)
			}
			cfg.TURN.Allowance, cfg.TURN.MachinesAllowance = c.allow, c.machines
			db := openDB(t)
			user(t, db, "a", "u_A")
			l := newLookup(t, db, cfg)
			override(t, db, "u_A", "relay", 4_000_000)
			if e, err := l.For(ctx, "u_A"); err != nil || e.MachineRelayBytes != c.want {
				t.Fatalf("with the own pool's override: %d %v, want %d", e.MachineRelayBytes, err, c.want)
			}
			override(t, db, "u_A", "relay_machines", 3_000_000)
			if e, err := l.For(ctx, "u_A"); err != nil || e.MachineRelayBytes != 3_000_000 || e.RelayBytes != 4_000_000 {
				t.Fatalf("both overridden: machines %d own %d %v", e.MachineRelayBytes, e.RelayBytes, err)
			}
		})
	}
	cfg := &config.Config{}
	cfg.TURN.MachinesAllowance = 1_000_000
	cfg.TURN.URLs, cfg.TURN.Secret = []string{"turn:t:3478"}, "s"
	if err := cfg.Validate(); err == nil || !strings.Contains(err.Error(), "machines_allowance needs a turn allowance") {
		t.Fatalf("a machines_allowance without an allowance: %v", err)
	}
}
