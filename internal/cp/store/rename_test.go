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
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/store"
)

// Migration 11 on a version-10 database holding what real ones can: two
// active machines of one tenant sharing an alias (approval allowed it),
// a removed machine with an active one's alias, a re-keyed machine (two
// confirmations), a confirmation whose machine row is gone, and other
// events. It applies, fills each confirmation's alias from its machine,
// leaves everything else NULL, and changes no machine.
func TestMigration11OnVersion10(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "cp.db")
	steps := store.Migrations()
	if len(steps) < 11 || steps[10].Version != 11 {
		t.Fatalf("migration 11 missing: %d steps", len(steps))
	}
	old, err := sql.Open("sqlite", "file:"+path)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	if err := store.Migrate(ctx, old, steps[:10]); err != nil {
		t.Fatal(err)
	}
	machines := []struct{ id, tenant, alias, status string }{
		{"m_1", "t_1", "box", "active"},
		{"m_2", "t_1", "Box", "active"}, // a duplicate from before the rule
		{"m_3", "t_1", "box", "revoked"},
		{"m_4", "t_2", "box", "active"}, // another tenant's
		{"m_5", "t_1", "studio ☕", "active"},
	}
	for i, m := range machines {
		pub := make([]byte, 32)
		pub[0] = byte(i + 1)
		if _, err := old.Exec(`INSERT INTO machines (id, tenant_id, owner_user_id, alias, public_key, key_version, status,
			enrollment_id, enrolled_at) VALUES (?, ?, 'u_1', ?, ?, 1, ?, ?, 1000)`, m.id, m.tenant, m.alias, pub, m.status, "e_"+m.id); err != nil {
			t.Fatal(err)
		}
	}
	events := []struct {
		typ, machine string
	}{
		{"machine.enrolled", "m_1"}, {"machine.enrolled", "m_2"}, {"machine.enrolled", "m_3"},
		{"machine.enrolled", "m_5"}, {"machine.key_replaced", "m_5"}, {"machine.enrolled", "m_5"},
		{"machine.enrolled", "m_gone"}, {"machine.revoked", "m_3"}, {"enrollment.approved", "m_1"},
		{"session.created", ""},
	}
	for i, e := range events {
		var mid any
		if e.machine != "" {
			mid = e.machine
		}
		if _, err := old.Exec(`INSERT INTO audit_events (at, type, tenant_id, machine_id) VALUES (?, ?, 't_1', ?)`,
			1000+i, e.typ, mid); err != nil {
			t.Fatal(err)
		}
	}
	old.Close()

	db := open(t, path)
	evs, err := db.AuditEvents(ctx, "")
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"box", "Box", "box", "studio ☕", "studio ☕", "studio ☕", "", "", "", ""}
	if len(evs) != len(want) {
		t.Fatalf("%d events", len(evs))
	}
	for i, e := range evs {
		if e.Alias != want[i] || e.PreviousAlias != "" {
			t.Errorf("event %d (%s %s): alias %q previous %q, want %q", i, e.Type, e.MachineID, e.Alias, e.PreviousAlias, want[i])
		}
	}
	for _, m := range machines {
		got, err := db.MachineByID(ctx, m.id)
		if err != nil || got.Alias != m.alias || got.Status != m.status {
			t.Fatalf("machine %s after migration 11: %+v %v", m.id, got, err)
		}
	}
	// The duplicates stay, and work: m_1 can be recased, but not take
	// m_5's name; m_2's own name is m_1's too, so it keeps it only as is.
	now := time.Unix(1_800_000_000, 0)
	if _, err := db.RenameMachine(ctx, "m_1", "t_1", "BOX", now, audit.Event{Type: audit.MachineRenamed}); err != nil {
		t.Fatalf("recasing a duplicate: %v", err)
	}
	if _, err := db.RenameMachine(ctx, "m_1", "t_1", " Studio ☕", now, audit.Event{Type: audit.MachineRenamed}); !errors.Is(err, store.ErrAliasTaken) {
		t.Fatalf("taking another's alias: %v", err)
	}
}

// renameWorld is a tenant with three new machines confirmed (box, box 2,
// studio) by the store's own steps.
func renameWorld(t *testing.T) (*store.DB, string, time.Time, []store.Machine) {
	t.Helper()
	return renameWorldAt(t, filepath.Join(t.TempDir(), "cp.db"))
}

