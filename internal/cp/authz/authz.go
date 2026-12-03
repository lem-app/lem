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

// Package authz is the control plane's one authorisation decision,
// authorize(user, action, resource) of ADR-0002 §4. Every handler that
// touches a tenant or a machine calls it, and it loads the resource itself,
// so "does not exist" and "not yours" are the same ErrNotFound and the
// handlers answer both with the same 404 (N-25).
//
// The alpha rule is owner-only: an active user may act on a resource only
// if it holds the owner role in the resource's tenant. Unknown actions, and
// actions that do not apply to the resource's kind, are refused.
package authz

import (
	"context"
	"errors"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/store"
)

// Action is something a user asks to do.
type Action string

// The alpha's actions. MachineConnect and MachineOperate are for the next
// task's POST /v1/connections and operations.
const (
	TenantRead     Action = "tenant.read"
	TenantEnroll   Action = "tenant.enroll_machine" // approve an enrollment into the tenant
	MachineRead    Action = "machine.read"
	MachineReplace Action = "machine.replace" // approve a re-enrollment that replaces it (§11)
	MachineConnect Action = "machine.connect"
	MachineOperate Action = "machine.operate"
	MachineRemove  Action = "machine.remove"
	MachineRename  Action = "machine.rename" // its alias, the control plane's own (not the engine's)
)

// Kind is a resource kind the control plane stores.
type Kind string

const (
	KindTenant  Kind = "tenant"
	KindMachine Kind = "machine"
)

// Ref names a resource.
type Ref struct {
	Kind Kind
	ID   string
}

// Tenant and Machine build refs.
func Tenant(id string) Ref  { return Ref{Kind: KindTenant, ID: id} }
func Machine(id string) Ref { return Ref{Kind: KindMachine, ID: id} }

// Target is the resource an allowed decision was about, loaded once. Only
// Authorize makes one that Allows anything, and it is bound to the
// principal it was made for: a Target built elsewhere, or used for another
// principal, is refused by the permit issuer.
type Target struct {
	Tenant  store.Tenant
	Machine *store.Machine // set for machine refs

	action  Action
	decided bool
	userID  string
	sid     string
}

// Allows reports whether this Target came from Authorize allowing a.
func (t Target) Allows(a Action) bool { return t.decided && t.action == a }

// For reports whether this Target was decided for p (the same user and
// session).
func (t Target) For(p auth.Principal) bool {
	return t.decided && p.Authenticated() && t.userID == p.User.ID && t.sid == p.Session.SID
}

// ErrNotFound is the only refusal: unknown, forbidden and inapplicable all
// look the same.
var ErrNotFound = errors.New("authz: not found")

// Authorizer decides.
type Authorizer interface {
	// Authorize returns the target if the authenticated principal may
	// perform action on ref, ErrNotFound if not (or if ref does not exist,
	// or p was not made by authentication), or another error if the
	// decision could not be made.
	Authorize(ctx context.Context, p auth.Principal, action Action, ref Ref) (Target, error)
}

// actions maps each action to the kind it applies to and, for machines,
// whether the machine must be active.
var actions = map[Action]struct {
	kind     Kind
	needLive bool
}{
	TenantRead:     {KindTenant, false},
	TenantEnroll:   {KindTenant, false},
	MachineRead:    {KindMachine, false},
	MachineReplace: {KindMachine, true},
	MachineConnect: {KindMachine, true},
	MachineOperate: {KindMachine, true},
	MachineRemove:  {KindMachine, false}, // idempotent: removing a removed machine answers as the first time
	MachineRename:  {KindMachine, true},  // a removed machine keeps the name it had
}

// Store is what Owner reads.
type Store interface {
	TenantByID(ctx context.Context, id string) (store.Tenant, error)
	MachineByID(ctx context.Context, id string) (store.Machine, error)
	Role(ctx context.Context, tenantID, userID string) (string, error)
}

// Owner is the alpha Authorizer.
type Owner struct{ DB Store }

var _ Authorizer = Owner{}

// Authorize implements Authorizer.
func (o Owner) Authorize(ctx context.Context, p auth.Principal, action Action, ref Ref) (Target, error) {
	user := p.User
	rule, ok := actions[action]
	if !ok || rule.kind != ref.Kind || ref.ID == "" || !p.Authenticated() || !user.Active() {
		return Target{}, ErrNotFound
	}
	// The same lookups run whether the resource is missing, someone
	// else's or the user's own, so unknown and forbidden are one timing
	// class as well as one response (N-25): a miss carries on with an id
	// that matches nothing.
	var t Target
	denied := false
	tenantID := ref.ID
	if ref.Kind == KindMachine {
		m, err := o.DB.MachineByID(ctx, ref.ID)
		switch {
		case errors.Is(err, store.ErrNotFound):
			denied, tenantID = true, ""
		case err != nil:
			return Target{}, err
		default:
			denied = rule.needLive && m.Status != "active"
			t.Machine = &m
			tenantID = m.TenantID
		}
	}
	tenant, err := o.DB.TenantByID(ctx, tenantID)
	switch {
	case errors.Is(err, store.ErrNotFound):
		denied = true
	case err != nil:
		return Target{}, err
	}
	role, err := o.DB.Role(ctx, tenant.ID, user.ID)
	switch {
	case errors.Is(err, store.ErrNotFound):
		denied = true
	case err != nil:
		return Target{}, err
	}
	if denied || role != "owner" {
		return Target{}, ErrNotFound
	}
	t.Tenant, t.action, t.decided = tenant, action, true
	t.userID, t.sid = user.ID, p.Session.SID
	return t, nil
}

func notFound(err error) error {
	if errors.Is(err, store.ErrNotFound) {
		return ErrNotFound
	}
	return err
}
