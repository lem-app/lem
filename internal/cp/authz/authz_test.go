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

package authz_test

import (
	"context"
	"sync"
	"testing"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/authz"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/store"
)

// counting wraps the real store and records every lookup.
type counting struct {
	db    *store.DB
	mu    sync.Mutex
	calls []string
}

func (c *counting) note(s string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.calls = append(c.calls, s)
}

func (c *counting) TenantByID(ctx context.Context, id string) (store.Tenant, error) {
	c.note("tenant")
	return c.db.TenantByID(ctx, id)
}

func (c *counting) MachineByID(ctx context.Context, id string) (store.Machine, error) {
	c.note("machine")
	return c.db.MachineByID(ctx, id)
}

func (c *counting) Role(ctx context.Context, tenant, user string) (string, error) {
	c.note("role")
	return c.db.Role(ctx, tenant, user)
}

type world struct {
	h            *cptest.Harness
	alice, bob   auth.Principal
	aliceMachine string
	bobMachine   string
}

func setup(t *testing.T) world {
	h := cptest.New(t)
	a := h.NewBrowser()
	a.Login("idp", cptest.Alice.Subject)
	b := h.NewBrowser()
	b.Login("idp", cptest.Bob.Subject)
	am := cptest.Enroll(t, a, h.NewEngine("192.0.2.1"), nil)
	bm := cptest.Enroll(t, b, h.NewEngine("192.0.2.2"), nil)
	return world{h: h, alice: a.Principal(), bob: b.Principal(), aliceMachine: am.MachineID, bobMachine: bm.MachineID}
}

// N-25's "same timing class": unknown and forbidden resources run the
// same lookups as an allowed one, and give the same error.
func TestUnknownAndForbiddenDoTheSameWork(t *testing.T) {
	w := setup(t)
	run := func(action authz.Action, ref authz.Ref) ([]string, error) {
		c := &counting{db: w.h.Core.DB}
		_, err := authz.Owner{DB: c}.Authorize(context.Background(), w.alice, action, ref)
		return c.calls, err
	}
	for _, c := range []struct {
		action           authz.Action
		own, theirs, nan authz.Ref
	}{
		{authz.MachineConnect, authz.Machine(w.aliceMachine), authz.Machine(w.bobMachine), authz.Machine("m_none")},
		{authz.TenantEnroll, authz.Tenant(w.alice.Tenant.ID), authz.Tenant(w.bob.Tenant.ID), authz.Tenant("t_none")},
	} {
		ownCalls, err := run(c.action, c.own)
		if err != nil {
			t.Fatalf("%s own: %v", c.action, err)
		}
		theirCalls, errT := run(c.action, c.theirs)
		noneCalls, errN := run(c.action, c.nan)
		if errT != authz.ErrNotFound || errN != authz.ErrNotFound {
			t.Fatalf("%s: %v / %v", c.action, errT, errN)
		}
		if len(theirCalls) != len(ownCalls) || len(noneCalls) != len(ownCalls) {
			t.Errorf("%s: lookups own %v, another tenant's %v, unknown %v", c.action, ownCalls, theirCalls, noneCalls)
		}
	}
}

