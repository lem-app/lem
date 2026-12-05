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

package admin_test

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/admin"
	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/entitlements"
	"github.com/lem-app/lem/internal/cp/store"
)

// `lem-control admin entitle` (ADR-0011 §10.3): shows a user's limits and
// where each comes from; sets, replaces and removes one override, with a
// note, each audited as entitlement.set; sets a plan this release knows;
// and refuses everything else without writing.
func TestEntitle(t *testing.T) {
	ctx := context.Background()
	h := cptest.New(t)
	a := h.NewBrowser()
	a.Login("idp", cptest.Alice.Subject)
	alice := userOf(t, a)
	b := h.NewBrowser()
	b.Login("idp", cptest.Bob.Subject)
	bob := userOf(t, b)
	lookup := entitlements.New(h.Core.DB, h.Core.Config)

	out := h.MustAdmin("entitle", alice)
	for _, want := range []string{"plan free", "publications", "3", "relay", "unlimited",
		"no relay allowance", "warning_page"} {
		if !strings.Contains(out, want) {
			t.Fatalf("show: no %q in\n%s", want, out)
		}
	}
	if strings.Contains(out, "override") {
		t.Fatalf("show before any override:\n%s", out)
	}

	out = h.MustAdmin("entitle", alice, "publications=10", "--note", "a demo week")
	if !strings.Contains(out, "publications is 10 (it was 3)") || !strings.Contains(out, "nothing in this release enforces") {
		t.Fatalf("set: %s", out)
	}
	h.MustAdmin("entitle", alice, "publications=12", "--note", "a longer demo")
	h.MustAdmin("entitle", alice, "visitor_relay=20GB", "--note", "a talk")
	e, err := lookup.For(ctx, alice)
	if err != nil || e.Publications != 12 || e.VisitorRelayBytes != 20_000_000_000 {
		t.Fatalf("after set: %+v %v", e, err)
	}
	if e, _ := lookup.For(ctx, bob); e != lookup.Plan(entitlements.Free) {
		t.Fatalf("bob changed: %+v", e)
	}
	out = h.MustAdmin("entitle", alice)
	if !strings.Contains(out, "a longer demo") || !strings.Contains(out, "20GB") {
		t.Fatalf("show after set:\n%s", out)
	}

	out = h.MustAdmin("entitle", alice, "publications=default")
	if !strings.Contains(out, "publications is the plan's again, 3 (it was 12)") {
		t.Fatalf("clear: %s", out)
	}
	if out := h.MustAdmin("entitle", alice, "publications=default"); !strings.Contains(out, "had no override") {
		t.Fatalf("second clear: %s", out)
	}
	if out := h.MustAdmin("entitle", alice, "plan=free"); !strings.Contains(out, "already") {
		t.Fatalf("plan=free: %s", out)
	}
	if e, _ := lookup.For(ctx, alice); e.Publications != 3 || e.VisitorRelayBytes != 20_000_000_000 {
		t.Fatalf("after clear: %+v", e)
	}

	evs := audits(t, h, audit.EntitlementSet)
	var reasons []string
	for _, ev := range evs {
		if ev.ActorID != alice {
			t.Fatalf("event %+v", ev)
		}
		reasons = append(reasons, ev.Reason)
	}
	if got := strings.Join(reasons, " "); got != "publications=10 publications=12 visitor_relay=20GB publications.cleared" {
		t.Fatalf("audit %q", got)
	}

	before := count(t, h, `SELECT count(*) FROM entitlement_overrides`)
	for _, args := range [][]string{
		{"entitle"}, {"entitle", "alice"}, {"entitle", alice, "publications"}, {"entitle", alice, "=3"},
		{"entitle", alice, "publications="},
		{"entitle", alice, "publications=4"},                         // no note
		{"entitle", alice, "publications=4", "--note", ""},           // an empty note
		{"entitle", alice, "publications=4", "--why", "x"},           // not --note
		{"entitle", alice, "publications=4", "--note", "a\x1b[2Jb"},  // not printable
		{"entitle", alice, "publications=4", "--note", "two\nlines"}, // not one line
		{"entitle", alice, "publications=4", "--note", strings.Repeat("n", admin.MaxNoteBytes+1)},
		{"entitle", alice, "publications=-1", "--note", "x"},     // unlimited is spelled out
		{"entitle", alice, "publication_days=91", "--note", "x"}, // past the engine's 90 days
		{"entitle", alice, "warning_page=maybe", "--note", "x"},
		{"entitle", alice, "teleports=1", "--note", "x"},          // no such key
		{"entitle", alice, "publications=default", "--note", "x"}, // a clear keeps no note
		{"entitle", alice, "plan=enterprise"},                     // no such plan
		{"entitle", alice, "plan=free", "--note", "x"},            // a plan keeps no note
		{"entitle", alice, "publications=4", "--note", "x", "extra"},
	} {
		if code, _, _ := h.Admin(args...); code != admin.ExitUsage {
			t.Errorf("admin %q: exit %d, want %d", args, code, admin.ExitUsage)
		}
	}
	if code, _, errb := h.Admin("entitle", "u_01JDX5Q0Z8K3M4N5P6R7S8T9T1", "publications=4", "--note", "x"); code != admin.ExitError ||
		!strings.Contains(errb, "no user") {
		t.Errorf("an unknown user: %d %s", code, errb)
	}
	if code, _, _ := h.Admin("entitle", "u_01JDX5Q0Z8K3M4N5P6R7S8T9T1"); code != admin.ExitError {
		t.Errorf("show of an unknown user: %d", code)
	}
	if n := count(t, h, `SELECT count(*) FROM entitlement_overrides`); n != before {
		t.Fatalf("a refused command wrote: %d overrides, was %d", n, before)
	}
	if n := len(audits(t, h, audit.EntitlementSet)); n != len(evs) {
		t.Fatalf("a refused command was audited: %d events", n)
	}

	// A plan this release does not know, as a later release may have
	// written it, shows as such.
	if _, err := h.Core.DB.SQL().Exec(`UPDATE users SET plan = 'pro' WHERE id = ?`, alice); err != nil {
		t.Fatal(err)
	}
	if out := h.MustAdmin("entitle", alice); !strings.Contains(out, "plan pro (not a plan this release knows") {
		t.Fatalf("show of an unknown plan:\n%s", out)
	}
	out = h.MustAdmin("entitle", alice, "plan=free")
	if !strings.Contains(out, "plan free (it was pro)") {
		t.Fatalf("plan=free from pro: %s", out)
	}
	if all := audits(t, h, audit.EntitlementSet); len(all) != len(evs)+1 || all[len(all)-1].Reason != "plan=free" {
		t.Fatalf("plan change audited as %+v", all[len(evs):])
	}
	// Every kind of value reaches the trail as the command printed it.
	for _, c := range [][2]string{{"relay=unlimited", "relay=unlimited"}, {"relay=0", "relay=0"},
		{"relay=500MB", "relay=500MB"}, {"publication_days=90", "publication_days=90d"}, {"api_access=on", "api_access=on"}} {
		h.MustAdmin("entitle", alice, c[0], "--note", "trail")
		if all := audits(t, h, audit.EntitlementSet); all[len(all)-1].Reason != c[1] {
			t.Fatalf("%s audited as %q, want %q", c[0], all[len(all)-1].Reason, c[1])
		}
	}
}