func renameWorldAt(t *testing.T, path string) (*store.DB, string, time.Time, []store.Machine) {
	t.Helper()
	ctx := context.Background()
	now := time.Unix(1_800_000_000, 0)
	db := open(t, path)
	u, tn, _, err := db.SignInUser(ctx, store.Identity{Issuer: "https://i.test", Subject: "s"}, store.Admission{Open: true}, "u_1", "t_1", "Personal", now)
	if err != nil {
		t.Fatal(err)
	}
	var ms []store.Machine
	for i, alias := range []string{"box", "box 2", "studio"} {
		id := fmt.Sprintf("e_%d", i)
		if err := approve(t, db, id, tn.ID, u.ID, alias, "", now); err != nil {
			t.Fatal(err)
		}
		m, err := db.ConfirmEnrollment(ctx, store.Confirmation{EnrollmentID: id, NewMachineID: fmt.Sprintf("m_%d", i),
			ContinuityHash: []byte{byte(i)}, Now: now}, audit.Event{Type: audit.MachineEnrolled, TenantID: tn.ID, Enrollment: id})
		if err != nil {
			t.Fatal(err)
		}
		ms = append(ms, m)
	}
	return db, tn.ID, now, ms
}

func approve(t *testing.T, db *store.DB, id, tenant, user, alias, replaces string, now time.Time) error {
	t.Helper()
	pub, _, _ := ed25519.GenerateKey(rand.Reader)
	h := func(s string) []byte { x := sha256.Sum256([]byte(id + s)); return x[:] }
	if err := db.CreateEnrollment(context.Background(), store.Enrollment{
		ID: id, DeviceCodeHash: h("dc"), UserCodeHash: h("uc"), DevicePub: pub, EnrollChallenge: h("ch"),
		StartIP: "192.0.2.1", StartNet: "192.0.2.1", PollInterval: 5 * time.Second, CreatedAt: now,
		ExpiresAt: now.Add(10 * time.Minute),
	}, 100, audit.Event{Type: audit.EnrollmentStarted}); err != nil {
		t.Fatal(err)
	}
	return db.ApproveEnrollment(context.Background(), store.Approval{EnrollmentID: id, TenantID: tenant,
		ApproverUserID: user, Alias: alias, ReplacesMachineID: replaces, Now: now}, audit.Event{Type: audit.EnrollmentApproved})
}

// A rename changes the alias and records machine.renamed with both
// names; the confirmation keeps the alias it had, and the notice says
// it, with the name now beside it.
func TestRenameMachineStore(t *testing.T) {
	ctx := context.Background()
	db, tenant, now, ms := renameWorld(t)
	changed, err := db.RenameMachine(ctx, ms[2].ID, tenant, "workstation", now, audit.Event{Type: audit.MachineRenamed, ActorID: "u_1"})
	if err != nil || !changed {
		t.Fatalf("rename: %v %v", changed, err)
	}
	if m, _ := db.MachineByID(ctx, ms[2].ID); m.Alias != "workstation" {
		t.Fatalf("alias %q", m.Alias)
	}
	evs, _ := db.AuditEvents(ctx, audit.MachineRenamed)
	if len(evs) != 1 || evs[0].Alias != "workstation" || evs[0].PreviousAlias != "studio" || evs[0].MachineID != ms[2].ID ||
		evs[0].TenantID != tenant || evs[0].ActorID != "u_1" {
		t.Fatalf("machine.renamed: %+v", evs)
	}
	ns, err := db.MachineNotices(ctx, tenant, now.Add(-time.Hour), 0, 10)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, n := range ns {
		if n.MachineID != ms[2].ID {
			continue
		}
		found = true
		if n.Alias != "studio" || n.CurrentAlias != "workstation" {
			t.Fatalf("SECURE: the notice after a rename: %+v", n)
		}
	}
	if !found {
		t.Fatalf("no notice for the renamed machine: %+v", ns)
	}
	// The same alias: nothing changes, nothing is recorded.
	if changed, err := db.RenameMachine(ctx, ms[2].ID, tenant, "workstation", now, audit.Event{Type: audit.MachineRenamed}); err != nil || changed {
		t.Fatalf("same alias: %v %v", changed, err)
	}
	// Its own name recased, and taken names.
	if _, err := db.RenameMachine(ctx, ms[2].ID, tenant, " Workstation ", now, audit.Event{Type: audit.MachineRenamed}); err != nil {
		t.Fatalf("own name: %v", err)
	}
	for _, alias := range []string{"box", "BOX 2", " Box "} {
		if _, err := db.RenameMachine(ctx, ms[2].ID, tenant, alias, now, audit.Event{Type: audit.MachineRenamed}); !errors.Is(err, store.ErrAliasTaken) {
			t.Fatalf("%q: %v", alias, err)
		}
	}
	// Another tenant, an unknown machine, a removed one: not found.
	if _, err := db.RenameMachine(ctx, ms[0].ID, "t_other", "x", now, audit.Event{Type: audit.MachineRenamed}); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("another tenant: %v", err)
	}
	if _, err := db.RevokeMachine(ctx, ms[1].ID, now, audit.Event{Type: audit.MachineRevoked}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.RenameMachine(ctx, ms[1].ID, tenant, "x", now, audit.Event{Type: audit.MachineRenamed}); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("a removed machine: %v", err)
	}
	// A removed machine's alias is free.
	if _, err := db.RenameMachine(ctx, ms[0].ID, tenant, "box 2", now, audit.Event{Type: audit.MachineRenamed}); err != nil {
		t.Fatalf("a removed machine's alias: %v", err)
	}
}

