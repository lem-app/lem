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
	"fmt"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/protocol"
)

// Sharing apps in the store (ADR-0013 §10.3, migration 16).

const (
	app1 = "app_01JDX5Q0Z8K3M4N5P6R7S8T9A1"
	app2 = "app_01JDX5Q0Z8K3M4N5P6R7S8T9A2"
)

// shareColsV15 is every column the shares table had at schema 15, in its
// order.
const shareColsV15 = `id, owner_user_id, tenant_id, machine_id, resource_id, resource_kind, role, state, lifetime,
	invite_email, token_hash, grantee_user_id, created_at, invite_expires_at, accepted_at, granted_at, not_after,
	ended_at, end_reason, revoke_pending, invite_sid, owner_notice_at`

// dump reads every row of query as its values, and the column names.
func dump(t *testing.T, db *sql.DB, query string) ([]string, [][]any) {
	t.Helper()
	rows, err := db.Query(query)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	cols, err := rows.Columns()
	if err != nil {
		t.Fatal(err)
	}
	var out [][]any
	for rows.Next() {
		vals := make([]any, len(cols))
		ptrs := make([]any, len(cols))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			t.Fatal(err)
		}
		out = append(out, vals)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return cols, out
}

// SA-15. Migration 16 on a version-15 database holding terminal shares in
// every state, with every optional column used: every row keeps every
// value, byte for byte, with no held; the table keeps its indexes (the ten
// named ones and the two of its keys) exactly; no foreign key breaks; and
// the store reads every row. Then the new CHECKs: an app takes app.user
// only, a terminal never app.user, and only an active app share is held.
func TestMigration16KeepsEveryShare(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "cp.db")
	steps := store.Migrations()
	if len(steps) < 16 || steps[15].Version != 16 {
		t.Fatalf("migration 16 missing: %d steps", len(steps))
	}
	old, err := sql.Open("sqlite", "file:"+path+"?_pragma=foreign_keys(1)")
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	if err := store.Migrate(ctx, old, steps[:15]); err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		`INSERT INTO users (id, issuer, subject, email, email_verified, status, created_at) VALUES
			('u_1', 'https://idp.example.com', 's1', 'alice@example.com', 1, 'active', 1),
			('u_bob', 'https://idp.example.com', 's2', 'bob@example.com', 1, 'active', 1),
			('u_carol', 'https://idp.example.com', 's3', 'carol@example.com', 0, 'disabled', 1)`,
		`INSERT INTO tenants (id, kind, name, personal_of, created_at) VALUES ('t_1', 'personal', 'Alice', 'u_1', 1)`,
		`INSERT INTO enrollments (id, device_code_hash, user_code_hash, device_pub, enroll_challenge, start_ip, start_net,
			status, tenant_id, approver_user_id, poll_interval, created_at, expires_at)
			VALUES ('e_1', randomblob(32), randomblob(32), randomblob(32), randomblob(32), '192.0.2.1', '192.0.2.0/24',
			'confirmed', 't_1', 'u_1', 5, 1, 601)`,
		`INSERT INTO machines (id, tenant_id, owner_user_id, alias, public_key, key_version, status, enrollment_id, enrolled_at)
			VALUES ('m_0', 't_1', 'u_1', 'box', randomblob(32), 1, 'active', 'e_1', 2)`,
	} {
		if _, err := old.Exec(q); err != nil {
			t.Fatalf("%v: %s", err, q)
		}
	}
	type row struct {
		state, role, email, grantee, sid, endReason string
		token                                       bool
		accepted, granted, notAfter, ended, notice  int64
		pending                                     int
	}
	rows := []row{
		{state: "invited", role: "terminal.viewer", token: true},
		{state: "invited", role: "terminal.typist", email: "bob@example.com", sid: "sid-1", token: true},
		{state: "accepted", role: "terminal.viewer", email: "bob@example.com", sid: "sid-2", grantee: "u_bob", accepted: 10},
		{state: "accepted", role: "terminal.typist", grantee: "u_carol", accepted: 11},
		{state: "active", role: "terminal.viewer", email: "bob@example.com", grantee: "u_bob", accepted: 10, granted: 20,
			notAfter: 3620, notice: 20},
		{state: "active", role: "terminal.typist", grantee: "u_carol", accepted: 10, granted: 21, notAfter: 3621},
		{state: "declined", role: "terminal.viewer", grantee: "u_bob", ended: 30},
		{state: "cancelled", role: "terminal.viewer", email: "carol@example.com", ended: 31},
		{state: "invite_expired", role: "terminal.typist", ended: 604801},
		{state: "revoked", role: "terminal.viewer", grantee: "u_bob", accepted: 10, granted: 20, notAfter: 3620, ended: 40,
			pending: 1},
		{state: "left", role: "terminal.typist", grantee: "u_bob", accepted: 10, granted: 20, notAfter: 3620, ended: 41},
		{state: "expired", role: "terminal.viewer", grantee: "u_bob", accepted: 10, granted: 20, notAfter: 3620, ended: 3620,
			pending: 1},
		{state: "ended", role: "terminal.viewer", grantee: "u_bob", accepted: 10, granted: 20, notAfter: 3620, ended: 50,
			endReason: "lost_on_machine"},
		{state: "ended", role: "terminal.typist", email: "bob@example.com", grantee: "u_bob", accepted: 10, granted: 20,
			notAfter: 3620, ended: 51, endReason: "resource_gone", pending: 1},
		{state: "ended", role: "terminal.viewer", ended: 52, endReason: "machine_removed"},
	}
	nullable := func(v int64) any {
		if v == 0 {
			return nil
		}
		return v
	}
	text := func(s string) any {
		if s == "" {
			return nil
		}
		return s
	}
	for i, r := range rows {
		var tok any
		if r.token {
			tok = token.HashString(fmt.Sprintf("link-%d", i))
		}
		if _, err := old.Exec(`INSERT INTO shares (`+shareColsV15+`) VALUES (?, 'u_1', 't_1', 'm_0', ?, 'terminal', ?, ?,
			?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			fmt.Sprintf("shr_01JDX5Q0Z8K3M4N5P6R7S8%04d", i+1), []string{term1, term2}[i%2], r.role, r.state,
			3600+i, text(r.email), tok, text(r.grantee), 1+i, 604801, nullable(r.accepted), nullable(r.granted),
			nullable(r.notAfter), nullable(r.ended), text(r.endReason), r.pending, text(r.sid), nullable(r.notice)); err != nil {
			t.Fatalf("row %d (%s): %v", i, r.state, err)
		}
	}
	const indexes = `SELECT type, name, tbl_name, coalesce(sql, '') FROM sqlite_schema
		WHERE tbl_name = 'shares' AND type <> 'table' ORDER BY name`
	_, before := dump(t, old, `SELECT `+shareColsV15+` FROM shares ORDER BY id`)
	_, idxBefore := dump(t, old, indexes)
	if len(before) != len(rows) || len(idxBefore) != 12 {
		t.Fatalf("at 15: %d rows, %d indexes", len(before), len(idxBefore))
	}
	old.Close()

	db, err := store.Open(ctx, path) // applies 16, with foreign keys on
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if v, err := db.SchemaVersion(ctx); err != nil || v < 16 {
		t.Fatalf("schema %d %v", v, err)
	}
	_, after := dump(t, db.SQL(), `SELECT `+shareColsV15+` FROM shares ORDER BY id`)
	if !reflect.DeepEqual(before, after) {
		t.Fatalf("SECURE: migration 16 changed shares:\nbefore %v\nafter  %v", before, after)
	}
	if _, held := dump(t, db.SQL(), `SELECT id FROM shares WHERE held IS NOT NULL`); len(held) != 0 {
		t.Fatalf("held after the migration: %v", held)
	}
	if _, idxAfter := dump(t, db.SQL(), indexes); !reflect.DeepEqual(idxBefore, idxAfter) {
		t.Fatalf("the indexes:\nbefore %v\nafter  %v", idxBefore, idxAfter)
	}
	if _, fk := dump(t, db.SQL(), `PRAGMA foreign_key_check`); len(fk) != 0 {
		t.Fatalf("foreign keys: %v", fk)
	}
	if _, other := dump(t, db.SQL(), `SELECT name FROM sqlite_schema WHERE name LIKE 'shares_v16%'`); len(other) != 0 {
		t.Fatalf("left behind: %v", other)
	}
	for i := range rows {
		s, err := db.ShareByID(ctx, fmt.Sprintf("shr_01JDX5Q0Z8K3M4N5P6R7S8%04d", i+1))
		if err != nil || string(s.State) != rows[i].state || s.Held != "" || s.ResourceKind != store.KindTerminal {
			t.Fatalf("row %d read back: %+v %v", i, s, err)
		}
	}

	// The new CHECKs.
	refused := func(name, q string, args ...any) {
		t.Helper()
		if _, err := db.SQL().Exec(q, args...); err == nil {
			t.Errorf("SECURE: the table took %s", name)
		}
	}
	active := "shr_01JDX5Q0Z8K3M4N5P6R7S80005"
	refused("a terminal with app.user", `UPDATE shares SET role = 'app.user' WHERE id = ?`, active)
	refused("a terminal share held", `UPDATE shares SET held = 'listener_changed' WHERE id = ?`, active)
	refused("an app with a terminal's role", `UPDATE shares SET resource_kind = 'app', resource_id = ? WHERE id = ?`,
		app1, active)
	refused("another kind", `UPDATE shares SET resource_kind = 'machine' WHERE id = ?`, active)
	if _, err := db.SQL().Exec(`UPDATE shares SET resource_kind = 'app', resource_id = ?, role = 'app.user' WHERE id = ?`,
		app1, active); err != nil {
		t.Fatalf("an app with app.user: %v", err)
	}
	if _, err := db.SQL().Exec(`UPDATE shares SET held = 'listener_changed' WHERE id = ?`, active); err != nil {
		t.Fatalf("an active app share held: %v", err)
	}
	refused("another held value", `UPDATE shares SET held = 'other' WHERE id = ?`, active)
	refused("a held share that is not active", `UPDATE shares SET state = 'revoked', ended_at = 60 WHERE id = ?`, active)
}

// appShare is an app invitation in the store's world.
func (w *shareWorld) appShare(app string, role protocol.Role) store.Share {
	s := w.share("m_0", app, role, bobMail)
	s.ResourceKind, s.Lifetime = store.KindApp, store.DefaultShareLifetime[protocol.RoleAppUser]
	return s
}

// An app is shared with Can use only, and Can use goes on an app only;
// the kind is the ID's (SA-01 in the store); Can use lives 7 days by
// default and at most 90.
func TestAppInvitationRules(t *testing.T) {
	ctx := context.Background()
	w := newShareWorld(t)
	ok := w.appShare(app1, protocol.RoleAppUser)
	got, err := w.db.CreateInvitation(ctx, ok, token.HashString(token.Secret()), store.NoInvitationLimits, store.From{})
	if err != nil || got.ResourceKind != store.KindApp || got.Role != protocol.RoleAppUser {
		t.Fatalf("an app invitation: %+v %v", got, err)
	}
	if store.DefaultShareLifetime[protocol.RoleAppUser] != 7*24*60*60*1e9 ||
		store.ShareMaxLifetime[protocol.RoleAppUser] != protocol.MaxShareLifetime {
		t.Fatalf("Can use lifetimes: %v %v", store.DefaultShareLifetime[protocol.RoleAppUser],
			store.ShareMaxLifetime[protocol.RoleAppUser])
	}
	bad := map[string]store.Share{}
	s := w.appShare(app2, protocol.RoleTerminalViewer)
	bad["an app with Can view"] = s
	s = w.appShare(app2, protocol.RoleTerminalTypist)
	s.Lifetime = 3600e9
	bad["an app with Can type"] = s
	s = w.share("m_0", term1, protocol.RoleAppUser, "")
	bad["a terminal with Can use"] = s
	s = w.appShare(term1, protocol.RoleAppUser)
	bad["an app kind with a terminal's ID"] = s
	s = w.share("m_0", app2, protocol.RoleTerminalViewer, "")
	bad["a terminal kind with an app's ID"] = s
	s = w.appShare(app2, protocol.RoleAppUser)
	s.Lifetime = protocol.MaxShareLifetime + 1e9
	bad["Can use past 90 days"] = s
	for name, s := range bad {
		if _, err := w.db.CreateInvitation(ctx, s, token.HashString(token.Secret()), store.NoInvitationLimits,
			store.From{}); !errors.Is(err, store.ErrBadShare) {
			t.Errorf("SECURE: %s: %v", name, err)
		}
	}
}

// activeApp takes an app invitation for bob through accept and confirm.
func (w *shareWorld) activeApp(t *testing.T, app string) store.Share {
	t.Helper()
	ctx := context.Background()
	tok := token.Secret()
	s, err := w.db.CreateInvitation(ctx, w.appShare(app, protocol.RoleAppUser), token.HashString(tok),
		store.NoInvitationLimits, store.From{})
	if err != nil {
		t.Fatal(err)
	}
	acc, err := w.db.Accept(ctx, s.ID, token.HashString(tok), bob, bobMail, w.now, store.From{})
	if err != nil {
		t.Fatal(err)
	}
	a, err := w.db.Activate(ctx, s.ID, owner, acc.Terms(), w.now, w.now.Add(s.Lifetime), store.Unlimited, store.From{})
	if err != nil {
		t.Fatal(err)
	}
	return a
}

// Held is the engine's word on an active app share only: set and cleared
// by SetShareHeld (a terminal share, one of another machine and one that
// is not active are untouched), gone with any change of state; Repinned
// clears it for the owner only, records share.updated "repin", and
// refuses a terminal share.
func TestShareHeld(t *testing.T) {
	ctx := context.Background()
	w := newShareWorld(t)
	a := w.activeApp(t, app1)
	term := w.active(t, protocol.RoleTerminalViewer)
	if changed, err := w.db.SetShareHeld(ctx, "m_0", a.ID, store.HeldListenerChanged); err != nil || !changed {
		t.Fatalf("held: %v %v", changed, err)
	}
	if changed, err := w.db.SetShareHeld(ctx, "m_0", a.ID, store.HeldListenerChanged); err != nil || changed {
		t.Fatalf("held again: %v %v", changed, err)
	}
	if s, _ := w.db.ShareByID(ctx, a.ID); s.Held != store.HeldListenerChanged {
		t.Fatalf("stored %+v", s)
	}
	for name, c := range map[string][2]string{"a terminal share": {"m_0", term.ID}, "another machine's": {"m_1", a.ID}} {
		if changed, err := w.db.SetShareHeld(ctx, c[0], c[1], store.HeldListenerChanged); err != nil || changed {
			t.Errorf("%s held: %v %v", name, changed, err)
		}
	}
	if _, err := w.db.SetShareHeld(ctx, "m_0", a.ID, "anything"); !errors.Is(err, store.ErrBadShare) {
		t.Fatalf("another value: %v", err)
	}
	// The owner's repin: not the grantee's, not on a terminal share.
	if _, err := w.db.Repinned(ctx, a.ID, bob, w.now, store.From{}, true); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("SECURE: the grantee repins: %v", err)
	}
	if _, err := w.db.Repinned(ctx, term.ID, owner, w.now, store.From{}, true); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("a terminal share repinned: %v", err)
	}
	// Held again since the repin was sent: recorded, held kept.
	if kept, err := w.db.Repinned(ctx, a.ID, owner, w.now, store.From{}, false); err != nil ||
		kept.Held != store.HeldListenerChanged {
		t.Fatalf("SECURE: a repin cleared a hold the engine reported after it: %+v %v", kept, err)
	}
	rp, err := w.db.Repinned(ctx, a.ID, owner, w.now, store.From{SessionSID: "sid-1"}, true)
	if err != nil || rp.Held != "" || rp.State != store.ShareActive {
		t.Fatalf("repinned %+v %v", rp, err)
	}
	if ev := shareEvents(t, w.db, a.ID); ev[len(ev)-1].Type != audit.ShareUpdated || ev[len(ev)-1].Reason != "repin" ||
		ev[len(ev)-1].ActorID != owner {
		t.Fatalf("the repin's audit %+v", ev[len(ev)-1])
	}
	// Any change of state clears it.
	if _, err := w.db.SetShareHeld(ctx, "m_0", a.ID, store.HeldListenerChanged); err != nil {
		t.Fatal(err)
	}
	rv, err := w.db.Revoke(ctx, a.ID, owner, w.now, store.From{})
	if err != nil || rv.Held != "" || rv.State != store.ShareRevoked {
		t.Fatalf("revoked while held %+v %v", rv, err)
	}
	if changed, err := w.db.SetShareHeld(ctx, "m_0", a.ID, store.HeldListenerChanged); err != nil || changed {
		t.Fatalf("a revoked share held: %v %v", changed, err)
	}
	// An app whose engine lists it no more ends resource_gone, its ID sent
	// once more.
	b := w.activeApp(t, app2)
	ended, err := w.db.EndActiveOnMachine(ctx, "m_0", []string{b.ID}, store.EndResourceGone, w.now)
	if err != nil || len(ended) != 1 || ended[0].EndReason != store.EndResourceGone || !ended[0].RevokePending {
		t.Fatalf("resource gone %+v %v", ended, err)
	}
	if _, err := w.db.EndActiveOnMachine(ctx, "m_0", []string{b.ID}, store.EndOwnerDisabled, w.now); !errors.Is(err, store.ErrBadShare) {
		t.Fatalf("another reason on the machine: %v", err)
	}
}
