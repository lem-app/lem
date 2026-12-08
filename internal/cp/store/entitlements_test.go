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
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/store"
)

// Migration 13 on a version-12 database holding users, a session and relay
// usage: every existing user is on the free plan, nothing else in their
// rows changes, the two new tables are empty, and a user created after the
// step is on the free plan too.
func TestMigration13OnVersion12(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "cp.db")
	steps := store.Migrations()
	if len(steps) < 13 || steps[12].Version != 13 {
		t.Fatalf("migration 13 missing: %d steps", len(steps))
	}
	old, err := sql.Open("sqlite", "file:"+path)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	if err := store.Migrate(ctx, old, steps[:12]); err != nil {
		t.Fatal(err)
	}
	for _, u := range []struct{ id, status string }{{"u_1", "active"}, {"u_2", "disabled"}} {
		if _, err := old.Exec(`INSERT INTO users (id, issuer, subject, email, display_name, status, created_at, notices_seen_id)
			VALUES (?, 'https://i.test', ?, 'x@example.test', 'X', ?, 1000, 7)`, u.id, "sub-"+u.id, u.status); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := old.Exec(`INSERT INTO relay_usage (user_id, month, bytes) VALUES ('u_1', '2026-12', 123)`); err != nil {
		t.Fatal(err)
	}
	old.Close()

	db := open(t, path)
	if v, err := db.SchemaVersion(ctx); err != nil || v != len(steps) {
		t.Fatalf("version %d %v", v, err)
	}
	for _, id := range []string{"u_1", "u_2"} {
		r, err := db.UserEntitlementRows(ctx, id)
		if err != nil || r.Plan != "free" || len(r.Overrides) != 0 {
			t.Fatalf("%s after migration 13: %+v %v", id, r, err)
		}
	}
	u, err := db.UserByID(ctx, "u_2")
	if err != nil || u.Status != "disabled" || u.Email != "x@example.test" || u.Subject != "sub-u_2" {
		t.Fatalf("u_2 after migration 13: %+v %v", u, err)
	}
	if n, err := db.RelayUsage(ctx, "u_1", "own", "2026-12"); err != nil || n != 123 {
		t.Fatalf("relay usage after migration 13: %d %v", n, err)
	}
	if seen, err := db.NoticesSeen(ctx, "u_1"); err != nil || seen != 7 {
		t.Fatalf("notices cursor after migration 13: %d %v", seen, err)
	}
	if rs, err := db.Reports(ctx); err != nil || len(rs) != 0 {
		t.Fatalf("reports after migration 13: %v %v", rs, err)
	}
	if _, _, _, err := db.SignInUser(ctx, store.Identity{Issuer: "https://i.test", Subject: "new"},
		store.Admission{Open: true}, "u_3", "t_3", "Personal", time.Unix(2000, 0)); err != nil {
		t.Fatal(err)
	}
	if r, err := db.UserEntitlementRows(ctx, "u_3"); err != nil || r.Plan != "free" {
		t.Fatalf("a user created after migration 13: %+v %v", r, err)
	}
}

func entUser(t *testing.T, db *store.DB, id string) {
	t.Helper()
	workspaceUser(t, db, "sub-"+id, id, "t_"+id, time.Unix(1000, 0))
}

