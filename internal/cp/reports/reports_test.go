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

package reports_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/reports"
	"github.com/lem-app/lem/internal/cp/store"
)

var t0 = time.Unix(1_800_000_000, 0).UTC()

type clock struct{ t time.Time }

func (c *clock) now() time.Time { return c.t }

func (c *clock) add(d time.Duration) { c.t = c.t.Add(d) }

// net is the i-th distinct /24.
func net(i int) string { return fmt.Sprintf("10.%d.%d.0/24", i/256, i%256) }

func grants(ids ...string) reports.GrantCheck {
	return func(_ context.Context, id, _ string, _ []byte) (bool, error) {
		for _, x := range ids {
			if x == id {
				return true, nil
			}
		}
		return false, nil
	}
}

func anyGrant(context.Context, string, string, []byte) (bool, error) { return true, nil }

func setup(t *testing.T, exists reports.GrantCheck) (*reports.Intake, *store.DB, *clock) {
	t.Helper()
	db, err := store.Open(context.Background(), filepath.Join(t.TempDir(), "cp.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	for _, id := range []string{"u_A", "u_B", "u_C"} {
		if _, _, _, err := db.SignInUser(context.Background(), store.Identity{Issuer: "https://i.test", Subject: id},
			store.Admission{Open: true}, id, "t_"+id, "Personal", t0); err != nil {
			t.Fatal(err)
		}
	}
	c := &clock{t: t0}
	return reports.New(reports.Options{DB: db, Now: c.now, GrantExists: exists, AbuseContact: abuseContact}), db, c
}

const abuseContact = "abuse@example.org"

func stored(t *testing.T, db *store.DB) int {
	t.Helper()
	rs, err := db.Reports(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	return len(rs)
}

// logs captures slog's default output for the test.
func logs(t *testing.T) *bytes.Buffer {
	t.Helper()
	var b bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&b, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })
	return &b
}

// A report within the limits is stored with an rpt ID (letters and
// digits only: rpt and a ULID) and audited
// (report.received, the reporter as actor), its text as given.
func TestSubmitStores(t *testing.T) {
	ctx := context.Background()
	in, db, _ := setup(t, grants("shr_1"))
	id, err := in.Submit(ctx, reports.Submission{ReporterUserID: "u_A", Network: "203.0.113.0/24",
		SubjectUserID: "u_B", SubjectGrantID: "shr_1", Reason: "spam", Text: "unwanted"})
	if err != nil || !regexp.MustCompile(store.ReportIDPattern).MatchString(id) {
		t.Fatalf("submit: %q %v", id, err)
	}
	rs, _ := db.Reports(ctx)
	if len(rs) != 1 || rs[0].ID != id || rs[0].ReporterUserID != "u_A" || rs[0].SubjectUserID != "u_B" ||
		rs[0].SubjectGrantID != "shr_1" || rs[0].Reason != "spam" || rs[0].Text != "unwanted" || !rs[0].CreatedAt.Equal(t0) {
		t.Fatalf("stored %+v", rs)
	}
	evs, _ := db.AuditEvents(ctx, audit.ReportReceived)
	if len(evs) != 1 || evs[0].ActorID != "u_A" || evs[0].Reason != "spam" {
		t.Fatalf("audit %+v", evs)
	}
	// Each sharing category is one a report takes.
	for i, r := range []string{"impersonation", "harassment", "spam"} {
		if _, err := in.Submit(ctx, reports.Submission{Network: net(i), SubjectUserID: "u_C", Reason: r}); err != nil {
			t.Fatalf("%s: %v", r, err)
		}
	}
	// Not a report: refused before any limit, nothing stored.
	for _, s := range []reports.Submission{
		{Network: net(9), Reason: "spam"}, // no subject
		{Network: net(9), SubjectUserID: "u_B", Reason: "rude"},
		{Network: net(9), SubjectUserID: "u_B", Reason: "spam", Text: strings.Repeat("x", store.MaxReportText+1)},
		{Network: net(9), SubjectUserID: "u_B", Reason: "spam", Text: "\xff"},
	} {
		if _, err := in.Submit(ctx, s); !errors.Is(err, store.ErrBadReport) {
			t.Fatalf("%+v: %v", s, err)
		}
	}
	if n := stored(t, db); n != 4 {
		t.Fatalf("%d stored", n)
	}
}

