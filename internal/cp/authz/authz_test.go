// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
	am := cptest.Enroll(t, a, h.NewEngine("192.0.2.1"))
	bm := cptest.Enroll(t, b, h.NewEngine("192.0.2.2"))
	return world{h: h, alice: a.Principal(), bob: b.Principal(), aliceMachine: am.MachineID, bobMachine: bm.MachineID}
}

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
	forged := auth.Principal{User: store.User{ID: w.alice.User.ID, Status: "active"}, Tenant: w.alice.Tenant}
	if forged.Authenticated() {
		t.Fatal("a hand-built principal is authenticated")
	}
	if _, err := az.Authorize(ctx, forged, authz.MachineConnect, authz.Machine(w.aliceMachine)); err != authz.ErrNotFound {
		t.Fatalf("hand-built principal: %v", err)
	}
	swapped := w.bob
	swapped.User, swapped.Tenant = w.alice.User, w.alice.Tenant
	if _, err := az.Authorize(ctx, swapped, authz.MachineConnect, authz.Machine(w.aliceMachine)); err != authz.ErrNotFound {
		t.Fatalf("Bob's session with Alice's identity: %v", err)
	}
	if tg.For(swapped) {
		t.Fatal("decision accepted for an altered principal")
	}
}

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

func (c *counting) UserByID(ctx context.Context, id string) (store.User, error) {
	c.note("user")
	return c.db.UserByID(ctx, id)
}

func TestAMachineMayAskOnlyForAnotherOfItsOwners(t *testing.T) {
	h := cptest.New(t)
	ctx := context.Background()
	alice, bob := h.NewBrowser(), h.NewBrowser()
	alice.Login("idp", cptest.Alice.Subject)
	bob.Login("idp", cptest.Bob.Subject)
	from := cptest.Enroll(t, alice, h.NewEngine("192.0.2.1")).MachineID
	to := cptest.Enroll(t, alice, h.NewEngine("192.0.2.2")).MachineID
	theirs := cptest.Enroll(t, bob, h.NewEngine("192.0.2.3")).MachineID
	p := alice.Principal()
	ask := func(from string, version uint32, to string) (authz.Target, []string, error) {
		c := &counting{db: h.Core.DB}
		tg, err := authz.Reach{DB: c}.Authorize(ctx, from, version, to)
		return tg, c.calls, err
	}
	tg, own, err := ask(from, 1, to)
	if err != nil || !tg.Allows(authz.MachineReach) || tg.Allows(authz.MachineConnect) || tg.For(p) ||
		tg.Machine.ID != to || tg.Requester.ID != from || tg.Tenant.ID != p.Tenant.ID {
		t.Fatalf("%+v %v", tg, err)
	}
	exec := func(q string, args ...any) func() {
		return func() {
			if _, err := h.Core.DB.SQL().Exec(q, args...); err != nil {
				t.Fatal(err)
			}
		}
	}
	status := `UPDATE machines SET status = ? WHERE id = ?`
	for _, c := range []struct {
		name          string
		from          string
		version       uint32
		to            string
		before, after func()
	}{
		{name: "itself", from: from, version: 1, to: from},
		{name: "another account's", from: from, version: 1, to: theirs},
		{name: "another account's, asking", from: theirs, version: 1, to: to},
		{name: "one there is not", from: from, version: 1, to: "m_none"},
		{name: "under another version of its key", from: from, version: 2, to: to},
		{name: "removed, asking", from: from, version: 1, to: to, before: exec(status, "revoked", from), after: exec(status, "active", from)},
		{name: "removed", from: from, version: 1, to: to, before: exec(status, "revoked", to), after: exec(status, "active", to)},
		{name: "the owner disabled", from: from, version: 1, to: to, before: exec(`UPDATE users SET status = 'disabled' WHERE id = ?`, p.User.ID),
			after: exec(`UPDATE users SET status = 'active' WHERE id = ?`, p.User.ID)},
		{name: "another tenant's, of one owner", from: from, version: 1, to: to, before: func() {
			exec(`INSERT INTO memberships (tenant_id, user_id, role, created_at) SELECT tenant_id, ?, 'owner', 1 FROM machines WHERE id = ?`, p.User.ID, theirs)()
			exec(`UPDATE machines SET tenant_id = (SELECT tenant_id FROM machines WHERE id = ?) WHERE id = ?`, theirs, to)()
		}, after: exec(`UPDATE machines SET tenant_id = ? WHERE id = ?`, p.Tenant.ID, to)},
		{name: "no longer the owner", from: from, version: 1, to: to, before: exec(`DELETE FROM memberships WHERE user_id = ?`, p.User.ID)},
	} {
		if c.before != nil {
			c.before()
		}
		tg, calls, err := ask(c.from, c.version, c.to)
		if err != authz.ErrNotFound || tg.Allows(authz.MachineReach) {
			t.Errorf("%s: %+v %v", c.name, tg, err)
		}
		if len(calls) != len(own) {
			t.Errorf("%s: lookups %v, for one that may %v", c.name, calls, own)
		}
		if c.after != nil {
			c.after()
		}
	}
}
