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
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/adminview"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/store"
)

func openReader(t *testing.T) (*store.DB, *store.Reader, cptest.AdminSeed, time.Time) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "cp.db")
	db := open(t, path)
	now := time.Date(2026, 12, 4, 14, 0, 0, 0, time.UTC)
	seed := cptest.SeedAdmin(t, db.SQL(), now)
	r, err := store.OpenReader(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.Close() })
	return db, r, seed, now
}

// SECURE: the admin dashboard's handle cannot write (ADR-0012 §3), by two
// independent layers, each tested alone: query_only on every connection,
// and the file opened read-only by SQLite (mode=ro), which holds even
// after query_only is turned off on the connection.
func TestReaderCannotWrite(t *testing.T) {
	_, r, seed, _ := openReader(t)
	ctx := context.Background()
	h := store.ReaderSQL(r)
	for _, q := range []string{
		`INSERT INTO audit_events (at, type) VALUES (1, 'user.created')`,
		`UPDATE users SET status = 'disabled'`,
		`DELETE FROM sessions`,
		`CREATE TABLE x (a)`,
		`DROP TABLE allowlist`,
	} {
		if _, err := h.ExecContext(ctx, q); err == nil {
			t.Errorf("SECURE: the reader wrote: %s", q)
		}
	}
	// The second layer alone: one connection, query_only switched off.
	conn, err := h.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	var on int
	if err := conn.QueryRowContext(ctx, `PRAGMA query_only`).Scan(&on); err != nil || on != 1 {
		t.Fatalf("SECURE: query_only = %d, %v", on, err)
	}
	if _, err := conn.ExecContext(ctx, `PRAGMA query_only = 0`); err != nil {
		t.Fatal(err)
	}
	if _, err := conn.ExecContext(ctx, `UPDATE users SET status = 'disabled' WHERE id = ?`, seed.Users[0]); err == nil ||
		!strings.Contains(strings.ToLower(err.Error()), "readonly") {
		t.Fatalf("SECURE: with query_only off, the read-only open did not refuse the write: %v", err)
	}
}

// SECURE: the reader's methods are queries only: every exported method's
// name is a read (a new method that writes would have to be named so, and
// the handle above would refuse it anyway).
func TestReaderMethodsAreReads(t *testing.T) {
	typ := reflect.TypeOf(&store.Reader{})
	reads := map[string]bool{"Overview": true, "Versions": true, "Users": true, "User": true, "Machines": true, "Machine": true,
		"Enrollments": true, "Signups": true, "EntryEmail": true, "Relay": true, "Audit": true, "Database": true,
		"SigningKeys": true, "Reports": true, "ReportText": true, "Close": true}
	for i := range typ.NumMethod() {
		if m := typ.Method(i); !reads[m.Name] {
			t.Errorf("SECURE: store.Reader has %s, not a known read: review it and add it here", m.Name)
		}
	}
}

func TestReaderRefusesOtherSchema(t *testing.T) {
	path := filepath.Join(t.TempDir(), "cp.db")
	db := open(t, path)
	if _, err := db.SQL().Exec(`INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (999, 'x', x'00', 0)`); err != nil {
		t.Fatal(err)
	}
	if _, err := store.OpenReader(context.Background(), path); err == nil {
		t.Fatal("a newer schema was read")
	}
}