// SECURE: one reporting user files at most PerReporter reports an hour,
// whatever networks they come from; the next hour they may again.
func TestReporterLimit(t *testing.T) {
	ctx := context.Background()
	in, db, c := setup(t, anyGrant)
	for i := 0; i < reports.PerReporter; i++ {
		if _, err := in.Submit(ctx, reports.Submission{ReporterUserID: "u_A", Network: net(i),
			SubjectGrantID: fmt.Sprintf("shr_%d", i), Reason: "spam"}); err != nil {
			t.Fatalf("report %d: %v", i, err)
		}
	}
	_, err := in.Submit(ctx, reports.Submission{ReporterUserID: "u_A", Network: net(99), SubjectGrantID: "shr_x", Reason: "spam"})
	if !errors.Is(err, reports.ErrLimited) {
		t.Fatalf("SECURE: report %d by one user: %v", reports.PerReporter+1, err)
	}
	if n := stored(t, db); n != reports.PerReporter {
		t.Fatalf("SECURE: %d stored", n)
	}
	c.add(time.Hour + time.Second)
	if _, err := in.Submit(ctx, reports.Submission{ReporterUserID: "u_A", Network: net(99), SubjectGrantID: "shr_x", Reason: "spam"}); err != nil {
		t.Fatalf("the next hour: %v", err)
	}
}

// SECURE: one source network files at most PerNetwork reports an hour,
// anonymous or signed in; another network is not charged.
func TestNetworkLimit(t *testing.T) {
	ctx := context.Background()
	in, db, _ := setup(t, anyGrant)
	for i := 0; i < reports.PerNetwork; i++ {
		if _, err := in.Submit(ctx, reports.Submission{Network: "2001:db8:1::/48", SubjectGrantID: fmt.Sprintf("shr_%d", i),
			Reason: "phishing"}); err != nil {
			t.Fatalf("report %d: %v", i, err)
		}
	}
	for _, s := range []reports.Submission{
		{Network: "2001:db8:1::/48", SubjectGrantID: "shr_x", Reason: "phishing"},
		{ReporterUserID: "u_A", Network: "2001:db8:1::/48", SubjectGrantID: "shr_x", Reason: "phishing"},
	} {
		if _, err := in.Submit(ctx, s); !errors.Is(err, reports.ErrLimited) {
			t.Fatalf("SECURE: over the network's limit: %v", err)
		}
	}
	if _, err := in.Submit(ctx, reports.Submission{Network: "2001:db8:2::/48", SubjectGrantID: "shr_x", Reason: "phishing"}); err != nil {
		t.Fatalf("another network: %v", err)
	}
	if n := stored(t, db); n != reports.PerNetwork+1 {
		t.Fatalf("SECURE: %d stored", n)
	}
}

