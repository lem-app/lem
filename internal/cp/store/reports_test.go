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
	"errors"
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/store"
)

// The categories: ADR-0011 §12.2's and sharing's (ADR-0010 §9), each one
// a report takes.
func TestReportReasons(t *testing.T) {
	want := "phishing malware csam copyright spam impersonation harassment other"
	if got := fmt.Sprint(store.ReportReasons); got != "["+want+"]" {
		t.Fatalf("reasons %s", got)
	}
	ctx := context.Background()
	db := open(t, filepath.Join(t.TempDir(), "cp.db"))
	for i, r := range store.ReportReasons {
		if err := db.AddReport(ctx, store.Report{ID: fmt.Sprintf("rpt%026d", i), CreatedAt: time.Unix(1, 0),
			SubjectGrantID: "shr_1", Reason: r}); err != nil {
			t.Fatalf("%s: %v", r, err)
		}
	}
}

// ReportsPage: the newest limit reports at or after since, oldest first
// among them, and the count matching; a cut drops the oldest. PruneReports
// deletes before its time, and leaves the audit events.
func TestReportsPageAndPrune(t *testing.T) {
	ctx := context.Background()
	db := open(t, filepath.Join(t.TempDir(), "cp.db"))
	at := time.Unix(1_000_000, 0).UTC()
	for i := 0; i < 10; i++ {
		if err := db.AddReport(ctx, store.Report{ID: fmt.Sprintf("rpt%026d", i), CreatedAt: at.Add(time.Duration(i) * time.Hour),
			SubjectGrantID: "shr_1", Reason: "spam"}); err != nil {
			t.Fatal(err)
		}
	}
	ids := func(rs []store.Report) string {
		s := ""
		for _, r := range rs { // rpt and 26 digits, the last i: shown as rpt_i
			s += "rpt_" + r.ID[len(r.ID)-1:] + " "
		}
		return s
	}
	for _, c := range []struct {
		since time.Time
		limit int
		want  string
		n     int
	}{
		{time.Time{}, 100, "rpt_0 rpt_1 rpt_2 rpt_3 rpt_4 rpt_5 rpt_6 rpt_7 rpt_8 rpt_9 ", 10},
		{time.Time{}, 3, "rpt_7 rpt_8 rpt_9 ", 10},
		{at.Add(6 * time.Hour), 100, "rpt_6 rpt_7 rpt_8 rpt_9 ", 4},
		{at.Add(6 * time.Hour), 2, "rpt_8 rpt_9 ", 4},
		{at.Add(100 * time.Hour), 5, "", 0},
	} {
		rs, n, err := db.ReportsPage(ctx, c.since, c.limit)
		if err != nil || ids(rs) != c.want || n != c.n {
			t.Errorf("since %v limit %d: %q %d %v, want %q %d", c.since, c.limit, ids(rs), n, err, c.want, c.n)
		}
	}
	for _, l := range []int{0, -1, store.MaxReportsListed + 1} {
		if _, _, err := db.ReportsPage(ctx, time.Time{}, l); err == nil {
			t.Errorf("limit %d taken", l)
		}
	}
	n, err := db.PruneReports(ctx, at.Add(4*time.Hour))
	if err != nil || n != 4 {
		t.Fatalf("prune: %d %v", n, err)
	}
	rs, _ := db.Reports(ctx)
	if ids(rs) != "rpt_4 rpt_5 rpt_6 rpt_7 rpt_8 rpt_9 " {
		t.Fatalf("after the prune: %s", ids(rs))
	}
	if n, err := db.PruneReports(ctx, at.Add(4*time.Hour)); err != nil || n != 0 {
		t.Fatalf("prune again: %d %v", n, err)
	}
	if evs, _ := db.AuditEvents(ctx, audit.ReportReceived); len(evs) != 10 {
		t.Fatalf("the prune took audit events: %d", len(evs))
	}
}

// SECURE: a csam report is never pruned (ADR-0011 §12.4, §12.5: its year
// runs from the report to NCMEC, and a legal hold may keep it longer); a
// report of another category of the same age is.
func TestPruneKeepsCSAM(t *testing.T) {
	ctx := context.Background()
	db := open(t, filepath.Join(t.TempDir(), "cp.db"))
	old := time.Unix(1_000_000, 0).UTC()
	for _, r := range []store.Report{
		{ID: "rpt00000000000000000000000001", CreatedAt: old, SubjectGrantID: "shr_1", Reason: store.ReasonCSAM},
		{ID: "rpt00000000000000000000000002", CreatedAt: old, SubjectGrantID: "shr_1", Reason: "spam"},
	} {
		if err := db.AddReport(ctx, r); err != nil {
			t.Fatal(err)
		}
	}
	n, err := db.PruneReports(ctx, old.Add(store.ReportRetention+time.Hour))
	if err != nil || n != 1 {
		t.Fatalf("prune: %d %v", n, err)
	}
	rs, _ := db.Reports(ctx)
	if len(rs) != 1 || rs[0].ID != "rpt00000000000000000000000001" {
		t.Fatalf("SECURE: the prune took a csam report: left %+v", rs)
	}
}

// SECURE: a held report (the operator's legal hold, ADR-0011 §12.5) is
// never pruned, whatever its age and category; once the hold is lifted,
// the next prune takes it. SetReportHold reports a change, and an unknown
// report is ErrNotFound.
func TestPruneKeepsHeld(t *testing.T) {
	ctx := context.Background()
	db := open(t, filepath.Join(t.TempDir(), "cp.db"))
	old := time.Unix(1_000_000, 0).UTC()
	held, other := fmt.Sprintf("rpt%026d", 1), fmt.Sprintf("rpt%026d", 2)
	for _, id := range []string{held, other} {
		if err := db.AddReport(ctx, store.Report{ID: id, CreatedAt: old, SubjectGrantID: "shr_1", Reason: "spam"}); err != nil {
			t.Fatal(err)
		}
	}
	if changed, err := db.SetReportHold(ctx, held, true, old); err != nil || !changed {
		t.Fatalf("hold: %v %v", changed, err)
	}
	if changed, err := db.SetReportHold(ctx, held, true, old); err != nil || changed {
		t.Fatalf("hold again: %v %v", changed, err)
	}
	if _, err := db.SetReportHold(ctx, fmt.Sprintf("rpt%026d", 3), true, old); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("an unknown report: %v", err)
	}
	later := old.Add(store.ReportRetention + time.Hour)
	if n, err := db.PruneReports(ctx, later); err != nil || n != 1 {
		t.Fatalf("prune: %d %v", n, err)
	}
	rs, _ := db.Reports(ctx)
	if len(rs) != 1 || rs[0].ID != held || !rs[0].Held {
		t.Fatalf("SECURE: the prune took a held report: left %+v", rs)
	}
	if changed, err := db.SetReportHold(ctx, held, false, old); err != nil || !changed {
		t.Fatalf("lift: %v %v", changed, err)
	}
	if n, err := db.PruneReports(ctx, later); err != nil || n != 1 {
		t.Fatalf("prune once lifted: %d %v", n, err)
	}
}
