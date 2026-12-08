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
	"encoding/json"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/entitlements"
)

// "Self-hosted means unlimited" (ADR-0011 §10.3, decided 2026-12-04): a
// deployment with no plans block limits no sharing or publishing; the relay
// allowance is still turn.allowance, and a plan name the release does not
// know changes nothing. With the block, the same row fails closed to the
// configured free plan, never to unlimited.
func TestNoPlansIsUnlimited(t *testing.T) {
	ctx := context.Background()
	db := openDB(t)
	user(t, db, "a", "u_A")
	cfg := &config.Config{}
	cfg.TURN.Allowance = 50_000_000
	l := newLookup(t, db, cfg)
	if l.Configured() {
		t.Fatal("no plans block, yet configured")
	}
	e, err := l.For(ctx, "u_A")
	if err != nil {
		t.Fatal(err)
	}
	if want := entitlements.Unconfigured(50_000_000); e != want {
		t.Fatalf("no plans\n got %+v\nwant %+v", e, want)
	}
	if e.InvitationsPerDay != entitlements.Unlimited || e.ActiveShares != entitlements.Unlimited ||
		e.Publications != entitlements.Unlimited || e.PublicationMaxLifetime != entitlements.MaxGrantDays*24*time.Hour ||
		!e.WarningPage || e.APIAccess || e.RelayBytes != 50_000_000 {
		t.Fatalf("no plans: %+v", e)
	}
	if _, err := db.SetUserPlan(ctx, "u_A", "enterprise", now,
		audit.Event{Type: audit.EntitlementSet, ActorID: "u_A", Reason: "plan"}); err != nil {
		t.Fatal(err)
	}
	if e, _ := l.For(ctx, "u_A"); e.ActiveShares != entitlements.Unlimited || e.RelayBytes != 50_000_000 {
		t.Fatalf("an unknown plan without plans: %+v", e)
	}
	if e, _ := newLookup(t, db, metered(50_000_000)).For(ctx, "u_A"); e.ActiveShares != 25 || e.Publications != 3 {
		t.Fatalf("SECURE: an unknown plan under a plans block did not fail closed to free: %+v", e)
	}
}

// A plans block sets the free plan's limits, each as written; overrides
// still apply over them; PlanValues and the block's reading agree.
func TestConfiguredPlan(t *testing.T) {
	ctx := context.Background()
	db := openDB(t)
	user(t, db, "a", "u_A")
	v := entitlements.FreePlan(0).PlanValues()
	v["shares"], v["publication_days"], v["visitor_relay"], v["api_access"] = "unlimited", "14", "1GB", "on"
	l := newLookup(t, db, &config.Config{Plans: map[string]map[string]string{"free": v}})
	if !l.Configured() {
		t.Fatal("not configured")
	}
	want := entitlements.FreePlan(entitlements.Unlimited)
	want.ActiveShares, want.PublicationMaxLifetime, want.VisitorRelayBytes, want.APIAccess =
		entitlements.Unlimited, 14*24*time.Hour, 1_000_000_000, true
	if e, err := l.For(ctx, "u_A"); err != nil || e != want {
		t.Fatalf("configured\n got %+v\nwant %+v (%v)", e, want, err)
	}
	override(t, db, "u_A", "shares", 2)
	if e, _ := l.For(ctx, "u_A"); e.ActiveShares != 2 {
		t.Fatalf("an override over a configured plan: %+v", e)
	}
	if e := newLookup(t, db, metered(7)).Plan("free"); e != entitlements.FreePlan(7) {
		t.Fatalf("round trip\n got %+v\nwant %+v", e, entitlements.FreePlan(7))
	}
}