// SECURE: one user, and one grant, are named by at most PerSubject reports
// a day, from however many reporters and networks.
func TestSubjectLimit(t *testing.T) {
	ctx := context.Background()
	in, db, c := setup(t, anyGrant)
	for i := 0; i < reports.PerSubject; i++ {
		if _, err := in.Submit(ctx, reports.Submission{Network: net(i), SubjectUserID: "u_B", Reason: "harassment"}); err != nil {
			t.Fatalf("report %d: %v", i, err)
		}
		if _, err := in.Submit(ctx, reports.Submission{Network: net(100 + i), SubjectGrantID: "shr_1", Reason: "malware"}); err != nil {
			t.Fatalf("grant report %d: %v", i, err)
		}
	}
	for _, s := range []reports.Submission{
		{Network: net(500), SubjectUserID: "u_B", Reason: "harassment"},
		{Network: net(501), SubjectGrantID: "shr_1", Reason: "malware"},
		{Network: net(502), SubjectUserID: "u_C", SubjectGrantID: "shr_1", Reason: "malware"}, // one subject over
	} {
		if _, err := in.Submit(ctx, s); !errors.Is(err, reports.ErrLimited) {
			t.Fatalf("SECURE: %+v over a subject's limit: %v", s, err)
		}
	}
	if n := stored(t, db); n != 2*reports.PerSubject {
		t.Fatalf("SECURE: %d stored", n)
	}
	// A refusal on one subject charged the other nothing.
	if _, err := in.Submit(ctx, reports.Submission{Network: net(503), SubjectUserID: "u_C", Reason: "spam"}); err != nil {
		t.Fatalf("u_C: %v", err)
	}
	c.add(24*time.Hour + time.Second)
	if _, err := in.Submit(ctx, reports.Submission{Network: net(504), SubjectUserID: "u_B", Reason: "harassment"}); err != nil {
		t.Fatalf("the next day: %v", err)
	}
}

// SECURE: the deployment stores at most DailyCap reports a day; the cap's
// alert is written once, however many are refused.
func TestDailyCap(t *testing.T) {
	ctx := context.Background()
	in, db, _ := setup(t, anyGrant)
	out := logs(t)
	for i := 0; i < reports.DailyCap; i++ {
		if _, err := in.Submit(ctx, reports.Submission{Network: net(i), SubjectGrantID: fmt.Sprintf("shr_%d", i),
			Reason: "other"}); err != nil {
			t.Fatalf("report %d: %v", i, err)
		}
	}
	for i := 0; i < 3; i++ {
		if _, err := in.Submit(ctx, reports.Submission{Network: net(1000 + i), SubjectGrantID: "shr_new",
			Reason: "other"}); !errors.Is(err, reports.ErrLimited) {
			t.Fatalf("SECURE: past the daily cap: %v", err)
		}
	}
	if n := stored(t, db); n != reports.DailyCap {
		t.Fatalf("SECURE: %d stored", n)
	}
	if n := strings.Count(out.String(), "daily cap"); n != 1 {
		t.Fatalf("%d cap alerts:\n%s", n, out)
	}
}

