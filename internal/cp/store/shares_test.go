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
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/protocol"
)

const (
	owner   = "u_1" // renameWorld's user, owner of m_0, m_1, m_2 in t_1
	bob     = "u_bob"
	carol   = "u_carol"
	bobMail = "bob@example.com"
	term1   = "trm_01JDX5Q0Z8K3M4N5P6R7S8T9V1"
	term2   = "trm_01JDX5Q0Z8K3M4N5P6R7S8T9V2"
)

// shareWorld is renameWorld's owner and machines, and two more users.
type shareWorld struct {
	db     *store.DB
	tenant string
	now    time.Time
	path   string
	n      int
}

func newShareWorld(t *testing.T) *shareWorld {
	t.Helper()
	path := filepath.Join(t.TempDir(), "cp.db")
	db, tenant, now, _ := renameWorldAt(t, path)
	workspaceUser(t, db, "sub-bob", bob, "t_bob", now)
	workspaceUser(t, db, "sub-carol", carol, "t_carol", now)
	return &shareWorld{db: db, tenant: tenant, now: now.UTC(), path: path}
}

// id is the world's next share ID.
func (w *shareWorld) id() string {
	w.n++
	return fmt.Sprintf("shr_01JDX5Q0Z8K3M4N5P6R7S8%04d", w.n)
}

// invite creates an invitation to term1 on m_0 for email ("" link-only)
// and returns it and its link token.
func (w *shareWorld) invite(t *testing.T, role protocol.Role, email string) (store.Share, string) {
	t.Helper()
	return w.inviteOn(t, "m_0", term1, role, email, store.NoInvitationLimits)
}

func (w *shareWorld) inviteOn(t *testing.T, machine, term string, role protocol.Role, email string, lim store.InvitationLimits) (store.Share, string) {
	t.Helper()
	tok := token.Secret()
	s, err := w.db.CreateInvitation(context.Background(), w.share(machine, term, role, email), token.HashString(tok), lim,
		store.From{ClientIP: "192.0.2.0/24"})
	if err != nil {
		t.Fatal(err)
	}
	return s, tok
}

func (w *shareWorld) share(machine, term string, role protocol.Role, email string) store.Share {
	return store.Share{ID: w.id(), OwnerUserID: owner, TenantID: w.tenant, MachineID: machine, ResourceID: term,
		ResourceKind: "terminal", Role: role, Lifetime: store.DefaultShareLifetime[role], InviteEmail: email,
		CreatedAt: w.now}
}

// active takes an invitation for bob through accept and confirm.
func (w *shareWorld) active(t *testing.T, role protocol.Role) store.Share {
	t.Helper()
	ctx := context.Background()
	s, tok := w.invite(t, role, bobMail)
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

func shareEvents(t *testing.T, db *store.DB, id string) []store.AuditRecord {
	t.Helper()
	all, err := db.AuditEvents(context.Background(), "")
	if err != nil {
		t.Fatal(err)
	}
	var out []store.AuditRecord
	for _, e := range all {
		if e.GrantID == id {
			out = append(out, e)
		}
	}
	return out
}

func types(evs []store.AuditRecord) string {
	var s []string
	for _, e := range evs {
		s = append(s, string(e.Type))
	}
	return strings.Join(s, " ")
}

// The whole path of one share: invited (link resolves), accepted (link
// spent, grantee bound), active (granted, not_after), revoked (pending
// revocation on the engine until it reports the grant gone). Each step
// is one audit event naming the grant, its grantee, resource, machine and
// tenant, with its actor.
func TestShareLifecycle(t *testing.T) {
	ctx := context.Background()
	w := newShareWorld(t)
	s, tok := w.invite(t, protocol.RoleTerminalTypist, "Bob@Example.com")
	if s.State != store.ShareInvited || s.InviteEmail != bobMail || !s.InviteExpiresAt.Equal(w.now.Add(7*24*time.Hour)) ||
		s.Lifetime != 24*time.Hour || s.GranteeUserID != "" {
		t.Fatalf("invited %+v", s)
	}
	if got, err := w.db.ShareByTokenHash(ctx, token.HashString(tok), w.now); err != nil || got.ID != s.ID {
		t.Fatalf("by token: %+v %v", got, err)
	}
	a, err := w.db.Accept(ctx, s.ID, token.HashString(tok), bob, "BOB@example.com", w.now.Add(time.Hour), store.From{})
	if err != nil || a.State != store.ShareAccepted || a.GranteeUserID != bob || a.AcceptedAt == nil {
		t.Fatalf("accept: %+v %v", a, err)
	}
	if _, err := w.db.Activate(ctx, s.ID, bob, a.Terms(), w.now, w.now.Add(time.Hour), store.Unlimited, store.From{}); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("activate by the grantee: %v", err)
	}
	if _, err := w.db.Activate(ctx, s.ID, owner, a.Terms(), w.now, w.now.Add(25*time.Hour), store.Unlimited, store.From{}); !errors.Is(err, store.ErrBadShare) {
		t.Fatalf("not_after past the lifetime: %v", err)
	}
	if _, err := w.db.Activate(ctx, s.ID, owner, a.Terms(), w.now, w.now, store.Unlimited, store.From{}); !errors.Is(err, store.ErrBadShare) {
		t.Fatalf("not_after at the grant: %v", err)
	}
	// the terms the owner saw must be the share's: another
	// grantee, role or lifetime is a conflict, and nothing changes.
	for name, terms := range map[string]store.ShareTerms{
		"another grantee":  {GranteeUserID: carol, Role: a.Role, Lifetime: a.Lifetime},
		"another role":     {GranteeUserID: bob, Role: protocol.RoleTerminalViewer, Lifetime: a.Lifetime},
		"another lifetime": {GranteeUserID: bob, Role: a.Role, Lifetime: time.Hour},
		"no grantee":       {Role: a.Role, Lifetime: a.Lifetime},
	} {
		if _, err := w.db.Activate(ctx, s.ID, owner, terms, w.now, w.now.Add(time.Hour), store.Unlimited, store.From{}); !errors.Is(err, store.ErrConflict) {
			t.Fatalf("activate with %s: %v", name, err)
		}
	}
	granted := w.now.Add(2 * time.Hour)
	act, err := w.db.Activate(ctx, s.ID, owner, a.Terms(), granted, granted.Add(24*time.Hour), store.Unlimited, store.From{SessionSID: "sid-1"})
	if err != nil || act.State != store.ShareActive || !act.GrantedAt.Equal(granted) || !act.NotAfter.Equal(granted.Add(24*time.Hour)) {
		t.Fatalf("activate: %+v %v", act, err)
	}
	if ms, err := w.db.ActiveSharesForMachine(ctx, "m_0"); err != nil || len(ms) != 1 || ms[0].ID != s.ID {
		t.Fatalf("active on m_0: %+v %v", ms, err)
	}
	r, err := w.db.Revoke(ctx, s.ID, owner, granted.Add(time.Hour), store.From{})
	if err != nil || r.State != store.ShareRevoked || !r.RevokePending || r.EndedAt == nil || r.EndReason != "" {
		t.Fatalf("revoke: %+v %v", r, err)
	}
	if _, err := w.db.Revoke(ctx, s.ID, owner, granted.Add(time.Hour), store.From{}); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("revoke again: %v", err)
	}
	if p, err := w.db.RevokePendingForMachine(ctx, "m_0"); err != nil || len(p) != 1 || p[0].ID != s.ID {
		t.Fatalf("pending revocations: %+v %v", p, err)
	}
	if n, err := w.db.ClearRevokePending(ctx, "m_1", []string{s.ID}); err != nil || n != 0 {
		t.Fatalf("another machine's snapshot cleared it: %d %v", n, err)
	}
	if n, err := w.db.ClearRevokePending(ctx, "m_0", []string{s.ID}); err != nil || n != 1 {
		t.Fatalf("clear: %d %v", n, err)
	}
	if p, _ := w.db.RevokePendingForMachine(ctx, "m_0"); len(p) != 0 {
		t.Fatalf("still pending: %+v", p)
	}
	evs := shareEvents(t, w.db, s.ID)
	if got := types(evs); got != "share.invited share.accepted share.granted share.revoked" {
		t.Fatalf("events %s", got)
	}
	for i, want := range []struct{ actor, grantee, reason string }{
		{owner, "", "terminal.typist"}, {bob, bob, ""}, {owner, bob, "terminal.typist"}, {owner, bob, ""},
	} {
		e := evs[i]
		if e.ActorID != want.actor || e.GranteeID != want.grantee || e.Reason != want.reason || e.ResourceID != term1 ||
			e.MachineID != "m_0" || e.TenantID != w.tenant {
			t.Errorf("event %d %+v", i, e)
		}
	}
	if evs[0].ClientIP != "192.0.2.0/24" || evs[2].SessionSID != "sid-1" {
		t.Errorf("origins %+v %+v", evs[0], evs[2])
	}
}