// Overrides: set, replace, clear, each audited in its transaction; a plan
// change is audited only when it changes; a user who does not exist is
// ErrNotFound and writes nothing.
func TestEntitlementStore(t *testing.T) {
	ctx := context.Background()
	db := open(t, filepath.Join(t.TempDir(), "cp.db"))
	entUser(t, db, "u_A")
	entUser(t, db, "u_B")
	at := time.Unix(5000, 0).UTC()
	ev := func(reason string) audit.Event {
		return audit.Event{Type: audit.EntitlementSet, ActorID: "u_A", Reason: reason}
	}
	set := func(key string, v int64, note string) {
		t.Helper()
		if err := db.SetEntitlementOverride(ctx, store.EntitlementOverride{UserID: "u_A", Key: key, Value: v,
			SetAt: at, Note: note}, ev(key)); err != nil {
			t.Fatal(err)
		}
	}
	set("relay", 10, "first")
	set("publications", 0, "suspended")
	set("relay", 20, "second")
	r, err := db.UserEntitlementRows(ctx, "u_A")
	if err != nil || len(r.Overrides) != 2 || r.Overrides[0].Key != "publications" || r.Overrides[1].Key != "relay" ||
		r.Overrides[1].Value != 20 || r.Overrides[1].Note != "second" || !r.Overrides[1].SetAt.Equal(at) {
		t.Fatalf("overrides %+v %v", r, err)
	}
	if r, err := db.UserEntitlementRows(ctx, "u_B"); err != nil || len(r.Overrides) != 0 {
		t.Fatalf("another user's overrides %+v %v", r, err)
	}
	m, err := db.EntitlementRowsOf(ctx, []string{"u_A", "u_B", "u_nobody"})
	if err != nil || len(m) != 2 || len(m["u_A"].Overrides) != 2 || m["u_B"].Plan != "free" {
		t.Fatalf("EntitlementRowsOf %+v %v", m, err)
	}
	if cleared, err := db.ClearEntitlementOverride(ctx, "u_A", "relay", at, ev("relay.cleared")); err != nil || !cleared {
		t.Fatalf("clear %v %v", cleared, err)
	}
	if cleared, err := db.ClearEntitlementOverride(ctx, "u_A", "relay", at, ev("relay.cleared")); err != nil || cleared {
		t.Fatalf("second clear %v %v", cleared, err)
	}
	if changed, err := db.SetUserPlan(ctx, "u_A", "free", at, ev("plan")); err != nil || changed {
		t.Fatalf("plan unchanged: %v %v", changed, err)
	}
	if changed, err := db.SetUserPlan(ctx, "u_A", "team", at, ev("plan")); err != nil || !changed {
		t.Fatalf("plan changed: %v %v", changed, err)
	}
	evs, err := db.AuditEvents(ctx, audit.EntitlementSet)
	if err != nil {
		t.Fatal(err)
	}
	var reasons []string
	for _, e := range evs {
		if e.ActorID != "u_A" {
			t.Fatalf("event %+v", e)
		}
		reasons = append(reasons, e.Reason)
	}
	if got := strings.Join(reasons, " "); got != "relay publications relay relay.cleared plan" {
		t.Fatalf("audit reasons %q", got)
	}
	if err := db.SetEntitlementOverride(ctx, store.EntitlementOverride{UserID: "u_nobody", Key: "relay", Value: 1,
		SetAt: at, Note: "x"}, ev("relay")); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("an override of nobody: %v", err)
	}
	if _, err := db.ClearEntitlementOverride(ctx, "u_nobody", "relay", at, ev("relay.cleared")); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("a clear of nobody: %v", err)
	}
	if _, err := db.SetUserPlan(ctx, "u_nobody", "free", at, ev("plan")); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("a plan of nobody: %v", err)
	}
	if _, err := db.UserEntitlementRows(ctx, "u_nobody"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("rows of nobody: %v", err)
	}
	if evs2, _ := db.AuditEvents(ctx, audit.EntitlementSet); len(evs2) != len(evs) {
		t.Fatalf("a refused change was audited: %d events", len(evs2))
	}
}