// SECURE: no limit that other reporters can fill refuses a csam report:
// not the shared daily cap, not a subject's limit, and not the csam
// ceiling, past which a csam report is still stored, its text cut to
// CSAMOverflowText bytes. Only its own network's and its own reporter's
// daily csam limits refuse one, so five networks flooding all day file 15.
func TestCSAMNeverRefusedByAGlobalCap(t *testing.T) {
	ctx := context.Background()
	in, db, _ := setup(t, anyGrant)
	out := logs(t)
	for i := 0; i < reports.DailyCap; i++ {
		s := reports.Submission{Network: net(i), SubjectGrantID: fmt.Sprintf("shr_%d", i), Reason: "spam"}
		if i < reports.PerSubject {
			s.SubjectGrantID = "shr_victim" // and the subject's limit too
		}
		if _, err := in.Submit(ctx, s); err != nil {
			t.Fatalf("report %d: %v", i, err)
		}
	}
	if _, err := in.Submit(ctx, reports.Submission{Network: net(2000), SubjectGrantID: "shr_new", Reason: "spam"}); !errors.Is(err, reports.ErrLimited) {
		t.Fatalf("the cap is not full: %v", err)
	}
	// Five networks, flooding: three each a day, and no more.
	flood := 0
	for n := 0; n < 5; n++ {
		for i := 0; i < 20; i++ {
			if _, err := in.Submit(ctx, reports.Submission{Network: net(2100 + n), SubjectGrantID: "shr_victim",
				Reason: store.ReasonCSAM}); err == nil {
				flood++
			} else if !errors.Is(err, reports.ErrLimited) {
				t.Fatal(err)
			}
		}
	}
	if flood != 5*reports.CSAMPerNetwork {
		t.Fatalf("SECURE: five networks filed %d csam reports", flood)
	}
	// One reporter, from new networks each time: three a day.
	for i := 0; i < reports.CSAMPerReporter+1; i++ {
		_, err := in.Submit(ctx, reports.Submission{ReporterUserID: "u_A", Network: net(2200 + i), SubjectUserID: "u_B",
			Reason: store.ReasonCSAM})
		if i < reports.CSAMPerReporter && err != nil {
			t.Fatalf("reporter's csam report %d: %v", i, err)
		}
		if i == reports.CSAMPerReporter && !errors.Is(err, reports.ErrLimited) {
			t.Fatalf("SECURE: a reporter's fourth csam report today: %v", err)
		}
	}
	// Up to the ceiling, whole; past it, still stored, cut.
	long := strings.Repeat("é", 400) // 800 bytes
	for i := flood + reports.CSAMPerReporter; i < reports.CSAMCeiling; i++ {
		if _, err := in.Submit(ctx, reports.Submission{Network: net(3000 + i), SubjectGrantID: "shr_victim",
			Reason: store.ReasonCSAM, Text: "x"}); err != nil {
			t.Fatalf("SECURE: csam report %d refused once the shared cap and the subject's limit were full: %v", i, err)
		}
	}
	for i := 0; i < 3; i++ {
		id, err := in.Submit(ctx, reports.Submission{Network: net(5000 + i), SubjectGrantID: "shr_victim",
			Reason: store.ReasonCSAM, Text: long})
		if err != nil {
			t.Fatalf("SECURE: a csam report past the ceiling was refused: %v", err)
		}
		rs, _ := db.Reports(ctx)
		for _, r := range rs {
			if r.ID == id && (r.Text != long[:reports.CSAMOverflowText] || r.SubjectGrantID != "shr_victim") {
				t.Fatalf("past the ceiling: stored %q (%d bytes)", r.Text, len(r.Text))
			}
		}
	}
	if n := stored(t, db); n != reports.DailyCap+reports.CSAMCeiling+3 {
		t.Fatalf("%d stored", n)
	}
	if n := strings.Count(out.String(), "csam ceiling"); n != 1 {
		t.Fatalf("%d ceiling alerts:\n%s", n, out)
	}
}