func TestReaderQueries(t *testing.T) {
	_, r, seed, now := openReader(t)
	ctx := context.Background()

	o, err := r.Overview(ctx, now, now.Add(-24*time.Hour), seed.Month, adminview.Allowances{Own: 7_000_000_000, Shared: 7_000_000_000})
	if err != nil {
		t.Fatal(err)
	}
	if o.UsersTotal != 3 || o.UsersActive != 2 || o.UsersDisabled != 1 || o.MachinesActive != 1 || o.MachinesRemoved != 1 {
		t.Errorf("overview totals %+v", o)
	}
	if o.EventCounts["session.created"] != 6 || o.EventCounts["machine.auth_failed"] != 1 || o.EventCounts["signup.refused"] != 1 {
		t.Errorf("event counts %v", o.EventCounts)
	}
	if o.InvitedNotSignedIn != 1 || o.EnrollmentsPending != 1 || len(o.Daily) != 30 || o.Daily[29].Day != "2026-12-04" {
		t.Errorf("overview %+v", o)
	}
	// 3, 6 and 9 GB against 7 GB, but Users[0]'s own allowance is 1 GB:
	// two over, one near (>= 80%: 6 GB > 5.6 GB). Two reports, both in the day.
	if o.RelayMonth != 18_000_000_000 || o.RelayOver != 2 || o.RelayNear != 1 {
		t.Errorf("relay %d over %d near %d", o.RelayMonth, o.RelayOver, o.RelayNear)
	}
	if o.ReportsTotal != 2 || o.ReportsInWindow != 2 {
		t.Errorf("reports %d in window %d", o.ReportsTotal, o.ReportsInWindow)
	}
	if o, _ := r.Overview(ctx, now, now.Add(-24*time.Hour), seed.Month, adminview.Allowances{Own: -1, Shared: -1}); o.RelayOver != 1 || o.RelayNear != 0 {
		t.Errorf("unlimited plan: over %d near %d (Users[0]'s override still counts)", o.RelayOver, o.RelayNear)
	}
	reps, total, err := r.Reports(ctx, 0, 50)
	if err != nil || total != 2 || len(reps) != 2 || reps[0].ID != seed.Reports[1] || reps[0].ReporterUserID != "" ||
		reps[1].SubjectUserID != seed.Users[0] || reps[1].TextBytes != len(seed.ReportTexts[0]) {
		t.Errorf("reports %+v %d %v", reps, total, err)
	}
	text, tenant, err := r.ReportText(ctx, seed.Reports[0])
	if err != nil || text != seed.ReportTexts[0] || tenant != seed.Tenants[0] {
		t.Errorf("report text %q %q %v", text, tenant, err)
	}
	if _, tenant, _ := r.ReportText(ctx, seed.Reports[1]); tenant != "" {
		t.Errorf("a grant's report has a tenant %q", tenant)
	}
	if _, _, err := r.ReportText(ctx, "rp_nope"); err != store.ErrNotFound {
		t.Errorf("unknown report: %v", err)
	}

	users, total, err := r.Users(ctx, adminview.UserQuery{Limit: 1000, Now: now, Month: seed.Month, Sort: "relay", Desc: true})
	if err != nil || total != 3 || len(users) != 3 || users[0].ID != seed.Users[2] || users[0].RelayMonthBytes != 9_000_000_000 {
		t.Fatalf("users %+v %d %v", users, total, err)
	}
	if users[2].SessionsLive != 1 || users[2].Machines != 1 {
		t.Errorf("user counts %+v", users[2])
	}
	for i, u := range users {
		if want := map[string]string{seed.Users[0]: seed.Emails[0], seed.Users[1]: seed.Emails[1], seed.Users[2]: seed.Emails[2]}[u.ID]; u.Email != want {
			t.Errorf("user %d: email %q, want %q", i, u.Email, want)
		}
	}
	one, total, _ := r.Users(ctx, adminview.UserQuery{Email: "seed-person-1@lem.test", Limit: 50, Now: now})
	if total != 1 || one[0].ID != seed.Users[1] || one[0].Email != seed.Emails[1] {
		t.Errorf("by email %+v", one)
	}
	part, total, _ := r.Users(ctx, adminview.UserQuery{Email: "person-1@", Limit: 50, Now: now})
	if total != 1 || part[0].ID != seed.Users[1] {
		t.Errorf("by a part of an email %+v", part)
	}
	if like, total, _ := r.Users(ctx, adminview.UserQuery{Email: "seed%", Limit: 50, Now: now}); total != 0 || len(like) != 0 {
		t.Errorf("a LIKE pattern in the email search matched %d", total)
	}
	pre, _, _ := r.Users(ctx, adminview.UserQuery{IDPrefix: "u_01SEEDUSER%", Limit: 50, Now: now})
	if len(pre) != 0 {
		t.Errorf("a LIKE pattern in the id search matched %d", len(pre))
	}

	d, err := r.User(ctx, seed.Users[0], now)
	if err != nil {
		t.Fatal(err)
	}
	if d.User.Email != seed.Emails[0] || len(d.Sessions) != 2 || len(d.Machines) != 1 || d.Workspace == nil || d.Workspace.Revision != 7 ||
		len(d.Entries) != 1 || len(d.Relay) != 2 || len(d.Events) == 0 || d.User.Plan != "free" || len(d.Overrides) != 2 ||
		d.Overrides[1].Key != "relay" || d.Overrides[1].Note != seed.OverrideNote {
		t.Errorf("user detail %+v", d)
	}
	if _, err := r.User(ctx, "u_nope", now); err != store.ErrNotFound {
		t.Errorf("unknown user: %v", err)
	}

	ms, total, err := r.Machines(ctx, adminview.MachineQuery{Limit: 50})
	if err != nil || total != 2 || len(ms) != 2 {
		t.Fatalf("machines %+v %v", ms, err)
	}
	yes := true
	ms, total, _ = r.Machines(ctx, adminview.MachineQuery{Limit: 50, Online: &yes, OnlineIs: []string{seed.Machines[0]}})
	if total != 1 || ms[0].ID != seed.Machines[0] {
		t.Errorf("online filter %+v", ms)
	}
	md, err := r.Machine(ctx, seed.Machines[0], now)
	if err != nil {
		t.Fatal(err)
	}
	if md.Inventory == nil || md.Inventory.Terminals["running"] != 1 || md.Inventory.Terminals["exited"] != 1 ||
		md.Inventory.Apps["reachable"] != 1 || len(md.Keys) != 1 || md.Machine.Fingerprint == "" || md.Enrollment == nil {
		t.Errorf("machine detail %+v %+v", md, md.Inventory)
	}

	es, total, err := r.Enrollments(ctx, adminview.EnrollmentQuery{Limit: 50, Now: now})
	if err != nil || total != 5 {
		t.Fatalf("enrollments %d %v", total, err)
	}
	for _, e := range es {
		if e.Status == "approved" && !e.Expired {
			t.Errorf("an approved enrollment past its expiry is not expired: %+v", e)
		}
	}

	s, err := r.Signups(ctx, now)
	if err != nil || len(s.Entries) != 4 || len(s.Recent) != 1 || s.In24h != 1 || len(s.WithoutEntry) != 0 {
		t.Fatalf("signups %+v %v", s, err)
	}
	if len(s.RecentUsers) != len(seed.Users) || len(s.DisabledUsers) != 1 || s.DisabledUsers[0].UserID != seed.Disabled ||
		s.DisabledUsers[0].Status != "disabled" {
		t.Errorf("recent users %+v, disabled users %+v", s.RecentUsers, s.DisabledUsers)
	}
	if e, _ := r.EntryEmail(ctx, seed.Entries[3]); e != "seed-invited@lem.test" {
		t.Errorf("entry email %q", e)
	}

	rel, err := r.Relay(ctx, seed.Month, adminview.Allowances{Own: 7_000_000_000, Shared: 7_000_000_000})
	if err != nil || len(rel.Months) != 2 || rel.MonthBytes != 18_000_000_000 || len(rel.Users) != 3 || len(rel.Streams) != 1 ||
		len(rel.Streams[0].Boot) != 8 {
		t.Fatalf("relay %+v %v", rel, err)
	}

	ev, err := r.Audit(ctx, adminview.AuditQuery{Limit: 5})
	if err != nil || len(ev) != 5 {
		t.Fatalf("audit %d %v", len(ev), err)
	}
	older, _ := r.Audit(ctx, adminview.AuditQuery{Limit: 100, Before: ev[4].ID})
	for _, e := range older {
		if e.ID >= ev[4].ID {
			t.Fatalf("before %d returned %d", ev[4].ID, e.ID)
		}
	}
	byUser, _ := r.Audit(ctx, adminview.AuditQuery{Limit: 100, UserID: seed.Users[1]})
	if len(byUser) != 4 {
		t.Errorf("events of user 1: %d", len(byUser))
	}
	sec, _ := r.Audit(ctx, adminview.AuditQuery{Limit: 100, Types: []string{"machine.auth_failed", "signup.refused"}})
	if len(sec) != 2 {
		t.Errorf("by types: %d", len(sec))
	}

	db, err := r.Database(ctx)
	if err != nil || db.SchemaVersion != len(store.Migrations()) || db.Counts["users"] != 3 || db.SizeBytes == 0 {
		t.Fatalf("database %+v %v", db, err)
	}
	if k, err := r.SigningKeys(ctx); err != nil || len(k) != 1 {
		t.Fatalf("keys %v %v", k, err)
	}
}

