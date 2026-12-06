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
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/protocol"
)

// An email invitation keeps the owner's session it was made in (ADR-0010
// §18): stored with the address, refused without one (a link invitation
// has nobody's session to give under), refused by the table itself
// without an address, and forgotten with the address.
func TestShareInviteSID(t *testing.T) {
	ctx := context.Background()
	w := newShareWorld(t)
	s := w.share("m_0", term1, protocol.RoleTerminalViewer, bobMail)
	s.InviteSID = "sid-of-the-owner"
	got, err := w.db.CreateInvitation(ctx, s, token.HashString(token.Secret()), store.NoInvitationLimits, store.From{})
	if err != nil {
		t.Fatal(err)
	}
	if stored, err := w.db.ShareByID(ctx, got.ID); err != nil || stored.InviteSID != "sid-of-the-owner" {
		t.Fatalf("stored %+v %v", stored, err)
	}
	link := w.share("m_0", term2, protocol.RoleTerminalViewer, "")
	link.InviteSID = "sid-of-the-owner"
	if _, err := w.db.CreateInvitation(ctx, link, token.HashString(token.Secret()), store.NoInvitationLimits,
		store.From{}); !errors.Is(err, store.ErrBadShare) {
		t.Fatalf("SECURE: a link invitation with a session: %v", err)
	}
	if _, err := w.db.SQL().Exec(`UPDATE shares SET invite_email = NULL WHERE id = ?`, got.ID); err == nil {
		t.Fatal("SECURE: the table holds a session without an address")
	}
	if _, err := w.db.Cancel(ctx, got.ID, owner, w.now, store.From{}); err != nil {
		t.Fatal(err)
	}
	if n, err := w.db.ScrubInviteEmails(ctx, w.now.Add(store.InviteEmailRetention+time.Second)); err != nil || n != 1 {
		t.Fatalf("scrub: %d %v", n, err)
	}
	if stored, err := w.db.ShareByID(ctx, got.ID); err != nil || stored.InviteSID != "" || stored.InviteEmail != "" {
		t.Fatalf("after the scrub %+v %v", stored, err)
	}
}

// Migration 15 on a version-14 database holding shares: they keep every
// value and have no session.
func TestMigration15OnVersion14(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "cp.db")
	steps := store.Migrations()
	if len(steps) < 15 || steps[14].Version != 15 {
		t.Fatalf("migration 15 missing: %d steps", len(steps))
	}
	old, err := sql.Open("sqlite", "file:"+path)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	if err := store.Migrate(ctx, old, steps[:14]); err != nil {
		t.Fatal(err)
	}
	if _, err := old.Exec(`INSERT INTO shares (id, owner_user_id, tenant_id, machine_id, resource_id, resource_kind,
		role, state, lifetime, invite_email, token_hash, created_at, invite_expires_at)
		VALUES ('shr_01JDX5Q0Z8K3M4N5P6R7S80001', 'u_1', 't_1', 'm_0', ?, 'terminal', 'terminal.viewer', 'invited',
		3600, 'bob@example.com', randomblob(32), 1, 604801)`, term1); err != nil {
		t.Fatal(err)
	}
	if err := store.Migrate(ctx, old, steps[:15]); err != nil {
		t.Fatal(err)
	}
	var email, sid sql.NullString
	if err := old.QueryRow(`SELECT invite_email, invite_sid FROM shares`).Scan(&email, &sid); err != nil ||
		email.String != "bob@example.com" || sid.Valid {
		t.Fatalf("after migration 15: %v %v %v", email, sid, err)
	}
}