// SECURE: the network limiter holds at most MaxNetworks networks, and never
// evicts a live one to make room: a network at its limit stays at it however
// many others report. While the table is full, anonymous reports from new
// networks share NetworkOverflow an hour (reporting degrades, it does not
// stop), and a signed-in reporter's are held by its own limit.
func TestNetworkTableBounded(t *testing.T) {
	ctx := context.Background()
	in, db, c := setup(t, func(_ context.Context, id, _ string, _ []byte) (bool, error) { return strings.HasPrefix(id, "shr_ok"), nil })
	mine := "2001:db8:ffff::/48"
	for i := 0; i < reports.PerNetwork; i++ { // no such grant: refused, but the network is charged
		if _, err := in.Submit(ctx, reports.Submission{Network: mine, SubjectGrantID: "shr_x", Reason: "spam"}); !errors.Is(err, reports.ErrNoSuchGrant) {
			t.Fatalf("report %d: %v", i, err)
		}
	}
	for i := 0; i < reports.MaxNetworks-1; i++ {
		if _, err := in.Submit(ctx, reports.Submission{Network: fmt.Sprintf("2001:db8:%x::/48", i), SubjectGrantID: "shr_x",
			Reason: "spam"}); !errors.Is(err, reports.ErrNoSuchGrant) {
			t.Fatalf("filling, network %d: %v", i, err)
		}
	}
	if _, err := in.Submit(ctx, reports.Submission{Network: mine, SubjectGrantID: "shr_ok", Reason: "spam"}); !errors.Is(err, reports.ErrLimited) {
		t.Fatalf("SECURE: a network at its limit, with the table full: %v", err)
	}
	for i := 0; i < reports.NetworkOverflow; i++ {
		if _, err := in.Submit(ctx, reports.Submission{Network: fmt.Sprintf("198.51.%d.0/24", i), SubjectGrantID: fmt.Sprintf("shr_ok%d", i),
			Reason: store.ReasonCSAM}); err != nil {
			t.Fatalf("SECURE: a new network's report %d with the table full: %v", i, err)
		}
	}
	if _, err := in.Submit(ctx, reports.Submission{Network: "203.0.113.0/24", SubjectGrantID: "shr_ok_more", Reason: "spam"}); !errors.Is(err, reports.ErrLimited) {
		t.Fatalf("SECURE: past the overflow allowance: %v", err)
	}
	if n := in.HeldNetworks(c.now()); n != reports.MaxNetworks {
		t.Fatalf("SECURE: the limiter holds %d networks", n)
	}
	if _, err := in.Submit(ctx, reports.Submission{ReporterUserID: "u_A", Network: "203.0.113.0/24", SubjectUserID: "u_B",
		Reason: "spam"}); err != nil {
		t.Fatalf("a signed-in reporter from a new network: %v", err)
	}
	if n := stored(t, db); n != reports.NetworkOverflow+1 {
		t.Fatalf("%d stored", n)
	}
	c.add(time.Hour + time.Second)
	if _, err := in.Submit(ctx, reports.Submission{Network: "203.0.113.0/24", SubjectUserID: "u_C", Reason: "spam"}); err != nil {
		t.Fatalf("once the table aged out: %v", err)
	}
}

