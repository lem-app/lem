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
	"errors"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/entitlements"
	"github.com/lem-app/lem/internal/cp/store"
)

var now = time.Unix(1_800_000_000, 0).UTC()

func openDB(t *testing.T) *store.DB {
	t.Helper()
	db, err := store.Open(context.Background(), filepath.Join(t.TempDir(), "cp.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return db
}

func user(t *testing.T, db *store.DB, sub, id string) {
	t.Helper()
	if _, _, _, err := db.SignInUser(context.Background(), store.Identity{Issuer: "https://i.test", Subject: sub},
		store.Admission{Open: true}, id, "t_"+id, "Personal", now); err != nil {
		t.Fatal(err)
	}
}

func override(t *testing.T, db *store.DB, uid, key string, v int64) {
	t.Helper()
	if err := db.SetEntitlementOverride(context.Background(), store.EntitlementOverride{
		UserID: uid, Key: key, Value: v, SetAt: now, Note: "test",
	}, audit.Event{Type: audit.EntitlementSet, ActorID: uid, Reason: key}); err != nil {
		t.Fatal(err)
	}
}

// metered is the hosted deployment's configuration: a plans block with
// ADR-0011 §10.1's free figures, and the relay allowance.
func metered(allowance int64) *config.Config {
	c := &config.Config{Plans: map[string]map[string]string{"free": entitlements.FreePlan(0).PlanValues()}}
	c.TURN.Allowance = allowance
	return c
}

func newLookup(t *testing.T, db *store.DB, cfg *config.Config) *entitlements.Lookup {
	t.Helper()
	l, err := entitlements.New(db, cfg)
	if err != nil {
		t.Fatal(err)
	}
	return l
}

// The free plan's values are ADR-0011 §10.1's Free column, one typed field
// each, and every entitlement row has a key.
func TestFreePlanIsTheTable(t *testing.T) {
	want := entitlements.Entitlements{
		Plan:                     "free",
		InvitationsPerDay:        20,
		PendingInvitations:       20,
		ActiveShares:             25,
		PeoplePerResource:        10,
		GuestConnections:         8,
		Publications:             3,
		PublicationCreatesPerDay: 20,
		PublicationMaxLifetime:   30 * 24 * time.Hour,
		VisitorsPerPublication:   20,
		VisitorsPerEngine:        50,
		VisitorRelayBytes:        5_000_000_000,
		PeoplePerPublication:     10,
		WarningPage:              true,
		CustomHostnames:          1,
		APIAccess:                false,
		RelayBytes:               7_000_000_000,
		SharedRelayBytes:         7_000_000_000,
	}
	if got := entitlements.FreePlan(7_000_000_000); got != want {
		t.Fatalf("free plan\n got %+v\nwant %+v", got, want)
	}
	// One key per field but Plan, each setting its own field.
	n := reflect.TypeOf(want).NumField() - 1
	if len(entitlements.Keys) != n {
		t.Fatalf("%d keys for %d limits", len(entitlements.Keys), n)
	}
	seen := map[string]bool{}
	for _, k := range entitlements.Keys {
		if seen[k.Name] {
			t.Fatalf("key %s twice", k.Name)
		}
		seen[k.Name] = true
	}
}

// Defaults: a new user is on the free plan; the relay allowance is the
// deployment's configured one, unlimited when it sets none (self-hosters,
// as before entitlements).
func TestDefaults(t *testing.T) {
	ctx := context.Background()
	db := openDB(t)
	user(t, db, "a", "u_A")
	e, err := newLookup(t, db, metered(50_000_000)).For(ctx, "u_A")
	if err != nil {
		t.Fatal(err)
	}
	if want := entitlements.FreePlan(50_000_000); e != want {
		t.Fatalf("defaults %+v, want %+v", e, want)
	}
	e, err = newLookup(t, db, metered(0)).For(ctx, "u_A")
	if err != nil || e.RelayBytes != entitlements.Unlimited {
		t.Fatalf("no configured allowance: relay %d %v, want unlimited", e.RelayBytes, err)
	}
	if _, err := newLookup(t, db, nil).For(ctx, "u_nobody"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("a missing user: %v", err)
	}
}

// An override replaces its one limit for its one user; the plan's values
// stand for every other key and every other user. Removing it restores the
// plan's.
func TestOverridePrecedence(t *testing.T) {
	ctx := context.Background()
	db := openDB(t)
	user(t, db, "a", "u_A")
	user(t, db, "b", "u_B")
	l := newLookup(t, db, metered(50_000_000))
	override(t, db, "u_A", "relay", 1_000_000)
	override(t, db, "u_A", "publications", 0)
	override(t, db, "u_A", "publication_days", 90)
	override(t, db, "u_A", "warning_page", 0)
	override(t, db, "u_A", "people_per_resource", entitlements.Unlimited)
	a, err := l.For(ctx, "u_A")
	if err != nil {
		t.Fatal(err)
	}
	want := entitlements.FreePlan(50_000_000)
	want.RelayBytes, want.Publications, want.PublicationMaxLifetime = 1_000_000, 0, 90*24*time.Hour
	want.WarningPage, want.PeoplePerResource = false, entitlements.Unlimited
	if a != want {
		t.Fatalf("with overrides\n got %+v\nwant %+v", a, want)
	}
	if b, err := l.For(ctx, "u_B"); err != nil || b != entitlements.FreePlan(50_000_000) {
		t.Fatalf("another user: %+v %v", b, err)
	}
	// ForUsers resolves the same way, and leaves out who does not exist.
	m, err := l.ForUsers(ctx, []string{"u_A", "u_B", "u_nobody"})
	if err != nil || len(m) != 2 || m["u_A"] != a || m["u_B"] != entitlements.FreePlan(50_000_000) {
		t.Fatalf("ForUsers %+v %v", m, err)
	}
	if cleared, err := db.ClearEntitlementOverride(ctx, "u_A", "relay", now,
		audit.Event{Type: audit.EntitlementSet, ActorID: "u_A", Reason: "relay.cleared"}); err != nil || !cleared {
		t.Fatalf("clear: %v %v", cleared, err)
	}
	if a, _ := l.For(ctx, "u_A"); a.RelayBytes != 50_000_000 || a.Publications != 0 {
		t.Fatalf("after the clear: %+v", a)
	}
}

// SECURE: a plan this release does not know gets the free plan's limits
// (fails closed), overrides still apply over it, and the stored name is kept.
func TestUnknownPlanFailsClosedToFree(t *testing.T) {
	ctx := context.Background()
	db := openDB(t)
	user(t, db, "a", "u_A")
	if _, err := db.SetUserPlan(ctx, "u_A", "enterprise", now,
		audit.Event{Type: audit.EntitlementSet, ActorID: "u_A", Reason: "plan"}); err != nil {
		t.Fatal(err)
	}
	l := newLookup(t, db, metered(50_000_000))
	e, err := l.For(ctx, "u_A")
	if err != nil {
		t.Fatal(err)
	}
	want := entitlements.FreePlan(50_000_000)
	want.Plan = "enterprise"
	if e != want {
		t.Fatalf("SECURE: an unknown plan did not fail closed to the free limits\n got %+v\nwant %+v", e, want)
	}
	if entitlements.KnownPlan("enterprise") || !entitlements.KnownPlan("free") {
		t.Fatal("SECURE: known plans")
	}
	override(t, db, "u_A", "publications", 5)
	if e, _ := l.For(ctx, "u_A"); e.Publications != 5 {
		t.Fatalf("an override over an unknown plan: %+v", e)
	}
}

// SECURE: a row the code cannot apply changes nothing: a key this release does not
// know is ignored, and a value its key does not take (written by hand: the
// admin command refuses it) leaves the plan's value. The table refuses
// values below -1.
func TestRowsTheCodeCannotApply(t *testing.T) {
	ctx := context.Background()
	db := openDB(t)
	user(t, db, "a", "u_A")
	for _, q := range []string{
		`INSERT INTO entitlement_overrides VALUES ('u_A', 'teleports', 9, 0, 'from a later release')`,
		`INSERT INTO entitlement_overrides VALUES ('u_A', 'warning_page', 7, 0, 'by hand')`,
		`INSERT INTO entitlement_overrides VALUES ('u_A', 'publication_days', 365, 0, 'past the engine''s 90')`,
		`INSERT INTO entitlement_overrides VALUES ('u_A', 'publication_days', -1, 0, 'unlimited days')`,
	} {
		if _, err := db.SQL().Exec(`DELETE FROM entitlement_overrides`); err != nil {
			t.Fatal(err)
		}
		if _, err := db.SQL().Exec(q); err != nil {
			t.Fatal(err)
		}
		e, err := newLookup(t, db, metered(50_000_000)).For(ctx, "u_A")
		if err != nil || e != entitlements.FreePlan(50_000_000) {
			t.Fatalf("SECURE: a row the code cannot apply changed the limits: %s: %+v %v", q, e, err)
		}
	}
	if _, err := db.SQL().Exec(`INSERT INTO entitlement_overrides VALUES ('u_A', 'relay', -2, 0, 'x')`); err == nil {
		t.Fatal("SECURE: the table took a value of -2")
	}
	if _, err := db.SQL().Exec(`INSERT INTO entitlement_overrides VALUES ('u_nobody', 'relay', 1, 0, 'x')`); err == nil {
		t.Fatal("SECURE: the table took an override of a user who does not exist")
	}
}

// What the operator writes, per kind, and what is refused.
func TestParseAndFormat(t *testing.T) {
	k := func(name string) entitlements.Key {
		key, ok := entitlements.KeyByName(name)
		if !ok {
			t.Fatalf("no key %s", name)
		}
		return key
	}
	for _, c := range []struct {
		key, in string
		want    int64
		out     string
	}{
		{"publications", "0", 0, "0"},
		{"publications", "12", 12, "12"},
		{"publications", "unlimited", entitlements.Unlimited, "unlimited"},
		{"relay", "7GB", 7_000_000_000, "7GB"},
		{"relay", "500MB", 500_000_000, "500MB"},
		{"relay", "1234", 1234, "1234"},
		{"relay", "0", 0, "0"},
		{"relay", "unlimited", entitlements.Unlimited, "unlimited"},
		{"publication_days", "90", 90, "90d"},
		{"publication_days", "0", 0, "0d"},
		{"warning_page", "off", 0, "off"},
		{"api_access", "on", 1, "on"},
	} {
		v, err := k(c.key).Parse(c.in)
		if err != nil || v != c.want || k(c.key).Format(v) != c.out {
			t.Errorf("%s=%s: %d %q %v, want %d %q", c.key, c.in, v, k(c.key).Format(v), err, c.want, c.out)
		}
	}
	for _, c := range [][2]string{
		{"publications", "-1"}, {"publications", "3.5"}, {"publications", ""}, {"publications", "9007199254740993"},
		{"relay", "-1"}, {"relay", "7 GB"}, {"relay", "7TB"},
		{"publication_days", "91"}, {"publication_days", "unlimited"}, {"publication_days", "-1"},
		{"warning_page", "1"}, {"warning_page", "unlimited"}, {"api_access", "yes"},
	} {
		if v, err := k(c[0]).Parse(c[1]); err == nil {
			t.Errorf("%s=%q was taken as %d", c[0], c[1], v)
		}
	}
}