// Wherever a list shows a user's or a machine's id, the user's email or
// the machine's name is read beside it, by a join (the operator's decisions
// of 2026-12-06); a user or machine no longer there leaves the id alone.
func TestReaderEmailsAndNamesBesideIDs(t *testing.T) {
	db, r, seed, now := openReader(t)
	ctx := context.Background()
	// Enrollments[2] re-keys the removed machine; an event names a user and
	// a machine that are not there.
	for _, q := range []string{
		`UPDATE enrollments SET replaces_machine_id = '` + seed.Machines[1] + `' WHERE id = '` + seed.Enrollments[2] + `'`,
		`INSERT INTO audit_events (at, type, actor_user_id, machine_id) VALUES (1, 'machine.renamed', 'u_gone', 'm_gone')`,
	} {
		if _, err := db.SQL().Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	email := map[string]string{"": ""}
	for i, u := range seed.Users {
		email[u] = seed.Emails[i]
	}
	name := map[string]string{"": ""}
	for i, m := range seed.Machines {
		name[m] = seed.Aliases[i]
	}

	ms, _, err := r.Machines(ctx, adminview.MachineQuery{Limit: 50})
	if err != nil || len(ms) != 2 {
		t.Fatalf("machines %+v %v", ms, err)
	}
	for _, m := range ms {
		if m.Name != name[m.ID] || m.OwnerEmail != email[m.OwnerUserID] || m.OwnerEmail == "" {
			t.Errorf("machine %s: name %q owner email %q", m.ID, m.Name, m.OwnerEmail)
		}
	}
	for search, want := range map[string]int{"seed-alias-1": 1, "alias": 2, "person-0@": 1, "lem.test": 2, "person-1": 1,
		"seed-person": 2, "seed%": 0, "seed_alias": 0, "nobody": 0} {
		got, total, err := r.Machines(ctx, adminview.MachineQuery{Search: search, Limit: 50})
		if err != nil || total != want || len(got) != want {
			t.Errorf("machines searched for %q: %d (%d rows), want %d (%v)", search, total, len(got), want, err)
		}
	}
	// The search is case-insensitive: the handler lower-cases it, the query
	// the name and the address.
	if _, err := db.SQL().Exec(`UPDATE machines SET alias = 'Studio-BOX' WHERE id = ?`, seed.Machines[0]); err != nil {
		t.Fatal(err)
	}
	if got, total, _ := r.Machines(ctx, adminview.MachineQuery{Search: "studio-box", Limit: 50}); total != 1 || got[0].ID != seed.Machines[0] {
		t.Errorf("a case-insensitive name search: %+v", got)
	}
	name[seed.Machines[0]] = "Studio-BOX"
	// Each sort to an order no other gives: by enrollment Machines[0]
	// first, by name (Studio-BOX) Machines[1] first, by owner Machines[1]
	// first once the owners are swapped. Users by email: Users[0], [1],
	// [2]; by creation Users[1] is the oldest.
	if _, err := db.SQL().Exec(`UPDATE machines SET owner_user_id = CASE id WHEN ?1 THEN ?2 ELSE ?3 END`, seed.Machines[0],
		seed.Users[1], seed.Users[0]); err != nil {
		t.Fatal(err)
	}
	m0, m1 := seed.Machines[0], seed.Machines[1]
	for _, c := range []struct {
		sort string
		desc bool
		want []string
	}{{"enrolled", false, []string{m0, m1}}, {"name", false, []string{m1, m0}}, {"name", true, []string{m0, m1}},
		{"owner", false, []string{m1, m0}}, {"owner", true, []string{m0, m1}}} {
		got, _, err := r.Machines(ctx, adminview.MachineQuery{Sort: c.sort, Desc: c.desc, Limit: 50})
		var ids []string
		for _, m := range got {
			ids = append(ids, m.ID)
		}
		if err != nil || !slices.Equal(ids, c.want) {
			t.Errorf("machines by %s (desc %v): %v, want %v (%v)", c.sort, c.desc, ids, c.want, err)
		}
	}
	if _, err := db.SQL().Exec(`UPDATE machines SET owner_user_id = CASE id WHEN ?1 THEN ?2 ELSE ?3 END`, seed.Machines[0],
		seed.Users[0], seed.Users[1]); err != nil {
		t.Fatal(err)
	}
	u0, u1, u2 := seed.Users[0], seed.Users[1], seed.Users[2]
	for _, c := range []struct {
		sort string
		desc bool
		want []string
	}{{"created", false, []string{u1, u0, u2}}, {"email", false, []string{u0, u1, u2}}, {"email", true, []string{u2, u1, u0}}} {
		users, _, err := r.Users(ctx, adminview.UserQuery{Sort: c.sort, Desc: c.desc, Limit: 50, Now: now})
		var ids []string
		for _, u := range users {
			ids = append(ids, u.ID)
		}
		if err != nil || !slices.Equal(ids, c.want) {
			t.Errorf("users by %s (desc %v): %v, want %v (%v)", c.sort, c.desc, ids, c.want, err)
		}
	}

	md, err := r.Machine(ctx, seed.Machines[0], now)
	if err != nil || md.Machine.Name != "Studio-BOX" || md.Machine.OwnerEmail != seed.Emails[0] || md.Enrollment == nil ||
		md.Enrollment.ApproverEmail != seed.Emails[0] || md.Enrollment.MachineName != "Studio-BOX" {
		t.Errorf("machine detail %+v %+v (%v)", md.Machine, md.Enrollment, err)
	}
	for _, e := range md.Events {
		if e.MachineName != "Studio-BOX" || e.ActorEmail != email[e.ActorUserID] {
			t.Errorf("machine event %+v", e)
		}
	}

	es, _, err := r.Enrollments(ctx, adminview.EnrollmentQuery{Limit: 50, Now: now})
	if err != nil || len(es) != 5 {
		t.Fatalf("enrollments %+v %v", es, err)
	}
	for _, e := range es {
		if e.ApproverEmail != email[e.ApproverUserID] || e.MachineName != name[e.MachineID] ||
			e.ReplacesMachineName != name[e.ReplacesMachineID] {
			t.Errorf("enrollment %+v", e)
		}
		if e.ID == seed.Enrollments[2] && (e.ReplacesMachineID != seed.Machines[1] || e.ReplacesMachineName != seed.Aliases[1] ||
			e.ApproverUserID != "" || e.ApproverEmail != "") {
			t.Errorf("the re-keying enrollment %+v", e)
		}
	}

	s, err := r.Signups(ctx, now)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range s.Entries {
		if e.UserEmail != email[e.UserID] {
			t.Errorf("entry %s: user email %q", e.ID, e.UserEmail)
		}
		if e.ID == seed.Entries[3] && (e.UserID != "" || e.UserEmail != "") {
			t.Errorf("the invitation never bound carries a user: %+v", e)
		}
	}
	// A bound entry whose own address is not its user's email now: the row
	// reads the user's.
	if i := slices.IndexFunc(s.Entries, func(e adminview.AllowEntry) bool { return e.ID == seed.Entries[1] }); i < 0 ||
		s.Entries[i].UserEmail != seed.Emails[1] {
		t.Errorf("the entry bound to Users[1]: %+v", s.Entries)
	}
	if e, _ := r.EntryEmail(ctx, seed.Entries[1]); e != seed.OldEntryEmail || e == seed.Emails[1] {
		t.Errorf("the entry's own address %q", e)
	}
	if _, err := db.SQL().Exec(`DELETE FROM allowlist WHERE id = ?`, seed.Entries[1]); err != nil {
		t.Fatal(err)
	}
	if s, _ := r.Signups(ctx, now); len(s.WithoutEntry) != 1 || s.WithoutEntry[0].UserID != seed.Users[1] ||
		s.WithoutEntry[0].UserEmail != seed.Emails[1] {
		t.Errorf("users without an entry %+v", s.WithoutEntry)
	}

	rel, err := r.Relay(ctx, seed.Month, adminview.Allowances{Own: 7_000_000_000, Shared: 7_000_000_000})
	if err != nil || len(rel.Users) != 3 {
		t.Fatalf("relay %+v %v", rel, err)
	}
	for _, u := range rel.Users {
		if u.UserEmail != email[u.UserID] || u.UserEmail == "" {
			t.Errorf("relay user %+v", u)
		}
	}

	reps, _, err := r.Reports(ctx, 0, 50)
	if err != nil || len(reps) != 2 || reps[1].ReporterEmail != seed.Emails[1] || reps[1].SubjectEmail != seed.Emails[0] ||
		reps[0].ReporterEmail != "" || reps[0].SubjectEmail != "" {
		t.Errorf("reports %+v %v", reps, err)
	}

	ev, err := r.Audit(ctx, adminview.AuditQuery{Limit: 100})
	if err != nil || len(ev) == 0 {
		t.Fatalf("audit %d %v", len(ev), err)
	}
	var gone, named bool
	for _, e := range ev {
		if e.ActorUserID == "u_gone" {
			gone = e.ActorEmail == "" && e.MachineID == "m_gone" && e.MachineName == ""
			continue
		}
		if e.ActorEmail != email[e.ActorUserID] || e.MachineName != name[e.MachineID] {
			t.Errorf("event %+v", e)
		}
		named = named || (e.MachineName != "" && e.ActorEmail != "")
	}
	if !gone || !named {
		t.Errorf("the gone user's event shows ids alone: %v; an event names both: %v", gone, named)
	}
	byMachine, _ := r.Audit(ctx, adminview.AuditQuery{Limit: 100, MachineID: seed.Machines[0], Types: []string{"machine.enrolled"}})
	if len(byMachine) != 1 || byMachine[0].MachineName != "Studio-BOX" || byMachine[0].Alias != seed.Aliases[0] {
		t.Errorf("the machine's events filtered: %+v", byMachine)
	}
	// The store reads a machine's names at an event as they were (the
	// handler blanks them in the log): its name now, at the rename, before.
	renamed, _ := r.Audit(ctx, adminview.AuditQuery{Limit: 100, MachineID: seed.Machines[0], Types: []string{"machine.renamed"}})
	if len(renamed) != 1 || renamed[0].MachineName != "Studio-BOX" || renamed[0].Alias != seed.Aliases[0] ||
		renamed[0].PreviousAlias != seed.OldName {
		t.Errorf("the rename: %+v", renamed)
	}
	ud, err := r.User(ctx, seed.Users[0], now)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range ud.Events {
		if e.ActorEmail != email[e.ActorUserID] || e.MachineName != name[e.MachineID] {
			t.Errorf("user event %+v", e)
		}
	}
}

// Every list is capped (ADR-0012 §5), whatever is asked.
func TestReaderBounds(t *testing.T) {
	db, r, _, now := openReader(t)
	ctx := context.Background()
	for i := range store.MaxPage + 20 {
		if _, err := db.SQL().Exec(`INSERT INTO audit_events (at, type, reason) VALUES (?, 'session.sign_in_failed', 'seed')`, i); err != nil {
			t.Fatal(err)
		}
	}
	if _, _, err := r.Users(ctx, adminview.UserQuery{Limit: 1 << 30, Offset: 1 << 30, Now: now}); err != nil {
		t.Fatal(err)
	}
	ev, err := r.Audit(ctx, adminview.AuditQuery{Limit: 1 << 30})
	if err != nil || len(ev) > store.MaxPage {
		t.Fatalf("audit %d %v", len(ev), err)
	}
	// A cancelled context stops a query.
	cctx, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := r.Audit(cctx, adminview.AuditQuery{Limit: 10}); err == nil {
		t.Fatal("a cancelled query ran")
	}
}