// Every transition is a compare-and-set on the state it starts from: from
// any other state it is ErrConflict and changes nothing; an actor who is
// not the party it needs is ErrNotFound, as for a share that does not
// exist.
func TestShareCompareAndSet(t *testing.T) {
	ctx := context.Background()
	w := newShareWorld(t)
	f := store.From{}

	// Accept an accepted invitation (by ID: the link is spent).
	s, tok := w.invite(t, protocol.RoleTerminalViewer, bobMail)
	if _, err := w.db.Accept(ctx, s.ID, nil, bob, bobMail, w.now, f); err != nil {
		t.Fatal(err)
	}
	if _, err := w.db.Accept(ctx, s.ID, nil, bob, bobMail, w.now, f); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("accept an accepted one: %v", err)
	}
	if _, err := w.db.Accept(ctx, s.ID, token.HashString(tok), bob, bobMail, w.now, f); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("accept with the spent link: %v", err)
	}
	if _, err := w.db.DeclineInvitation(ctx, s.ID, nil, bob, bobMail, w.now, f); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("decline an accepted invitation: %v", err)
	}

	// Activate a cancelled one.
	c, _ := w.invite(t, protocol.RoleTerminalViewer, bobMail)
	cacc, err := w.db.Accept(ctx, c.ID, nil, bob, bobMail, w.now, f)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.db.Cancel(ctx, c.ID, bob, w.now, f); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("cancel by the grantee: %v", err)
	}
	if _, err := w.db.Cancel(ctx, c.ID, owner, w.now, f); err != nil {
		t.Fatal(err)
	}
	if _, err := w.db.Activate(ctx, c.ID, owner, cacc.Terms(), w.now, w.now.Add(time.Hour), store.Unlimited, f); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("activate a cancelled one: %v", err)
	}
	if _, err := w.db.Cancel(ctx, c.ID, owner, w.now, f); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("cancel twice: %v", err)
	}

	// Accept after the invitation's expiry, before any sweep; confirm
	// after it.
	e, etok := w.invite(t, protocol.RoleTerminalViewer, bobMail)
	late := e.InviteExpiresAt
	if _, err := w.db.Accept(ctx, e.ID, token.HashString(etok), bob, bobMail, late, f); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("accept at the expiry: %v", err)
	}
	if _, err := w.db.ShareByTokenHash(ctx, token.HashString(etok), late); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("an expired link resolves: %v", err)
	}
	eacc, err := w.db.Accept(ctx, e.ID, token.HashString(etok), bob, bobMail, late.Add(-time.Second), f)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.db.Activate(ctx, e.ID, owner, eacc.Terms(), late, late.Add(time.Hour), store.Unlimited, f); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("activate past the invitation's expiry: %v", err)
	}

	// The owner declines only an accepted share; the grantee leaves only
	// their own.
	i, _ := w.invite(t, protocol.RoleTerminalViewer, bobMail)
	if _, err := w.db.DeclineAcceptance(ctx, i.ID, owner, w.now, f); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("owner declines an invitation: %v", err)
	}
	if _, err := w.db.Leave(ctx, i.ID, bob, w.now, f); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("leave an invitation not accepted: %v", err)
	}
	a := w.active(t, protocol.RoleTerminalViewer)
	if _, err := w.db.Leave(ctx, a.ID, carol, w.now, f); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("leave another's share: %v", err)
	}
	if _, err := w.db.Revoke(ctx, a.ID, carol, w.now, f); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("revoke another's share: %v", err)
	}
	if _, err := w.db.Cancel(ctx, a.ID, owner, w.now, f); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("cancel an active share: %v", err)
	}
	if _, err := w.db.Activate(ctx, a.ID, owner, a.Terms(), w.now, w.now.Add(time.Hour), store.Unlimited, f); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("activate twice: %v", err)
	}
	if _, err := w.db.Revoke(ctx, "shr_01JDX5Q0Z8K3M4N5P6R7S8ZZZZ", owner, w.now, f); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("revoke a share that does not exist: %v", err)
	}
	// None of the refusals wrote an event.
	if got := types(shareEvents(t, w.db, a.ID)); got != "share.invited share.accepted share.granted" {
		t.Fatalf("events of the active share: %s", got)
	}
	if got := types(shareEvents(t, w.db, c.ID)); got != "share.invited share.accepted share.cancelled" {
		t.Fatalf("events of the cancelled share: %s", got)
	}
}