// Approval holds a new machine's alias to the same rule, and the alias of
// a new machine approved but not yet confirmed is held against renames
// and other approvals. A replacement keeps its machine's alias.
func TestApprovalAliasRule(t *testing.T) {
	ctx := context.Background()
	db, tenant, now, ms := renameWorld(t)
	if err := approve(t, db, "e_dup", tenant, "u_1", " STUDIO", "", now); !errors.Is(err, store.ErrAliasTaken) {
		t.Fatalf("approving a taken alias: %v", err)
	}
	dc := sha256.Sum256([]byte("e_dupdc"))
	if e, err := db.EnrollmentByDeviceCode(ctx, dc[:]); err != nil || e.Status != "pending" {
		t.Fatalf("the refused enrollment: %+v %v", e, err)
	}
	if err := approve(t, db, "e_new", tenant, "u_1", "laptop", "", now); err != nil {
		t.Fatal(err)
	}
	if _, err := db.RenameMachine(ctx, ms[0].ID, tenant, "Laptop", now, audit.Event{Type: audit.MachineRenamed}); !errors.Is(err, store.ErrAliasTaken) {
		t.Fatalf("renaming to an approved machine's alias: %v", err)
	}
	if err := approve(t, db, "e_new2", tenant, "u_1", "laptop", "", now); !errors.Is(err, store.ErrAliasTaken) {
		t.Fatalf("approving an approved machine's alias: %v", err)
	}
	// Once that approval expires, the name is free again.
	later := now.Add(11 * time.Minute)
	if _, err := db.RenameMachine(ctx, ms[0].ID, tenant, "Laptop", later, audit.Event{Type: audit.MachineRenamed}); err != nil {
		t.Fatalf("after the approval expired: %v", err)
	}
	// A replacement keeps the alias of the machine it replaces.
	if err := approve(t, db, "e_re", tenant, "u_1", ms[2].Alias, ms[2].ID, later); err != nil {
		t.Fatalf("a replacement: %v", err)
	}
	re, err := db.ConfirmEnrollment(ctx, store.Confirmation{EnrollmentID: "e_re", NewMachineID: "m_unused",
		ContinuityHash: []byte{9}, Now: later}, audit.Event{Type: audit.MachineEnrolled}, audit.Event{Type: audit.MachineKeyReplaced})
	if err != nil || re.ID != ms[2].ID || re.Alias != "studio" || re.KeyVersion != 2 {
		t.Fatalf("re-keyed: %+v %v", re, err)
	}
	// Its confirmation records the alias it has then.
	evs, _ := db.AuditEvents(ctx, audit.MachineKeyReplaced)
	if len(evs) != 1 || evs[0].Alias != "studio" {
		t.Fatalf("machine.key_replaced: %+v", evs)
	}
}

// Renames and approvals of one alias at once: exactly one gets it.
func TestConcurrentRenamesOneWins(t *testing.T) {
	ctx := context.Background()
	db, tenant, now, ms := renameWorld(t)
	var wg sync.WaitGroup
	errs := make([]error, 3+4)
	start := make(chan struct{})
	for i := range 3 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			_, errs[i] = db.RenameMachine(ctx, ms[i].ID, tenant, "Wanted", now, audit.Event{Type: audit.MachineRenamed})
		}()
	}
	for i := range 4 {
		id := fmt.Sprintf("e_c%d", i)
		pub, _, _ := ed25519.GenerateKey(rand.Reader)
		h := func(s string) []byte { x := sha256.Sum256([]byte(id + s)); return x[:] }
		if err := db.CreateEnrollment(ctx, store.Enrollment{
			ID: id, DeviceCodeHash: h("dc"), UserCodeHash: h("uc"), DevicePub: pub, EnrollChallenge: h("ch"),
			StartIP: "192.0.2.1", StartNet: "192.0.2.1", PollInterval: 5 * time.Second, CreatedAt: now,
			ExpiresAt: now.Add(10 * time.Minute),
		}, 100, audit.Event{Type: audit.EnrollmentStarted}); err != nil {
			t.Fatal(err)
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			errs[3+i] = db.ApproveEnrollment(ctx, store.Approval{EnrollmentID: id, TenantID: tenant, ApproverUserID: "u_1",
				Alias: "wanted ", Now: now}, audit.Event{Type: audit.EnrollmentApproved})
		}()
	}
	close(start)
	wg.Wait()
	won := 0
	for _, err := range errs {
		switch {
		case err == nil:
			won++
		case errors.Is(err, store.ErrAliasTaken):
		default:
			t.Fatalf("unexpected: %v", err)
		}
	}
	if won != 1 {
		t.Fatalf("%d of the renames and approvals of one alias succeeded", won)
	}
}

