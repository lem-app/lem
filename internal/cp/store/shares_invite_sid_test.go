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

	"github.com/lem-app/lem/internal/cp/audit"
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

// ADR-0010 §18 in the store. A share given on its acceptance
// (ActivateOnAccept): only for the one active holder of the address (a
// second holder makes it ErrConflict, the share still accepted); the
// grant audited as "<role>.on_accept"; the inviting session cleared once
// the share is active (N5); and the owner's notice raised, kept across
// reads until DismissShareNotice, which only the owner can do and which
// stays done. A share the owner confirmed (Activate) has no notice, and
// its session is cleared too, as for one that ended before activation.
func TestShareGivenOnAccept(t *testing.T) {
	ctx := context.Background()
	w := newShareWorld(t)
	if _, err := w.db.SQL().Exec(`UPDATE users SET email = ?, email_verified = 1 WHERE id IN (?, ?)`, bobMail, bob, carol); err != nil {
		t.Fatal(err)
	}
	holds := func(u store.User) bool { return u.EmailVerified && store.NormalizeEmail(u.Email) == bobMail }
	on := store.OnAccept{Holds: holds}
	accept := func() store.Share {
		t.Helper()
		s := w.share("m_0", term1, protocol.RoleTerminalViewer, bobMail)
		s.InviteSID = "sid-of-the-owner"
		tok := token.Secret()
		if _, err := w.db.CreateInvitation(ctx, s, token.HashString(tok), store.NoInvitationLimits, store.From{}); err != nil {
			t.Fatal(err)
		}
		acc, err := w.db.Accept(ctx, s.ID, token.HashString(tok), bob, bobMail, w.now, store.From{})
		if err != nil || acc.InviteSID != "sid-of-the-owner" {
			t.Fatalf("accepted %+v %v", acc, err)
		}
		return acc
	}
	// Two holders (bob and carol): refused, still accepted.
	acc := accept()
	if _, err := w.db.ActivateOnAccept(ctx, acc.ID, owner, acc.Terms(), w.now, w.now.Add(time.Hour), store.Unlimited,
		store.From{}, on); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("SECURE: given with two holders of the address: %v", err)
	}
	if s, _ := w.db.ShareByID(ctx, acc.ID); s.State != store.ShareAccepted || s.OwnerNoticeAt != nil {
		t.Fatalf("after the refusal %+v", s)
	}
	// One active holder: given, with the notice, the session cleared, the
	// reason of its own.
	if _, err := w.db.SQL().Exec(`UPDATE users SET status = 'disabled' WHERE id = ?`, carol); err != nil {
		t.Fatal(err)
	}
	act, err := w.db.ActivateOnAccept(ctx, acc.ID, owner, acc.Terms(), w.now, w.now.Add(time.Hour), store.Unlimited,
		store.From{SessionSID: "sid-of-the-owner"}, on)
	if err != nil || act.State != store.ShareActive || act.OwnerNoticeAt == nil || act.InviteSID != "" {
		t.Fatalf("given on acceptance %+v %v", act, err)
	}
	if ev := shareEvents(t, w.db, act.ID); ev[len(ev)-1].Type != audit.ShareGranted || ev[len(ev)-1].Reason != "terminal.viewer.on_accept" {
		t.Fatalf("the grant's audit %+v", ev[len(ev)-1])
	}
	if err := w.db.DismissShareNotice(ctx, act.ID, bob); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("the grantee dismisses the owner's notice: %v", err)
	}
	if s, _ := w.db.ShareByID(ctx, act.ID); s.OwnerNoticeAt == nil {
		t.Fatal("the notice went without the owner")
	}
	if err := w.db.DismissShareNotice(ctx, act.ID, owner); err != nil {
		t.Fatal(err)
	}
	if s, _ := w.db.ShareByID(ctx, act.ID); s.OwnerNoticeAt != nil || s.State != store.ShareActive {
		t.Fatalf("after dismiss %+v", s)
	}
	if err := w.db.DismissShareNotice(ctx, act.ID, owner); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("a second dismiss: %v", err)
	}
	// The owner's confirm: no notice, the session cleared.
	acc2 := accept()
	conf, err := w.db.Activate(ctx, acc2.ID, owner, acc2.Terms(), w.now, w.now.Add(time.Hour), store.Unlimited, store.From{})
	if err != nil || conf.OwnerNoticeAt != nil || conf.InviteSID != "" {
		t.Fatalf("confirmed %+v %v", conf, err)
	}
	// Ended before activation: the session goes with it.
	acc3 := accept()
	if _, err := w.db.Revoke(ctx, acc3.ID, owner, w.now, store.From{}); err != nil {
		t.Fatal(err)
	}
	if s, _ := w.db.ShareByID(ctx, acc3.ID); s.InviteSID != "" || !s.State.Final() {
		t.Fatalf("ended %+v", s)
	}
}