// who may accept or decline an invitation. A link-only
// invitation only with its link; an email-bound one only by a user whose
// verified email (at an email-trusted issuer: the caller passes "" when
// not) is its address, compared case-insensitively, with or without the
// link; never by its owner; never with a wrong link. A refusal binds no
// one.
func TestShareInvitationProof(t *testing.T) {
	ctx := context.Background()
	w := newShareWorld(t)
	f := store.From{}
	link, ltok := w.invite(t, protocol.RoleTerminalViewer, "")
	bound, btok := w.invite(t, protocol.RoleTerminalViewer, bobMail)
	wrong := token.HashString(token.Secret())
	for name, c := range map[string]struct {
		id    string
		tok   []byte
		user  string
		email string
		want  error
	}{
		"link-only by ID, no link":        {link.ID, nil, carol, "carol@example.com", store.ErrNotFound},
		"link-only, a wrong link":         {link.ID, wrong, carol, "", store.ErrNotFound},
		"link-only, another's link":       {link.ID, token.HashString(btok), carol, "", store.ErrNotFound},
		"link-only by its owner":          {link.ID, token.HashString(ltok), owner, "", store.ErrInvitationMismatch},
		"bound, another address, link":    {bound.ID, token.HashString(btok), carol, "carol@example.com", store.ErrInvitationMismatch},
		"bound, unverified, link":         {bound.ID, token.HashString(btok), carol, "", store.ErrInvitationMismatch},
		"bound, another address, no link": {bound.ID, nil, carol, "carol@example.com", store.ErrNotFound},
		"bound, unverified, no link":      {bound.ID, nil, bob, "", store.ErrNotFound},
		"bound, by its owner":             {bound.ID, token.HashString(btok), owner, bobMail, store.ErrInvitationMismatch},
		"bound, a wrong link":             {bound.ID, wrong, bob, bobMail, store.ErrNotFound},
	} {
		if _, err := w.db.Accept(ctx, c.id, c.tok, c.user, c.email, w.now, f); !errors.Is(err, c.want) {
			t.Errorf("accept, %s: %v, want %v", name, err, c.want)
		}
		if _, err := w.db.DeclineInvitation(ctx, c.id, c.tok, c.user, c.email, w.now, f); !errors.Is(err, c.want) {
			t.Errorf("decline, %s: %v, want %v", name, err, c.want)
		}
	}
	for _, id := range []string{link.ID, bound.ID} {
		if s, _ := w.db.ShareByID(ctx, id); s.State != store.ShareInvited || s.GranteeUserID != "" {
			t.Fatalf("a refused acceptance changed %+v", s)
		}
	}
	// The link takes a link-only invitation for anyone signed in; the
	// address, in any case, an email-bound one without the link.
	if s, err := w.db.Accept(ctx, link.ID, token.HashString(ltok), carol, "", w.now, f); err != nil || s.GranteeUserID != carol {
		t.Fatalf("link-only with its link: %+v %v", s, err)
	}
	if s, err := w.db.Accept(ctx, bound.ID, nil, bob, "BOB@EXAMPLE.COM", w.now, f); err != nil || s.GranteeUserID != bob {
		t.Fatalf("bound, by its address: %+v %v", s, err)
	}
}

// the link token is stored only as its hash: neither the token
// nor its bytes appear anywhere in the database (every value of every
// table, and the files on disk); once spent, its hash is gone too and
// the token resolves nothing.
func TestShareTokenOnlyHashed(t *testing.T) {
	ctx := context.Background()
	w := newShareWorld(t)
	s, tok := w.invite(t, protocol.RoleTerminalViewer, bobMail)
	raw, err := protocol.DecodeBase64URL(tok)
	if err != nil || len(raw) != 32 {
		t.Fatalf("token %q: %v", tok, err)
	}
	hash := token.HashString(tok)
	found := func(needle []byte) []string {
		var where []string
		rows, err := w.db.SQL().QueryContext(ctx, `SELECT name FROM sqlite_schema WHERE type = 'table'`)
		if err != nil {
			t.Fatal(err)
		}
		var names []string
		for rows.Next() {
			var n string
			if err := rows.Scan(&n); err != nil {
				t.Fatal(err)
			}
			names = append(names, n)
		}
		rows.Close()
		for _, n := range names {
			rs, err := w.db.SQL().QueryContext(ctx, `SELECT * FROM "`+n+`"`)
			if err != nil {
				t.Fatal(err)
			}
			cols, _ := rs.Columns()
			for rs.Next() {
				vals := make([]any, len(cols))
				ptrs := make([]any, len(cols))
				for i := range vals {
					ptrs[i] = &vals[i]
				}
				if err := rs.Scan(ptrs...); err != nil {
					t.Fatal(err)
				}
				for i, v := range vals {
					var b []byte
					switch x := v.(type) {
					case []byte:
						b = x
					case string:
						b = []byte(x)
					}
					if bytes.Contains(b, needle) {
						where = append(where, n+"."+cols[i])
					}
				}
			}
			rs.Close()
		}
		return where
	}
	for name, needle := range map[string][]byte{"the token": []byte(tok), "its bytes": raw} {
		if where := found(needle); len(where) != 0 {
			t.Fatalf("%s is stored in %v", name, where)
		}
	}
	if where := found(hash); len(where) != 1 || where[0] != "shares.token_hash" {
		t.Fatalf("the hash is stored in %v", where)
	}
	for _, f := range []string{w.path, w.path + "-wal"} {
		b, err := os.ReadFile(f)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			t.Fatal(err)
		}
		if bytes.Contains(b, []byte(tok)) || bytes.Contains(b, raw) {
			t.Fatalf("the token is in %s", f)
		}
	}
	if _, err := w.db.Accept(ctx, s.ID, hash, bob, bobMail, w.now, store.From{}); err != nil {
		t.Fatal(err)
	}
	if where := found(hash); len(where) != 0 {
		t.Fatalf("a spent link's hash is kept in %v", where)
	}
	if _, err := w.db.ShareByTokenHash(ctx, hash, w.now); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("a spent link resolves: %v", err)
	}
}