// SECURE: a report's text and grant come from anyone, an anonymous visitor
// included, and `admin reports` prints them on the operator's terminal:
// escape sequences, other control characters, bidi overrides and line
// breaks are not printed, so a report cannot drive the terminal or forge a
// line of the listing.
func TestReportsCommand(t *testing.T) {
	ctx := context.Background()
	h := cptest.New(t)
	if out := h.MustAdmin("reports"); !strings.Contains(out, "no reports") {
		t.Fatalf("no reports: %s", out)
	}
	a := h.NewBrowser()
	a.Login("idp", cptest.Alice.Subject)
	alice := userOf(t, a)
	at := h.Clock.Now()
	hostile := "\x1b]52;c;cm0gLXJmIH4=\x07look \x1b[2J\u009b31m\u202eevil\u202c\nrpt_FAKE  2026-01-01T00:00:00Z  other  reporter anonymous\r\x00end"
	for _, r := range []store.Report{
		{ID: "rpt_1", CreatedAt: at, SubjectUserID: alice, Reason: "phishing", Text: hostile},
		{ID: "rpt_2", CreatedAt: at.Add(time.Second), ReporterUserID: alice, SubjectGrantID: "shr_1", Reason: "csam"},
	} {
		if err := h.Core.DB.AddReport(ctx, r); err != nil {
			t.Fatal(err)
		}
	}
	out := h.MustAdmin("reports")
	if strings.ContainsAny(out, "\x1b\x07\x00\r\u009b\u202e\u202c") {
		t.Fatalf("SECURE: a control or bidi character reached the operator's terminal: %q", out)
	}
	lines := strings.Split(strings.TrimRight(out, "\n"), "\n")
	var heads int
	for _, l := range lines {
		if strings.HasPrefix(l, "rpt_") {
			heads++
		}
	}
	if heads != 2 {
		t.Fatalf("SECURE: a report's text forged a line of the listing (%d report lines):\n%s", heads, out)
	}
	for _, want := range []string{"rpt_1", "phishing", "reporter anonymous", "subject user " + alice,
		"look", "evil", "rpt_FAKE", "end", "rpt_2", "csam", "reporter " + alice, "grant shr_1", "2 reports"} {
		if !strings.Contains(out, want) {
			t.Fatalf("no %q in\n%s", want, out)
		}
	}
	if code, _, _ := h.Admin("reports", "extra"); code != admin.ExitUsage {
		t.Fatalf("reports extra: %d", code)
	}
}