// A machine's stored alias may predate today's label grammar (too long,
// or with a '#'). Renaming it to a valid name, and re-keying it, still go
// through: the audit records the old alias as none (NULL) instead of
// failing the change.
func TestLegacyAliasRenamesAndReKeys(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "cp.db")
	db, tenant, now, ms := renameWorldAt(t, path)
	long := strings.Repeat("x", 80)
	raw, err := sql.Open("sqlite", "file:"+path)
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
	for id, alias := range map[string]string{ms[0].ID: long, ms[1].ID: "box #2"} {
		if _, err := raw.Exec(`UPDATE machines SET alias = ? WHERE id = ?`, alias, id); err != nil {
			t.Fatal(err)
		}
	}
	raw.Close()

	changed, err := db.RenameMachine(ctx, ms[0].ID, tenant, "fixed", now, audit.Event{Type: audit.MachineRenamed, ActorID: "u_1"})
	if err != nil || !changed {
		t.Fatalf("renaming a machine with an over-long alias: %v %v", changed, err)
	}
	evs, _ := db.AuditEvents(ctx, audit.MachineRenamed)
	if len(evs) != 1 || evs[0].Alias != "fixed" || evs[0].PreviousAlias != "" || evs[0].MachineID != ms[0].ID {
		t.Fatalf("machine.renamed from an over-long alias: %+v", evs)
	}

	if err := approve(t, db, "e_re", tenant, "u_1", "box #2", ms[1].ID, now); err != nil {
		t.Fatalf("approving a replacement for a machine whose alias has a '#': %v", err)
	}
	re, err := db.ConfirmEnrollment(ctx, store.Confirmation{EnrollmentID: "e_re", NewMachineID: "m_unused",
		ContinuityHash: []byte{9}, Now: now}, audit.Event{Type: audit.MachineEnrolled}, audit.Event{Type: audit.MachineKeyReplaced})
	if err != nil || re.ID != ms[1].ID || re.Alias != "box #2" || re.KeyVersion != 2 {
		t.Fatalf("re-keying a machine whose alias has a '#': %+v %v", re, err)
	}
	evs, _ = db.AuditEvents(ctx, audit.MachineKeyReplaced)
	if len(evs) != 1 || evs[0].Alias != "" {
		t.Fatalf("machine.key_replaced for an alias with a '#': %+v", evs)
	}
	if changed, err := db.RenameMachine(ctx, ms[1].ID, tenant, "box 2b", now, audit.Event{Type: audit.MachineRenamed}); err != nil || !changed {
		t.Fatalf("renaming a machine whose alias has a '#': %v %v", changed, err)
	}
}

// Approvals of one alias at once, with no rename among them: exactly one
// gets it, each time.
func TestConcurrentApprovalsOneWins(t *testing.T) {
	ctx := context.Background()
	db, tenant, now, _ := renameWorld(t)
	for round := range 5 {
		alias := fmt.Sprintf("laptop %d", round)
		var wg sync.WaitGroup
		errs := make([]error, 4)
		start := make(chan struct{})
		for i := range errs {
			id := fmt.Sprintf("e_a%d_%d", round, i)
			pub, _, _ := ed25519.GenerateKey(rand.Reader)
			h := func(s string) []byte { x := sha256.Sum256([]byte(id + s)); return x[:] }
			if err := db.CreateEnrollment(ctx, store.Enrollment{
				ID: id, DeviceCodeHash: h("dc"), UserCodeHash: h("uc"), DevicePub: pub, EnrollChallenge: h("ch"),
				StartIP: "192.0.2.1", StartNet: "192.0.2.1", PollInterval: 5 * time.Second, CreatedAt: now,
				ExpiresAt: now.Add(10 * time.Minute),
			}, 100, audit.Event{Type: audit.EnrollmentStarted}); err != nil {
				t.Fatal(err)
			}
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				a := alias
				if i%2 == 1 {
					a = strings.ToUpper(alias) // the same name, recased
				}
				errs[i] = db.ApproveEnrollment(ctx, store.Approval{EnrollmentID: id, TenantID: tenant, ApproverUserID: "u_1",
					Alias: a, Now: now}, audit.Event{Type: audit.EnrollmentApproved})
			}()
		}
		close(start)
		wg.Wait()
		won := 0
		for _, err := range errs {
			switch {
			case err == nil:
				won++
			case errors.Is(err, store.ErrAliasTaken):
			default:
				t.Fatalf("round %d: unexpected: %v", round, err)
			}
		}
		if won != 1 {
			t.Fatalf("round %d: %d of the approvals of one alias succeeded", round, won)
		}
	}
}