// Leave, decline and cancel from each state they start from.
func TestShareLeaveDeclineCancel(t *testing.T) {
	ctx := context.Background()
	w := newShareWorld(t)
	f := store.From{}
	a := w.active(t, protocol.RoleTerminalViewer)
	if l, err := w.db.Leave(ctx, a.ID, bob, w.now, f); err != nil || l.State != store.ShareLeft || !l.RevokePending {
		t.Fatalf("leave an active share: %+v %v", l, err)
	}
	acc, _ := w.invite(t, protocol.RoleTerminalViewer, bobMail)
	if _, err := w.db.Accept(ctx, acc.ID, nil, bob, bobMail, w.now, f); err != nil {
		t.Fatal(err)
	}
	if l, err := w.db.Leave(ctx, acc.ID, bob, w.now, f); err != nil || l.State != store.ShareDeclined || l.RevokePending {
		t.Fatalf("leave an accepted share: %+v %v", l, err)
	}
	inv, _ := w.invite(t, protocol.RoleTerminalViewer, bobMail)
	if d, err := w.db.DeclineInvitation(ctx, inv.ID, nil, bob, bobMail, w.now, f); err != nil ||
		d.State != store.ShareDeclined || d.GranteeUserID != bob || d.AcceptedAt != nil {
		t.Fatalf("the invitee declines: %+v %v", d, err)
	}
	od, _ := w.invite(t, protocol.RoleTerminalViewer, bobMail)
	if _, err := w.db.Accept(ctx, od.ID, nil, bob, bobMail, w.now, f); err != nil {
		t.Fatal(err)
	}
	if d, err := w.db.DeclineAcceptance(ctx, od.ID, owner, w.now, f); err != nil || d.State != store.ShareDeclined {
		t.Fatalf("the owner declines: %+v %v", d, err)
	}
	for _, accept := range []bool{false, true} {
		r, _ := w.invite(t, protocol.RoleTerminalViewer, bobMail)
		if accept {
			if _, err := w.db.Accept(ctx, r.ID, nil, bob, bobMail, w.now, f); err != nil {
				t.Fatal(err)
			}
		}
		if c, err := w.db.Revoke(ctx, r.ID, owner, w.now, f); err != nil || c.State != store.ShareCancelled || c.RevokePending {
			t.Fatalf("revoke a pending share (accepted %v): %+v %v", accept, c, err)
		}
	}
	for id, want := range map[string]string{
		a.ID:   "share.invited share.accepted share.granted share.left",
		acc.ID: "share.invited share.accepted share.declined",
		inv.ID: "share.invited share.declined",
		od.ID:  "share.invited share.accepted share.declined",
	} {
		if got := types(shareEvents(t, w.db, id)); got != want {
			t.Errorf("%s: %s, want %s", id, got, want)
		}
	}
	if evs := shareEvents(t, w.db, inv.ID); evs[1].ActorID != bob || evs[1].GranteeID != bob {
		t.Errorf("the invitee's decline: %+v", evs[1])
	}
}

// Every change of a share's state, and the owner's change of an active
// share (a repin), writes exactly one audit event naming that share:
// never none, never two.
func TestEveryShareTransitionWritesOneAuditEvent(t *testing.T) {
	ctx := context.Background()
	w := newShareWorld(t)
	f := store.From{}
	events := func() []store.AuditRecord {
		t.Helper()
		all, err := w.db.AuditEvents(ctx, "")
		if err != nil {
			t.Fatal(err)
		}
		return all
	}
	step := func(what string, want audit.Type, do func() (string, error)) {
		t.Helper()
		before := len(events())
		id, err := do()
		if err != nil {
			t.Fatalf("%s: %v", what, err)
		}
		added := events()[before:]
		if len(added) != 1 || added[0].Type != want || added[0].GrantID != id {
			t.Errorf("%s: %d audit events (%s), want exactly one %s naming %s", what, len(added), types(added), want, id)
		}
	}
	one := func(s store.Share, err error) (string, error) { return s.ID, err }
	only := func(ss []store.Share, err error) (string, error) {
		if err == nil && len(ss) != 1 {
			err = fmt.Errorf("%d shares changed, want 1", len(ss))
		}
		if err != nil {
			return "", err
		}
		return ss[0].ID, nil
	}
	invite := func(what string, role protocol.Role) store.Share {
		t.Helper()
		var s store.Share
		step(what, audit.ShareInvited, func() (string, error) {
			var err error
			s, err = w.db.CreateInvitation(ctx, w.share("m_0", term1, role, bobMail), token.HashString(token.Secret()),
				store.NoInvitationLimits, f)
			return s.ID, err
		})
		return s
	}
	accept := func(what string, s store.Share) store.Share {
		t.Helper()
		var a store.Share
		step(what, audit.ShareAccepted, func() (string, error) {
			var err error
			a, err = w.db.Accept(ctx, s.ID, nil, bob, bobMail, w.now, f)
			return a.ID, err
		})
		return a
	}
	grant := func(what string, a store.Share) {
		t.Helper()
		step(what, audit.ShareGranted, func() (string, error) {
			return one(w.db.Activate(ctx, a.ID, owner, a.Terms(), w.now, w.now.Add(a.Lifetime), store.Unlimited, f))
		})
	}

	s := invite("invite", protocol.RoleTerminalViewer)
	a := accept("accept", s)
	grant("grant", a)
	step("revoke", audit.ShareRevoked, func() (string, error) { return one(w.db.Revoke(ctx, s.ID, owner, w.now, f)) })

	s = invite("invite to leave", protocol.RoleTerminalViewer)
	grant("grant to leave", accept("accept to leave", s))
	step("leave", audit.ShareLeft, func() (string, error) { return one(w.db.Leave(ctx, s.ID, bob, w.now, f)) })

	s = invite("invite to decline", protocol.RoleTerminalViewer)
	step("the invitee declines", audit.ShareDeclined, func() (string, error) {
		return one(w.db.DeclineInvitation(ctx, s.ID, nil, bob, bobMail, w.now, f))
	})
	s = invite("invite to refuse", protocol.RoleTerminalViewer)
	accept("accept to refuse", s)
	step("the owner declines", audit.ShareDeclined, func() (string, error) {
		return one(w.db.DeclineAcceptance(ctx, s.ID, owner, w.now, f))
	})
	s = invite("invite to cancel", protocol.RoleTerminalViewer)
	step("cancel", audit.ShareCancelled, func() (string, error) { return one(w.db.Cancel(ctx, s.ID, owner, w.now, f)) })
	s = invite("invite to stop", protocol.RoleTerminalViewer)
	step("stop a pending share", audit.ShareCancelled, func() (string, error) { return one(w.db.Revoke(ctx, s.ID, owner, w.now, f)) })

	s = invite("invite to end", protocol.RoleTerminalViewer)
	grant("grant to end", accept("accept to end", s))
	step("end", audit.ShareEnded, func() (string, error) { return one(w.db.End(ctx, s.ID, store.EndResourceGone, w.now, f)) })
	s = invite("invite to lose", protocol.RoleTerminalViewer)
	grant("grant to lose", accept("accept to lose", s))
	step("lost on the machine", audit.ShareEnded, func() (string, error) {
		return only(w.db.EndActiveOnMachine(ctx, "m_0", []string{s.ID}, store.EndLostOnMachine, w.now))
	})

	app := w.activeApp(t, app1)
	step("repin", audit.ShareUpdated, func() (string, error) { return one(w.db.Repinned(ctx, app.ID, owner, w.now, f, true)) })
	step("revoke the app", audit.ShareRevoked, func() (string, error) { return one(w.db.Revoke(ctx, app.ID, owner, w.now, f)) })

	// Nothing else is pending or active now: each sweep changes one share.
	s = invite("invite to lapse", protocol.RoleTerminalTypist)
	grant("grant to lapse", accept("accept to lapse", s))
	invite("invite to let expire", protocol.RoleTerminalViewer)
	step("expire at not_after", audit.ShareExpired, func() (string, error) {
		return only(w.db.Sweep(ctx, w.now.Add(store.DefaultShareLifetime[protocol.RoleTerminalTypist])))
	})
	step("expire an invitation", audit.ShareExpired, func() (string, error) {
		return only(w.db.Sweep(ctx, w.now.Add(store.InvitationLifetime)))
	})
}