// Reports: one table for a user's report and an anonymous visitor's, on a
// user, a grant or both; each stored with report.received in the same
// transaction, which carries the reporter and the category and never the
// text. A report outside the rules is refused and writes nothing.
func TestReportsStore(t *testing.T) {
	ctx := context.Background()
	db := open(t, filepath.Join(t.TempDir(), "cp.db"))
	entUser(t, db, "u_A")
	entUser(t, db, "u_B")
	at := time.Unix(5000, 0).UTC()
	good := []store.Report{
		{ID: "rpt00000000000000000000000001", CreatedAt: at, ReporterUserID: "u_A", SubjectUserID: "u_B", Reason: "phishing",
			Text: "line one\nline two: \x1b[31mred\x1b[0m"},
		{ID: "rpt00000000000000000000000002", CreatedAt: at.Add(time.Second), SubjectGrantID: "shr_01JDX5Q0Z8K3M4N5P6R7S8T9T1", Reason: "csam"},
		{ID: "rpt00000000000000000000000003", CreatedAt: at.Add(2 * time.Second), ReporterUserID: "u_B", SubjectUserID: "u_A",
			SubjectGrantID: "shr_X", Reason: "other", Text: strings.Repeat("é", store.MaxReportText/2)},
	}
	for _, r := range good {
		if err := db.AddReport(ctx, r); err != nil {
			t.Fatalf("%s: %v", r.ID, err)
		}
	}
	bad := []store.Report{
		{ID: "rpt00000000000000000000000090", CreatedAt: at, SubjectUserID: "u_B", Reason: "rude"},
		{ID: "rpt00000000000000000000000090", CreatedAt: at, Reason: "other"},
		{ID: "", CreatedAt: at, SubjectUserID: "u_B", Reason: "other"},
		{ID: "rpt_01JDX5Q0Z8K3M4N5P6R7S8T9T1", CreatedAt: at, SubjectUserID: "u_B", Reason: "other"},
		{ID: "rpt01jdx5q0z8k3m4n5p6r7s8t9t1", CreatedAt: at, SubjectUserID: "u_B", Reason: "other"},
		{ID: "rpt01JDX5Q0Z8K3M4N5P6R7S8T9TU", CreatedAt: at, SubjectUserID: "u_B", Reason: "other"},
		{ID: "rpt01JDX5Q0Z8K3M4N5P6R7S8T9T", CreatedAt: at, SubjectUserID: "u_B", Reason: "other"},
		{ID: "rpt00000000000000000000000090", SubjectUserID: "u_B", Reason: "other"},
		{ID: "rpt00000000000000000000000090", CreatedAt: at, SubjectGrantID: "shr x", Reason: "other"},
		{ID: "rpt00000000000000000000000090", CreatedAt: at, SubjectUserID: "u_B", Reason: "other", Text: strings.Repeat("a", store.MaxReportText+1)},
		{ID: "rpt00000000000000000000000090", CreatedAt: at, SubjectUserID: "u_B", Reason: "other", Text: "\xff"},
	}
	for _, r := range bad {
		if err := db.AddReport(ctx, r); !errors.Is(err, store.ErrBadReport) {
			t.Errorf("%+v: %v, want ErrBadReport", r, err)
		}
	}
	// The database refuses what names a user it does not have, and a
	// second report with an ID already used.
	for _, r := range []store.Report{
		{ID: "rpt00000000000000000000000091", CreatedAt: at, ReporterUserID: "u_nobody", SubjectUserID: "u_B", Reason: "other"},
		{ID: "rpt00000000000000000000000091", CreatedAt: at, SubjectUserID: "u_nobody", Reason: "other"},
		{ID: "rpt00000000000000000000000001", CreatedAt: at, SubjectUserID: "u_B", Reason: "other"},
	} {
		if err := db.AddReport(ctx, r); err == nil {
			t.Errorf("%+v was stored", r)
		}
	}
	got, err := db.Reports(ctx)
	if err != nil || len(got) != len(good) {
		t.Fatalf("reports %+v %v", got, err)
	}
	for i := range good {
		if got[i] != good[i] {
			t.Errorf("report %d\n got %+v\nwant %+v", i, got[i], good[i])
		}
	}
	evs, err := db.AuditEvents(ctx, audit.ReportReceived)
	if err != nil || len(evs) != len(good) {
		t.Fatalf("report.received %d %v", len(evs), err)
	}
	for i, e := range evs {
		if e.ActorID != good[i].ReporterUserID || e.Reason != good[i].Reason {
			t.Errorf("event %d %+v", i, e)
		}
	}
}
