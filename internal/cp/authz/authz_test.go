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
	"testing"

	"github.com/lem-app/lem/internal/cp/authz"
	"github.com/lem-app/lem/internal/cp/store"
)

// fakeStore has Alice owning t_a and m_a, and Bob owning t_b and m_b. It
// records every lookup.
type fakeStore struct{ calls []string }

func (f *fakeStore) TenantByID(_ context.Context, id string) (store.Tenant, error) {
	f.calls = append(f.calls, "tenant")
	if id == "t_a" || id == "t_b" {
		return store.Tenant{ID: id, Kind: "personal"}, nil
	}
	return store.Tenant{}, store.ErrNotFound
}

func (f *fakeStore) MachineByID(_ context.Context, id string) (store.Machine, error) {
	f.calls = append(f.calls, "machine")
	switch id {
	case "m_a":
		return store.Machine{ID: id, TenantID: "t_a", Status: "active"}, nil
	case "m_b":
		return store.Machine{ID: id, TenantID: "t_b", Status: "active"}, nil
	}
	return store.Machine{}, store.ErrNotFound
}

func (f *fakeStore) Role(_ context.Context, tenant, user string) (string, error) {
	f.calls = append(f.calls, "role")
	if (tenant == "t_a" && user == "u_a") || (tenant == "t_b" && user == "u_b") {
		return "owner", nil
	}
	return "", store.ErrNotFound
}

// N-25's "same timing class": unknown and forbidden resources run the
// same lookups as an allowed one, and give the same error.
func TestUnknownAndForbiddenDoTheSameWork(t *testing.T) {
	alice := store.User{ID: "u_a", Status: "active"}
	run := func(action authz.Action, ref authz.Ref) ([]string, error) {
		f := &fakeStore{}
		_, err := authz.Owner{DB: f}.Authorize(context.Background(), alice, action, ref)
		return f.calls, err
	}
	for _, c := range []struct {
		action           authz.Action
		own, theirs, nan authz.Ref
	}{
		{authz.MachineConnect, authz.Machine("m_a"), authz.Machine("m_b"), authz.Machine("m_none")},
		{authz.TenantEnroll, authz.Tenant("t_a"), authz.Tenant("t_b"), authz.Tenant("t_none")},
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

// Only Authorize makes a Target that allows anything.
func TestTargetAllows(t *testing.T) {
	if (authz.Target{}).Allows(authz.MachineConnect) {
		t.Fatal("a literal Target allows")
	}
	tg, err := authz.Owner{DB: &fakeStore{}}.Authorize(context.Background(),
		store.User{ID: "u_a", Status: "active"}, authz.MachineConnect, authz.Machine("m_a"))
	if err != nil || !tg.Allows(authz.MachineConnect) || tg.Allows(authz.MachineOperate) {
		t.Fatalf("%v %v", tg, err)
	}
}