// Sweep expires invitations (invited or accepted) at their expiry and
// active shares at not_after, and returns them; ScrubInviteEmails forgets
// an ended invitation's address 30 days after it ended, and only then.
func TestShareSweepAndScrub(t *testing.T) {
	ctx := context.Background()
	w := newShareWorld(t)
	f := store.From{}
	inv, _ := w.invite(t, protocol.RoleTerminalViewer, bobMail)
	acc, _ := w.invite(t, protocol.RoleTerminalViewer, "carol@example.com")
	if _, err := w.db.Accept(ctx, acc.ID, nil, carol, "carol@example.com", w.now, f); err != nil {
		t.Fatal(err)
	}
	a := w.active(t, protocol.RoleTerminalTypist) // not_after now + 24h
	if got, err := w.db.Sweep(ctx, w.now.Add(24*time.Hour-time.Second)); err != nil || len(got) != 0 {
		t.Fatalf("early sweep: %+v %v", got, err)
	}
	got, err := w.db.Sweep(ctx, w.now.Add(24*time.Hour))
	if err != nil || len(got) != 1 || got[0].ID != a.ID || got[0].State != store.ShareExpired || !got[0].RevokePending {
		t.Fatalf("sweep at not_after: %+v %v", got, err)
	}
	week := w.now.Add(store.InvitationLifetime)
	got, err = w.db.Sweep(ctx, week)
	if err != nil || len(got) != 2 {
		t.Fatalf("sweep at the invitations' expiry: %+v %v", got, err)
	}
	for _, s := range got {
		if s.State != store.ShareInviteExpired || s.RevokePending || (s.ID != inv.ID && s.ID != acc.ID) {
			t.Fatalf("expired %+v", s)
		}
	}
	if evs := shareEvents(t, w.db, a.ID); evs[len(evs)-1].Type != audit.ShareExpired || evs[len(evs)-1].Reason != "expired" ||
		evs[len(evs)-1].ActorID != "" {
		t.Fatalf("active expiry event %+v", evs[len(evs)-1])
	}
	if evs := shareEvents(t, w.db, inv.ID); evs[len(evs)-1].Reason != "invite_expired" {
		t.Fatalf("invitation expiry event %+v", evs[len(evs)-1])
	}
	// A pending invitation keeps its address; ended ones lose theirs 30
	// days after they ended.
	keep, _ := w.invite(t, protocol.RoleTerminalViewer, "dave@example.com")
	if n, err := w.db.ScrubInviteEmails(ctx, w.now.Add(24*time.Hour+store.InviteEmailRetention-time.Second)); err != nil || n != 0 {
		t.Fatalf("early scrub: %d %v", n, err)
	}
	if n, err := w.db.ScrubInviteEmails(ctx, week.Add(store.InviteEmailRetention)); err != nil || n != 3 {
		t.Fatalf("scrub: %d %v", n, err)
	}
	for id, want := range map[string]string{inv.ID: "", acc.ID: "", a.ID: "", keep.ID: "dave@example.com"} {
		if s, _ := w.db.ShareByID(ctx, id); s.InviteEmail != want {
			t.Errorf("%s keeps %q", id, s.InviteEmail)
		}
	}
}

// A machine removed ends every share on it, with nothing pending (it
// never reconnects); a resource gone ends one, its grant pending
// revocation; a disabled grantee's shares are revoked (active) or
// cancelled (accepted); reconciliation's lost grants end with nothing
// pending, only the machine's own and only active ones.
func TestShareFanOut(t *testing.T) {
	ctx := context.Background()
	w := newShareWorld(t)
	f := store.From{}
	a := w.active(t, protocol.RoleTerminalViewer)
	if e, err := w.db.End(ctx, a.ID, store.EndResourceGone, w.now, f); err != nil || e.State != store.ShareEnded ||
		e.EndReason != store.EndResourceGone || !e.RevokePending {
		t.Fatalf("end: %+v %v", e, err)
	}
	if _, err := w.db.End(ctx, a.ID, store.EndResourceGone, w.now, f); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("end twice: %v", err)
	}
	if _, err := w.db.End(ctx, a.ID, "bored", w.now, f); !errors.Is(err, store.ErrBadShare) {
		t.Fatalf("an unknown reason: %v", err)
	}

	m1a, _ := w.inviteOn(t, "m_1", term1, protocol.RoleTerminalViewer, bobMail, store.NoInvitationLimits)
	m1b := w.active(t, protocol.RoleTerminalViewer) // on m_0
	ended, err := w.db.EndSharesForMachine(ctx, "m_1", store.EndMachineRemoved, w.now, f)
	if err != nil || len(ended) != 1 || ended[0].ID != m1a.ID || ended[0].State != store.ShareEnded || ended[0].RevokePending {
		t.Fatalf("machine removed: %+v %v", ended, err)
	}
	if s, _ := w.db.ShareByID(ctx, m1b.ID); s.State != store.ShareActive {
		t.Fatalf("another machine's share ended: %+v", s)
	}

	pend, _ := w.invite(t, protocol.RoleTerminalViewer, bobMail)
	if _, err := w.db.Accept(ctx, pend.ID, nil, bob, bobMail, w.now, f); err != nil {
		t.Fatal(err)
	}
	other, _ := w.invite(t, protocol.RoleTerminalViewer, bobMail) // still invited: not bob's yet
	revoked, err := w.db.RevokeSharesOfGrantee(ctx, bob, w.now, f)
	if err != nil || len(revoked) != 2 {
		t.Fatalf("grantee disabled: %+v %v", revoked, err)
	}
	for _, s := range revoked {
		switch s.ID {
		case m1b.ID:
			if s.State != store.ShareRevoked || !s.RevokePending {
				t.Errorf("active: %+v", s)
			}
		case pend.ID:
			if s.State != store.ShareCancelled || s.RevokePending {
				t.Errorf("accepted: %+v", s)
			}
		default:
			t.Errorf("revoked %+v", s)
		}
	}
	if evs := shareEvents(t, w.db, m1b.ID); evs[len(evs)-1].Reason != store.EndGranteeDisabled || evs[len(evs)-1].ActorID != "" {
		t.Errorf("grantee disabled event %+v", evs[len(evs)-1])
	}
	if s, _ := w.db.ShareByID(ctx, other.ID); s.State != store.ShareInvited {
		t.Fatalf("an invitation addressed to a disabled grantee changed: %+v", s)
	}

	l1 := w.active(t, protocol.RoleTerminalViewer)
	l2 := w.active(t, protocol.RoleTerminalTypist)
	if own, err := w.db.ActiveSharesOfOwner(ctx, owner); err != nil || len(own) != 2 {
		t.Fatalf("owner's active: %+v %v", own, err)
	}
	if lost, err := w.db.MarkLostOnMachine(ctx, "m_1", []string{l1.ID}, w.now); err != nil || len(lost) != 0 {
		t.Fatalf("another machine marked m_0's share lost: %+v %v", lost, err)
	}
	lost, err := w.db.MarkLostOnMachine(ctx, "m_0", []string{l1.ID, other.ID}, w.now)
	if err != nil || len(lost) != 1 || lost[0].ID != l1.ID || lost[0].EndReason != store.EndLostOnMachine || lost[0].RevokePending {
		t.Fatalf("lost: %+v %v", lost, err)
	}
	if s, _ := w.db.ShareByID(ctx, l2.ID); s.State != store.ShareActive {
		t.Fatalf("a share not named was ended: %+v", s)
	}
	if _, err := w.db.ClearRevokePending(ctx, "m_0", make([]string, store.MaxIDsPerCall+1)); !errors.Is(err, store.ErrBadShare) {
		t.Fatalf("too many IDs: %v", err)
	}
}