// SECURE: a plans block the release cannot apply stops the start: a key it
// does not know, a missing key, relay (which stays turn.allowance), a value
// its key does not take, another plan than free, or no free plan.
func TestPlansRefused(t *testing.T) {
	with := func(k, v string) map[string]map[string]string {
		p := entitlements.FreePlan(0).PlanValues()
		if v == "" {
			delete(p, k)
		} else {
			p[k] = v
		}
		return map[string]map[string]string{"free": p}
	}
	free := entitlements.FreePlan(0).PlanValues()
	cases := map[string]struct {
		plans map[string]map[string]string
		want  string
	}{
		"unknown key":  {with("teleports", "1"), "teleports"},
		"missing key":  {with("shares", ""), "shares is missing"},
		"relay":        {with("relay", "7GB"), "turn.allowance"},
		"relay_shared": {with("relay_shared", "7GB"), "turn.shared_allowance"},
		"bad count":    {with("shares", "-1"), "shares"},
		"bad days":     {with("publication_days", "91"), "publication_days"},
		"days as 30d":  {with("publication_days", "30d"), "publication_days"},
		"bad switch":   {with("warning_page", "yes"), "warning_page"},
		"bad bytes":    {with("visitor_relay", "5TB"), "visitor_relay"},
		"another plan": {map[string]map[string]string{"free": free, "pro": free}, "one plan"},
		"no free plan": {map[string]map[string]string{"pro": free}, "one plan"},
		"empty block":  {map[string]map[string]string{}, "must hold"},
		"empty plan":   {map[string]map[string]string{"free": {}}, "is missing"},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			cfg := &config.Config{Plans: c.plans}
			err := entitlements.CheckConfig(cfg)
			if err == nil || !strings.Contains(err.Error(), c.want) {
				t.Fatalf("SECURE: got %v, want a refusal naming %q", err, c.want)
			}
			if l, err := entitlements.New(nil, cfg); err == nil || l != nil {
				t.Fatal("SECURE: New took a refused block")
			}
		})
	}
	if err := entitlements.CheckConfig(&config.Config{}); err != nil {
		t.Fatalf("no block: %v", err)
	}
	if err := entitlements.CheckConfig(metered(1)); err != nil {
		t.Fatalf("the hosted block: %v", err)
	}
}

// The example configuration's plans block is ADR-0011 §10.1's free column,
// the hosted figures, and loads through config.Load as an operator's would.
func TestExamplePlansAreTheTable(t *testing.T) {
	raw, err := os.ReadFile("../config/example.json")
	if err != nil {
		t.Fatal(err)
	}
	c, err := config.Load(func(k string) (string, bool) {
		if k == config.EnvConfig {
			return "/etc/lem/cp.json", true
		}
		return "", false
	}, func(p string) ([]byte, error) {
		if p == "/etc/lem/cp.json" {
			return raw, nil
		}
		return []byte("x"), nil // the secret files
	})
	if err != nil {
		t.Fatal(err)
	}
	if e := newLookup(t, openDB(t), c).Plan("free"); e != entitlements.FreePlan(entitlements.Unlimited) {
		t.Fatalf("example.json's free plan\n got %+v\nwant %+v", e, entitlements.FreePlan(entitlements.Unlimited))
	}
}

// The deploy bundle's two plans blocks (deploy/bin/lem-render, LEM_PLANS
// free and unlimited) are lem-control's own figures: free is ADR-0011
// §10.1's column, unlimited every limit unlimited with the switches at
// their safety defaults (as with no block). Each passes CheckConfig, so a
// deployment rendering either starts.
func TestBundlePlans(t *testing.T) {
	raw, err := os.ReadFile("../../../deploy/bin/lem-render")
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]entitlements.Entitlements{
		"free": entitlements.FreePlan(entitlements.Unlimited), "unlimited": entitlements.Unconfigured(entitlements.Unlimited),
	}
	re := regexp.MustCompile(`(?s)\n\s*(free|unlimited)\)\s*plans='(.*?)'\s*;;`)
	found := 0
	for _, m := range re.FindAllStringSubmatch(string(raw), -1) {
		found++
		var block struct {
			Plans map[string]map[string]json.RawMessage `json:"plans"`
		}
		if err := json.Unmarshal([]byte("{"+strings.TrimSuffix(strings.TrimSpace(m[2]), ",")+"}"), &block); err != nil {
			t.Fatalf("LEM_PLANS=%s: the block is not JSON: %v", m[1], err)
		}
		plans := map[string]map[string]string{}
		for name, p := range block.Plans {
			plans[name] = map[string]string{}
			for k, v := range p {
				var s string
				if json.Unmarshal(v, &s) != nil {
					s = string(v) // a number, kept as its digits
				}
				plans[name][k] = s
			}
		}
		cfg := &config.Config{Plans: plans}
		if err := entitlements.CheckConfig(cfg); err != nil {
			t.Fatalf("LEM_PLANS=%s: %v", m[1], err)
		}
		if e := newLookup(t, openDB(t), cfg).Plan("free"); e != want[m[1]] {
			t.Fatalf("LEM_PLANS=%s\n got %+v\nwant %+v", m[1], e, want[m[1]])
		}
	}
	if found != 2 {
		t.Fatalf("found %d plans blocks in lem-render, want free and unlimited", found)
	}
}
