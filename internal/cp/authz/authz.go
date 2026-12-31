// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// "Does not exist" and "not yours" are the same ErrNotFound, answered with the same 404.
package authz

import (
	"context"
	"errors"
	"time"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol"
)

type Action string

const (
	TenantRead     Action = "tenant.read"
	TenantEnroll   Action = "tenant.enroll_machine"
	MachineRead    Action = "machine.read"
	MachineReplace Action = "machine.replace"
	MachineConnect Action = "machine.connect"
	MachineOperate Action = "machine.operate"
	MachineRemove  Action = "machine.remove"
	MachineRename  Action = "machine.rename"
	MachineShare   Action = "machine.share"
	ShareConnect   Action = "share.connect"
	MachineReach   Action = "machine.reach"
)

type Kind string

const (
	KindTenant  Kind = "tenant"
	KindMachine Kind = "machine"
)

type Ref struct {
	Kind Kind
	ID   string
}

func Tenant(id string) Ref  { return Ref{Kind: KindTenant, ID: id} }
func Machine(id string) Ref { return Ref{Kind: KindMachine, ID: id} }

// Only Authorize makes a Target that Allows anything, bound to its principal:
// the permit issuer refuses one built elsewhere or used for another principal.
type Target struct {
	Tenant  store.Tenant
	Machine *store.Machine
	// Tenant and Machine are then the owner's, never the grantee's.
	Share *store.Share
	// The machine that asks for Machine. No person does, so For holds for nobody.
	Requester *store.Machine

	action  Action
	decided bool
	userID  string
	sid     string
}

func (t Target) Allows(a Action) bool { return t.decided && t.action == a }

func (t Target) For(p auth.Principal) bool {
	return t.decided && p.Authenticated() && t.userID == p.User.ID && t.sid == p.Session.SID
}

var ErrNotFound = errors.New("authz: not found")

type Authorizer interface {
	Authorize(ctx context.Context, p auth.Principal, action Action, ref Ref) (Target, error)
}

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
	MachineRename:  {KindMachine, true},
	MachineShare:   {KindMachine, true},
}

type Store interface {
	TenantByID(ctx context.Context, id string) (store.Tenant, error)
	MachineByID(ctx context.Context, id string) (store.Machine, error)
	Role(ctx context.Context, tenantID, userID string) (string, error)
}

type Owner struct{ DB Store }

var _ Authorizer = Owner{}

func (o Owner) Authorize(ctx context.Context, p auth.Principal, action Action, ref Ref) (Target, error) {
	user := p.User
	rule, ok := actions[action]
	if !ok || rule.kind != ref.Kind || ref.ID == "" || !p.Authenticated() || !user.Active() {
		return Target{}, ErrNotFound
	}
	// The same lookups run whether the resource is missing, someone else's or the
	// user's own, so unknown and forbidden are one timing class as well as one response.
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

type GranteeStore interface {
	Store
	ShareByID(ctx context.Context, id string) (store.Share, error)
	UserByID(ctx context.Context, id string) (store.User, error)
}

// The decision is made on the grantee's own share, never on "the owner's machine
// is live". Any failure is ErrNotFound, after the same lookups as an allowed one.
type Grantee struct{ DB GranteeStore }

func (g Grantee) Authorize(ctx context.Context, p auth.Principal, shareID, machineID, resourceID string, now time.Time) (Target, error) {
	user := p.User
	denied := !p.Authenticated() || !user.Active() || !protocol.ValidShareID(shareID)
	s, err := g.DB.ShareByID(ctx, shareID)
	switch {
	case errors.Is(err, store.ErrNotFound):
		denied = true
	case err != nil:
		return Target{}, err
	}
	denied = denied || s.State != store.ShareActive || s.NotAfter == nil || !now.Before(*s.NotAfter) ||
		s.GranteeUserID == "" || s.GranteeUserID != user.ID || s.OwnerUserID == user.ID ||
		s.MachineID != machineID || s.ResourceID != resourceID
	// The same lookups follow whatever the share said.
	m, err := g.DB.MachineByID(ctx, s.MachineID)
	switch {
	case errors.Is(err, store.ErrNotFound):
		denied = true
	case err != nil:
		return Target{}, err
	}
	denied = denied || m.Status != "active" || m.TenantID != s.TenantID
	tenant, err := g.DB.TenantByID(ctx, s.TenantID)
	switch {
	case errors.Is(err, store.ErrNotFound):
		denied = true
	case err != nil:
		return Target{}, err
	}
	owner, err := g.DB.UserByID(ctx, s.OwnerUserID)
	switch {
	case errors.Is(err, store.ErrNotFound):
		denied = true
	case err != nil:
		return Target{}, err
	}
	denied = denied || !owner.Active()
	role, err := g.DB.Role(ctx, tenant.ID, s.OwnerUserID)
	switch {
	case errors.Is(err, store.ErrNotFound):
		denied = true
	case err != nil:
		return Target{}, err
	}
	if denied || role != "owner" {
		return Target{}, ErrNotFound
	}
	return Target{Tenant: tenant, Machine: &m, Share: &s, action: ShareConnect, decided: true,
		userID: user.ID, sid: p.Session.SID}, nil
}

type ReachStore interface {
	Store
	UserByID(ctx context.Context, id string) (store.User, error)
}

// Reach decides whether one machine may ask for another: both are active, in one tenant, and their
// owner still owns it. What the other gave it is not decided here.
type Reach struct{ DB ReachStore }

func (r Reach) Authorize(ctx context.Context, from string, keyVersion uint32, to string) (Target, error) {
	denied := from == to
	a, err := r.DB.MachineByID(ctx, from)
	switch {
	case errors.Is(err, store.ErrNotFound):
		denied = true
	case err != nil:
		return Target{}, err
	}
	b, err := r.DB.MachineByID(ctx, to)
	switch {
	case errors.Is(err, store.ErrNotFound):
		denied = true
	case err != nil:
		return Target{}, err
	}
	denied = denied || a.Status != "active" || a.KeyVersion != keyVersion || b.Status != "active" || b.TenantID != a.TenantID
	// The same lookups follow whatever the machines said.
	tenant, err := r.DB.TenantByID(ctx, a.TenantID)
	switch {
	case errors.Is(err, store.ErrNotFound):
		denied = true
	case err != nil:
		return Target{}, err
	}
	for _, id := range []string{a.OwnerUserID, b.OwnerUserID} {
		owner, err := r.DB.UserByID(ctx, id)
		switch {
		case errors.Is(err, store.ErrNotFound):
			denied = true
		case err != nil:
			return Target{}, err
		}
		role, err := r.DB.Role(ctx, tenant.ID, id)
		switch {
		case errors.Is(err, store.ErrNotFound):
			denied = true
		case err != nil:
			return Target{}, err
		}
		denied = denied || !owner.Active() || role != "owner"
	}
	if denied {
		return Target{}, ErrNotFound
	}
	return Target{Tenant: tenant, Machine: &b, Requester: &a, action: MachineReach, decided: true}, nil
}

func notFound(err error) error {
	if errors.Is(err, store.ErrNotFound) {
		return ErrNotFound
	}
	return err
}