// CreateInvitation's own checks: the share's form, the owner's active
// machine, and the limits, counted in its transaction; the counts.
func TestShareCreateAndLimits(t *testing.T) {
	ctx := context.Background()
	w := newShareWorld(t)
	f := store.From{}
	h := token.HashString(token.Secret())
	bad := map[string]func(s *store.Share){
		"bad id":                func(s *store.Share) { s.ID = "shr_x" },
		"an app":                func(s *store.Share) { s.ResourceID, s.ResourceKind = "app_01JDX5Q0Z8K3M4N5P6R7S8T9VX", "app" },
		"kind terminal, app ID": func(s *store.Share) { s.ResourceID = "app_01JDX5Q0Z8K3M4N5P6R7S8T9VX" },
		"app role":              func(s *store.Share) { s.Role = protocol.RoleAppUser },
		"no lifetime":           func(s *store.Share) { s.Lifetime = 0 },
		"typist 31 days":        func(s *store.Share) { s.Lifetime = 31 * 24 * time.Hour },
		"viewer 91 days":        func(s *store.Share) { s.Role, s.Lifetime = protocol.RoleTerminalViewer, 91*24*time.Hour },
		"half a second":         func(s *store.Share) { s.Lifetime = 1500 * time.Millisecond },
		"bad email":             func(s *store.Share) { s.InviteEmail = "bob example.com" },
		"no time":               func(s *store.Share) { s.CreatedAt = time.Time{} },
		"no owner":              func(s *store.Share) { s.OwnerUserID = "" },
	}
	for name, mod := range bad {
		s := w.share("m_0", term1, protocol.RoleTerminalTypist, bobMail)
		mod(&s)
		if _, err := w.db.CreateInvitation(ctx, s, h, store.NoInvitationLimits, f); !errors.Is(err, store.ErrBadShare) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := w.db.CreateInvitation(ctx, w.share("m_0", term1, protocol.RoleTerminalTypist, ""), h[:31],
		store.NoInvitationLimits, f); !errors.Is(err, store.ErrBadShare) {
		t.Errorf("short hash: %v", err)
	}
	notOwner := w.share("m_0", term1, protocol.RoleTerminalViewer, "")
	notOwner.OwnerUserID, notOwner.TenantID = bob, "t_bob"
	if _, err := w.db.CreateInvitation(ctx, notOwner, h, store.NoInvitationLimits, f); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("another user shares the owner's machine: %v", err)
	}
	if _, err := w.db.CreateInvitation(ctx, w.share("m_9", term1, protocol.RoleTerminalViewer, ""), h,
		store.NoInvitationLimits, f); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("a machine that does not exist: %v", err)
	}
	if _, err := w.db.CreateInvitation(ctx, w.share("m_0", term1, protocol.RoleTerminalViewer, ""), h,
		store.InvitationLimits{}, f); !errors.Is(err, store.ErrLimitReached) {
		t.Fatalf("zero limits refuse: %v", err)
	}

	// People on a resource: a grantee, an address or a link, each once.
	lim := store.InvitationLimits{PerDay: store.Unlimited, Pending: store.Unlimited, PeoplePerResource: 3}
	first, _ := w.inviteOn(t, "m_0", term1, protocol.RoleTerminalViewer, bobMail, lim)
	w.inviteOn(t, "m_0", term1, protocol.RoleTerminalTypist, bobMail, lim) // bob again
	w.inviteOn(t, "m_0", term1, protocol.RoleTerminalViewer, "", lim)
	if n, _ := w.db.CountPeopleOnResource(ctx, "m_0", term1); n != 2 {
		t.Fatalf("people %d", n)
	}
	w.inviteOn(t, "m_0", term1, protocol.RoleTerminalViewer, "carol@example.com", lim)
	if _, err := w.db.CreateInvitation(ctx, w.share("m_0", term1, protocol.RoleTerminalViewer, ""), token.HashString(token.Secret()),
		lim, f); !errors.Is(err, store.ErrLimitReached) {
		t.Fatalf("a 4th person on the resource: %v", err)
	}
	// Another resource is counted apart; the day and pending limits are
	// the owner's.
	if n, _ := w.db.CountPendingInvitations(ctx, owner); n != 4 {
		t.Fatalf("pending %d", n)
	}
	if n, _ := w.db.CountInvitationsSince(ctx, owner, w.now.Add(-24*time.Hour)); n != 4 {
		t.Fatalf("today %d", n)
	}
	if _, err := w.db.CreateInvitation(ctx, w.share("m_0", term2, protocol.RoleTerminalViewer, ""), token.HashString(token.Secret()),
		store.InvitationLimits{PerDay: 4, Pending: store.Unlimited, PeoplePerResource: store.Unlimited}, f); !errors.Is(err, store.ErrLimitReached) {
		t.Fatalf("the 5th invitation of the day: %v", err)
	}
	if _, err := w.db.CreateInvitation(ctx, w.share("m_0", term2, protocol.RoleTerminalViewer, ""), token.HashString(token.Secret()),
		store.InvitationLimits{PerDay: store.Unlimited, Pending: 4, PeoplePerResource: store.Unlimited}, f); !errors.Is(err, store.ErrLimitReached) {
		t.Fatalf("the 5th pending invitation: %v", err)
	}
	if _, err := w.db.CreateInvitation(ctx, w.share("m_0", term2, protocol.RoleTerminalViewer, ""), token.HashString(token.Secret()),
		store.InvitationLimits{PerDay: 5, Pending: 5, PeoplePerResource: 1}, f); err != nil {
		t.Fatalf("within every limit: %v", err)
	}
	// A taken ID or token hash is a conflict.
	dup := w.share("m_0", term2, protocol.RoleTerminalViewer, "")
	dup.ID = first.ID
	if _, err := w.db.CreateInvitation(ctx, dup, token.HashString(token.Secret()), store.NoInvitationLimits, f); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("a taken ID: %v", err)
	}
	w.active(t, protocol.RoleTerminalViewer)
	if n, _ := w.db.CountActiveShares(ctx, owner); n != 1 {
		t.Fatalf("active %d", n)
	}
	if c, err := w.db.ShareCountsForUser(ctx, bob); err != nil || c != (store.ShareCounts{ReceivedActive: 1}) {
		t.Fatalf("bob's counts %+v %v", c, err)
	}
	if c, _ := w.db.ShareCountsForUser(ctx, owner); c != (store.ShareCounts{OwnedActive: 1}) {
		t.Fatalf("owner's counts %+v", c)
	}
}