// SECURE: every refusal names the abuse contact (ADR-0011 §12.3), so a
// reporter turned away by a limit learns where to write instead: a report
// that is not one, a grant that does not exist, a limit. errors.Is still
// sees the reason. With no contact configured, the refusal says so.
func TestRefusalsNameTheAbuseContact(t *testing.T) {
	ctx := context.Background()
	in, _, _ := setup(t, grants("shr_1"))
	for i := 0; i < reports.PerReporter; i++ {
		if _, err := in.Submit(ctx, reports.Submission{ReporterUserID: "u_A", Network: net(i), SubjectUserID: "u_B", Reason: "spam"}); err != nil {
			t.Fatal(err)
		}
	}
	for _, c := range []struct {
		s    reports.Submission
		want error
	}{
		{reports.Submission{Network: net(50), Reason: "spam"}, store.ErrBadReport},
		{reports.Submission{Network: net(50), SubjectGrantID: "shr_2", Reason: "spam"}, reports.ErrNoSuchGrant},
		{reports.Submission{ReporterUserID: "u_A", Network: net(51), SubjectUserID: "u_B", Reason: "spam"}, reports.ErrLimited},
		{reports.Submission{ReporterUserID: "u_A", Network: net(51), SubjectUserID: "u_B", Reason: store.ReasonCSAM}, reports.ErrLimited},
	} {
		_, err := in.Submit(ctx, c.s)
		var r *reports.Refused
		if !errors.Is(err, c.want) || !errors.As(err, &r) || r.Contact != abuseContact ||
			!strings.Contains(err.Error(), "write to "+abuseContact) {
			t.Fatalf("SECURE: %+v: %v", c.s, err)
		}
	}
	db, err := store.Open(ctx, filepath.Join(t.TempDir(), "cp.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	none := reports.New(reports.Options{DB: db})
	if _, err := none.Submit(ctx, reports.Submission{Network: net(1), Reason: "spam"}); err == nil ||
		!strings.Contains(err.Error(), "names no abuse contact") {
		t.Fatalf("no contact: %v", err)
	}
}

// SECURE: a report naming a grant is stored only if the grant exists; with
// no way to know (GrantExists nil) none is. A lookup's error passes
// through. A refused report stores nothing.
func TestGrantMustExist(t *testing.T) {
	ctx := context.Background()
	in, db, _ := setup(t, grants("shr_real"))
	if _, err := in.Submit(ctx, reports.Submission{Network: net(1), SubjectGrantID: "shr_made_up", Reason: "spam"}); !errors.Is(err, reports.ErrNoSuchGrant) {
		t.Fatalf("SECURE: a grant that does not exist: %v", err)
	}
	if _, err := in.Submit(ctx, reports.Submission{Network: net(1), SubjectGrantID: "shr_real", Reason: "spam"}); err != nil {
		t.Fatal(err)
	}
	none, db2, _ := setup(t, nil)
	if _, err := none.Submit(ctx, reports.Submission{Network: net(1), SubjectGrantID: "shr_real", Reason: "spam"}); !errors.Is(err, reports.ErrNoSuchGrant) {
		t.Fatalf("SECURE: no GrantExists: %v", err)
	}
	if _, err := none.Submit(ctx, reports.Submission{Network: net(1), SubjectUserID: "u_B", Reason: "spam"}); err != nil {
		t.Fatalf("a user report without GrantExists: %v", err)
	}
	boom := errors.New("boom")
	failing, _, _ := setup(t, func(context.Context, string, string, []byte) (bool, error) { return false, boom })
	if _, err := failing.Submit(ctx, reports.Submission{Network: net(1), SubjectGrantID: "shr_real", Reason: "spam"}); !errors.Is(err, boom) {
		t.Fatalf("a lookup error: %v", err)
	}
	if stored(t, db) != 1 || stored(t, db2) != 1 {
		t.Fatal("SECURE: a refused report was stored")
	}
}

// SECURE: the grant check is asked about the reporter and the link they
// presented, and a grant the reporter is not a party to is refused as one
// that does not exist. The link reaches the check only: the stored report
// does not hold it.
func TestGrantCheckNamesReporter(t *testing.T) {
	ctx := context.Background()
	var asked []string
	link := []byte("the link's hash, thirty-two byte")
	in, db, _ := setup(t, func(_ context.Context, id, reporter string, linkHash []byte) (bool, error) {
		asked = append(asked, fmt.Sprintf("%s/%s/%t", id, reporter, linkHash != nil))
		return id == "shr_real" && (reporter == "u_A" || (reporter == "u_C" && bytes.Equal(linkHash, link))), nil
	})
	if _, err := in.Submit(ctx, reports.Submission{ReporterUserID: "u_B", Network: net(1), SubjectGrantID: "shr_real",
		Reason: "spam"}); !errors.Is(err, reports.ErrNoSuchGrant) {
		t.Fatalf("SECURE: a grant the reporter is not a party to: %v", err)
	}
	if _, err := in.Submit(ctx, reports.Submission{ReporterUserID: "u_C", Network: net(1), SubjectGrantID: "shr_real",
		Reason: "spam", LinkTokenHash: []byte("another link's hash, 32 bytes...")}); !errors.Is(err, reports.ErrNoSuchGrant) {
		t.Fatalf("SECURE: a link that proves nothing: %v", err)
	}
	if _, err := in.Submit(ctx, reports.Submission{ReporterUserID: "u_A", Network: net(2), SubjectGrantID: "shr_real",
		Reason: "spam"}); err != nil {
		t.Fatal(err)
	}
	if _, err := in.Submit(ctx, reports.Submission{ReporterUserID: "u_C", Network: net(3), SubjectGrantID: "shr_real",
		Reason: "spam", Text: "a scam", LinkTokenHash: link}); err != nil {
		t.Fatal(err)
	}
	if strings.Join(asked, " ") != "shr_real/u_B/false shr_real/u_C/true shr_real/u_A/false shr_real/u_C/true" || stored(t, db) != 2 {
		t.Fatalf("asked %q, stored %d", asked, stored(t, db))
	}
	rs, err := db.Reports(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range rs {
		if strings.Contains(fmt.Sprintf("%+v", r), string(link)) {
			t.Fatalf("SECURE: the report holds the link: %+v", r)
		}
	}
}

// SECURE: the intake holds no address: a network that is not a masked
// IPv4 /24 or IPv6 /48 is refused, and every key its limiters hold is a
// user, a /24 or /48, a subject or the cap's.
func TestNoFullAddress(t *testing.T) {
	ctx := context.Background()
	in, _, _ := setup(t, anyGrant)
	for _, n := range []string{"", "203.0.113.7", "203.0.113.7/32", "203.0.113.0/25", "203.0.113.5/24",
		"2001:db8::1", "2001:db8::/64", "2001:db8:0:1::/48", "::ffff:203.0.113.0/120", "nonsense"} {
		if _, err := in.Submit(ctx, reports.Submission{ReporterUserID: "u_A", Network: n, SubjectUserID: "u_B",
			Reason: "spam"}); !errors.Is(err, store.ErrBadReport) {
			t.Fatalf("SECURE: network %q taken: %v", n, err)
		}
	}
	for _, n := range []string{"203.0.113.0/24", "2001:db8:5::/48"} {
		if _, err := in.Submit(ctx, reports.Submission{ReporterUserID: "u_A", Network: n, SubjectUserID: "u_B",
			SubjectGrantID: "shr_1", Reason: "spam"}); err != nil {
			t.Fatal(err)
		}
	}
	want := map[string]bool{"user:u_A": true, "203.0.113.0/24": true, "2001:db8:5::/48": true, "user:u_B": true,
		"grant:shr_1": true, "all": true}
	keys := in.HeldKeys(t0)
	if len(keys) != len(want) {
		t.Fatalf("SECURE: keys %q", keys)
	}
	for _, k := range keys {
		if !want[k] {
			t.Fatalf("SECURE: the intake holds %q", k)
		}
	}
}

// Alerts are coalesced: the first report writes a line at once, later ones
// within AlertEvery only count, and the next line (from a report or Flush,
// whichever comes first once AlertEvery has passed) carries the count
// since the last. Nothing stored, nothing written.
func TestAlertsCoalesce(t *testing.T) {
	ctx := context.Background()
	in, _, c := setup(t, anyGrant)
	out := logs(t)
	lines := func() []string {
		var l []string
		for _, s := range strings.Split(out.String(), "\n") {
			if strings.Contains(s, reports.AlertPrefix) {
				l = append(l, s)
			}
		}
		return l
	}
	submit := func(i int) {
		if _, err := in.Submit(ctx, reports.Submission{Network: net(i), SubjectGrantID: fmt.Sprintf("shr_%d", i), Reason: "spam"}); err != nil {
			t.Fatal(err)
		}
	}
	in.Flush()
	if len(lines()) != 0 {
		t.Fatalf("a line with nothing stored: %q", lines())
	}
	submit(0)
	if l := lines(); len(l) != 1 || !strings.Contains(l[0], "1 new") {
		t.Fatalf("first report: %q", l)
	}
	for i := 1; i <= 4; i++ {
		c.add(5 * time.Minute)
		submit(i)
	}
	c.add(10 * time.Minute)
	in.Flush()
	if l := lines(); len(l) != 1 {
		t.Fatalf("within the hour: %q", l)
	}
	c.add(time.Hour)
	in.Flush()
	if l := lines(); len(l) != 2 || !strings.Contains(l[1], "4 new") {
		t.Fatalf("after the hour: %q", l)
	}
	in.Flush()
	if l := lines(); len(l) != 2 {
		t.Fatalf("a second flush: %q", l)
	}
	c.add(time.Hour)
	submit(5)
	if l := lines(); len(l) != 3 || !strings.Contains(l[2], "1 new") {
		t.Fatalf("an hour later: %q", l)
	}
}