// Only Authorize makes a Target that allows anything, and only for the
// principal it was made for; only authentication makes a principal
// (control-core review 2, I2).
func TestDecisionsAreBoundToTheirPrincipal(t *testing.T) {
	w := setup(t)
	ctx := context.Background()
	az := w.h.Core.Authz
	if (authz.Target{}).Allows(authz.MachineConnect) || (authz.Target{}).For(w.alice) {
		t.Fatal("a literal Target allows")
	}
	tg, err := az.Authorize(ctx, w.alice, authz.MachineConnect, authz.Machine(w.aliceMachine))
	if err != nil || !tg.Allows(authz.MachineConnect) || tg.Allows(authz.MachineOperate) || !tg.For(w.alice) {
		t.Fatalf("%v %v", tg, err)
	}
	if tg.For(w.bob) {
		t.Fatal("Alice's decision is good for Bob")
	}
	// The reviewer's demonstration: a principal built from request input.
	forged := auth.Principal{User: store.User{ID: w.alice.User.ID, Status: "active"}, Tenant: w.alice.Tenant}
	if forged.Authenticated() {
		t.Fatal("a hand-built principal is authenticated")
	}
	if _, err := az.Authorize(ctx, forged, authz.MachineConnect, authz.Machine(w.aliceMachine)); err != authz.ErrNotFound {
		t.Fatalf("hand-built principal: %v", err)
	}
	// An authenticated principal whose identity is changed afterwards.
	swapped := w.bob
	swapped.User, swapped.Tenant = w.alice.User, w.alice.Tenant
	if _, err := az.Authorize(ctx, swapped, authz.MachineConnect, authz.Machine(w.aliceMachine)); err != authz.ErrNotFound {
		t.Fatalf("Bob's session with Alice's identity: %v", err)
	}
	if tg.For(swapped) {
		t.Fatal("decision accepted for an altered principal")
	}
}

// authorize() alone: owner-only, every refusal is ErrNotFound.
func TestAuthorize(t *testing.T) {
	w := setup(t)
	ctx := context.Background()
	az := w.h.Core.Authz
	allow := []struct {
		act authz.Action
		ref authz.Ref
	}{
		{authz.TenantRead, authz.Tenant(w.alice.Tenant.ID)},
		{authz.TenantEnroll, authz.Tenant(w.alice.Tenant.ID)},
		{authz.MachineRead, authz.Machine(w.aliceMachine)},
		{authz.MachineConnect, authz.Machine(w.aliceMachine)},
		{authz.MachineOperate, authz.Machine(w.aliceMachine)},
		{authz.MachineReplace, authz.Machine(w.aliceMachine)},
	}
	for _, a := range allow {
		if _, err := az.Authorize(ctx, w.alice, a.act, a.ref); err != nil {
			t.Errorf("Alice %s %v: %v", a.act, a.ref, err)
		}
		if _, err := az.Authorize(ctx, w.bob, a.act, a.ref); err != authz.ErrNotFound {
			t.Errorf("Bob %s %v: %v", a.act, a.ref, err)
		}
	}
	for _, d := range []struct {
		act authz.Action
		ref authz.Ref
	}{
		{"machine.delete_everything", authz.Machine(w.aliceMachine)},
		{authz.MachineRead, authz.Tenant(w.alice.Tenant.ID)},
		{authz.TenantRead, authz.Machine(w.aliceMachine)},
		{authz.TenantRead, authz.Tenant("")},
		{authz.TenantRead, authz.Tenant(w.bob.Tenant.ID)},
	} {
		if _, err := az.Authorize(ctx, w.alice, d.act, d.ref); err != authz.ErrNotFound {
			t.Errorf("Alice %s %v: %v", d.act, d.ref, err)
		}
	}
	disabled := w.alice
	disabled.User.Status = "disabled"
	if _, err := az.Authorize(ctx, disabled, authz.TenantRead, authz.Tenant(w.alice.Tenant.ID)); err != authz.ErrNotFound {
		t.Errorf("disabled user: %v", err)
	}
	if _, err := w.h.Core.DB.SQL().Exec(`UPDATE machines SET status = 'revoked' WHERE id = ?`, w.aliceMachine); err != nil {
		t.Fatal(err)
	}
	if _, err := az.Authorize(ctx, w.alice, authz.MachineConnect, authz.Machine(w.aliceMachine)); err != authz.ErrNotFound {
		t.Errorf("connect to a revoked machine: %v", err)
	}
	if _, err := az.Authorize(ctx, w.alice, authz.MachineRead, authz.Machine(w.aliceMachine)); err != nil {
		t.Errorf("read a revoked machine: %v", err)
	}
}