// The owner's list is every share they made, newest first; Shared with
// me is the grantee's own shares (pending, active, and ended in the last
// 14 days) and the newest 20 invitations addressed to their verified
// email, unexpired, never their own.
func TestShareLists(t *testing.T) {
	ctx := context.Background()
	w := newShareWorld(t)
	f := store.From{}
	old := w.active(t, protocol.RoleTerminalViewer)
	if _, err := w.db.Revoke(ctx, old.ID, owner, w.now, f); err != nil {
		t.Fatal(err)
	}
	w.now = w.now.Add(time.Minute)
	act := w.active(t, protocol.RoleTerminalTypist)
	var invs []string
	for i := 0; i < store.MaxInvitationsShown+2; i++ {
		w.now = w.now.Add(time.Second)
		s, _ := w.invite(t, protocol.RoleTerminalViewer, bobMail)
		invs = append(invs, s.ID)
	}
	all, err := w.db.ListOwnerShares(ctx, owner)
	if err != nil || len(all) != 2+len(invs) || all[0].ID != invs[len(invs)-1] || all[len(all)-1].ID != old.ID {
		t.Fatalf("owner's list: %d %v", len(all), err)
	}
	ids := func(ss []store.Share) map[string]bool {
		m := map[string]bool{}
		for _, s := range ss {
			m[s.ID] = true
		}
		return m
	}
	// One owner's invitations take at most MaxInvitationsPerOwner of the
	// slots, the newest; the total counts them all.
	got, total, err := w.db.ListGranteeShares(ctx, bob, "Bob@example.com", w.now)
	if err != nil || len(got) != 2+store.MaxInvitationsPerOwner || total != int64(len(invs)) {
		t.Fatalf("shared with bob: %d of %d %v", len(got), total, err)
	}
	m := ids(got)
	if !m[old.ID] || !m[act.ID] || m[invs[len(invs)-4]] || !m[invs[len(invs)-3]] || !m[invs[len(invs)-1]] ||
		got[0].ID != invs[len(invs)-1] {
		t.Fatalf("shared with bob: %v", m)
	}
	// Without a verified address, no invitations; 14 days on, the
	// revoked share is gone and the invitations have expired.
	if got, n, _ := w.db.ListGranteeShares(ctx, bob, "", w.now); len(got) != 2 || n != 0 {
		t.Fatalf("no address: %d", len(got))
	}
	if got, _, _ := w.db.ListGranteeShares(ctx, bob, bobMail, w.now.Add(store.SharedEndedShown+time.Minute)); len(got) != 1 || got[0].ID != act.ID {
		t.Fatalf("two weeks on: %+v", got)
	}
	// The owner is never shown their own invitation, whatever address
	// they have.
	if got, _, _ := w.db.ListGranteeShares(ctx, owner, bobMail, w.now); len(got) != 0 {
		t.Fatalf("the owner sees their own invitations: %d", len(got))
	}
}

// ShareReportable: the owner, the grantee, the invitee an invitation is
// addressed to, or one holding a link invitation's unspent, unexpired
// link; anyone else, a link that is wrong, another's, spent or expired,
// or a share that does not exist, false. Nothing is spent.
func TestShareReportable(t *testing.T) {
	ctx := context.Background()
	w := newShareWorld(t)
	a := w.active(t, protocol.RoleTerminalViewer)
	inv, itok := w.invite(t, protocol.RoleTerminalViewer, "carol@example.com")
	link, ltok := w.invite(t, protocol.RoleTerminalViewer, "")
	_, otok := w.invite(t, protocol.RoleTerminalViewer, "")
	spent, stok := w.invite(t, protocol.RoleTerminalViewer, "")
	if _, err := w.db.Accept(ctx, spent.ID, token.HashString(stok), bob, bobMail, w.now, store.From{}); err != nil {
		t.Fatal(err)
	}
	h := token.HashString
	for _, c := range []struct {
		id, user, email string
		tokenHash       []byte
		now             time.Time
		want            bool
	}{
		{a.ID, owner, "", nil, w.now, true}, {a.ID, bob, "", nil, w.now, true}, {a.ID, carol, "carol@example.com", nil, w.now, false},
		{inv.ID, carol, "Carol@example.com", nil, w.now, true}, {inv.ID, carol, "", nil, w.now, false}, {inv.ID, bob, bobMail, nil, w.now, false},
		{inv.ID, owner, "", nil, w.now, true}, {"shr_01JDX5Q0Z8K3M4N5P6R7S8ZZZZ", owner, "", nil, w.now, false},
		{"nonsense", owner, "", nil, w.now, false}, {a.ID, "", "", nil, w.now, false},
		// A link invitation, with its link.
		{link.ID, carol, "", h(ltok), w.now, true}, {link.ID, carol, "", nil, w.now, false},
		{link.ID, carol, "", h(otok), w.now, false}, {link.ID, carol, "", h(token.Secret()), w.now, false},
		{link.ID, carol, "", h(ltok), link.InviteExpiresAt, false}, {link.ID, "", "", h(ltok), w.now, false},
		{link.ID, owner, "", h(ltok), w.now, true}, {spent.ID, carol, "", h(stok), w.now, false},
		{"shr_01JDX5Q0Z8K3M4N5P6R7S8ZZZZ", carol, "", h(ltok), w.now, false}, {a.ID, carol, "", h(ltok), w.now, false},
		// A bound invitation's link is proof only for its address.
		{inv.ID, bob, bobMail, h(itok), w.now, false}, {inv.ID, carol, "", h(itok), w.now, false},
	} {
		if got, err := w.db.ShareReportable(ctx, c.id, c.user, c.email, c.tokenHash, c.now); err != nil || got != c.want {
			t.Errorf("%s by %s (%q, link %t, at %s): %v %v, want %v", c.id, c.user, c.email, c.tokenHash != nil,
				c.now, got, err, c.want)
		}
	}
	if _, err := w.db.Accept(ctx, link.ID, h(ltok), carol, "", w.now, store.From{}); err != nil {
		t.Fatalf("the check spent the link: %v", err)
	}
}

// The table's own checks refuse rows the code never writes: a link token
// on a share past invited, an active share without a grant time, an
// ended one without a reason, a pending revocation of an invitation, the
// owner as grantee.
func TestShareTableChecks(t *testing.T) {
	ctx := context.Background()
	w := newShareWorld(t)
	a := w.active(t, protocol.RoleTerminalViewer)
	inv, _ := w.invite(t, protocol.RoleTerminalViewer, bobMail)
	for name, q := range map[string]string{
		"token past invited":        `UPDATE shares SET token_hash = randomblob(32) WHERE id = '` + a.ID + `'`,
		"active without not_after":  `UPDATE shares SET not_after = NULL WHERE id = '` + a.ID + `'`,
		"ended without a reason":    `UPDATE shares SET state = 'ended', ended_at = 1 WHERE id = '` + a.ID + `'`,
		"revoked with a reason":     `UPDATE shares SET state = 'revoked', ended_at = 1, end_reason = 'resource_gone' WHERE id = '` + a.ID + `'`,
		"invitation pending revoke": `UPDATE shares SET revoke_pending = 1 WHERE id = '` + inv.ID + `'`,
		"owner as grantee":          `UPDATE shares SET grantee_user_id = owner_user_id WHERE id = '` + a.ID + `'`,
		"unknown state":             `UPDATE shares SET state = 'paused' WHERE id = '` + a.ID + `'`,
		"app role":                  `UPDATE shares SET role = 'app.user' WHERE id = '` + a.ID + `'`,
		"upper-case email":          `UPDATE shares SET invite_email = 'Bob@example.com' WHERE id = '` + inv.ID + `'`,
		"active without ended_at":   `UPDATE shares SET state = 'expired' WHERE id = '` + a.ID + `'`,
	} {
		if _, err := w.db.SQL().ExecContext(ctx, q); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// Migration 14 on a version-13 database holding a report and audit
// events: the report is not held, the events have no grant, and the
// shares table is empty.
func TestMigration14OnVersion13(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "cp.db")
	steps := store.Migrations()
	if len(steps) < 14 || steps[13].Version != 14 {
		t.Fatalf("migration 14 missing: %d steps", len(steps))
	}
	old, err := sql.Open("sqlite", "file:"+path)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	if err := store.Migrate(ctx, old, steps[:13]); err != nil {
		t.Fatal(err)
	}
	if _, err := old.Exec(`INSERT INTO reports (id, created_at, subject_grant_id, reason, text) VALUES ('rpt_old', 1, 'g', 'spam', '')`); err != nil {
		t.Fatal(err)
	}
	if _, err := old.Exec(`INSERT INTO audit_events (at, type, reason) VALUES (1, 'report.received', 'spam')`); err != nil {
		t.Fatal(err)
	}
	old.Close()
	db := open(t, path)
	if v, err := db.SchemaVersion(ctx); err != nil || v != len(steps) {
		t.Fatalf("version %d %v", v, err)
	}
	if rs, err := db.Reports(ctx); err != nil || len(rs) != 1 || rs[0].Held || rs[0].ID != "rpt_old" {
		t.Fatalf("reports after migration 14: %+v %v", rs, err)
	}
	if evs, err := db.AuditEvents(ctx, audit.ReportReceived); err != nil || len(evs) != 1 || evs[0].GrantID != "" {
		t.Fatalf("events after migration 14: %+v %v", evs, err)
	}
	if ss, err := db.ListOwnerShares(ctx, "u_1"); err != nil || len(ss) != 0 {
		t.Fatalf("shares after migration 14: %+v %v", ss, err)
	}
}

// the write is a compare-and-set on the state the transition
// read: when the share moves between the read and the write (here a
// cancel, landing inside the transition's own transaction, so the
// refusal rolls it back with everything else), the transition is
// ErrConflict and writes nothing. Without the state in the UPDATE's
// WHERE, a cancelled invitation would be accepted, or a cancelled share
// granted.
func TestShareTransitionRace(t *testing.T) {
	ctx := context.Background()
	w := newShareWorld(t)
	f := store.From{}
	inv, tok := w.invite(t, protocol.RoleTerminalViewer, bobMail)
	acc, _ := w.invite(t, protocol.RoleTerminalViewer, bobMail)
	accd, err := w.db.Accept(ctx, acc.ID, nil, bob, bobMail, w.now, f)
	if err != nil {
		t.Fatal(err)
	}
	restore := store.RaceShare()
	defer restore()
	if _, err := w.db.Accept(ctx, inv.ID, token.HashString(tok), bob, bobMail, w.now, f); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("accept raced by a cancel: %v", err)
	}
	if _, err := w.db.Activate(ctx, acc.ID, owner, accd.Terms(), w.now, w.now.Add(time.Hour), store.Unlimited, f); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("activate raced by a cancel: %v", err)
	}
	restore()
	for id, want := range map[string]struct {
		state store.ShareState
		evs   string
	}{
		inv.ID: {store.ShareInvited, "share.invited"},
		acc.ID: {store.ShareAccepted, "share.invited share.accepted"},
	} {
		s, _ := w.db.ShareByID(ctx, id)
		if evs := types(shareEvents(t, w.db, id)); s.State != want.state || evs != want.evs {
			t.Fatalf("a raced transition wrote: %+v %s", s, evs)
		}
	}
}
