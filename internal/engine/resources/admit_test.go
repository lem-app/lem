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

package resources

import (
	"context"
	"encoding/json"
	"net/netip"
	"reflect"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

func wireJSON(t *testing.T, err error) string {
	t.Helper()
	b, _ := json.Marshal(resource.AsError(err).Wire())
	return string(b)
}

func openTerm(e *env, l lease, ref resource.Ref) error {
	s, err := e.m.openTerminal(context.Background(), l, ref, provider.AttachControl, 80, 24)
	if s != nil {
		_ = s.Close()
	}
	return err
}

func openApp(e *env, l lease, ref resource.Ref) error {
	u, err := e.m.openApp(context.Background(), l, ref, netip.Addr{})
	if u != nil {
		_ = u.Close()
	}
	return err
}

// A SYN naming a resource outside the grant, and one naming a
// non-existent ID, are refused with byte-identical not_found.
func TestUniformNotFound(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	a, b := e.createTerminal("a"), e.createTerminal("b")
	outside := openTerm(e, e.lease(trm(a), protocol.ActTerminalAttach), trm(b))
	ghost := resource.NewID(resource.PrefixTerminal, time.Now())
	missing := openTerm(e, e.lease(trm(ghost), protocol.ActTerminalAttach), trm(ghost))
	if resource.CodeOf(outside) != resource.ErrNotFound || !reflect.DeepEqual(outside, missing) || wireJSON(t, outside) != wireJSON(t, missing) {
		t.Fatalf("not identical: %#v vs %#v", outside, missing)
	}
	// The same for an operation.
	o1 := e.apply(e.grant(trm(a), protocol.ActTerminalStop), "k1", resource.OpTerminalStop, trm(b), `{}`)
	o2 := e.op("k2", resource.OpTerminalStop, trm(ghost), `{}`)
	if o1.Error.Code != resource.ErrNotFound || o1.OpID != "" || o2.OpID != "" || o1.Target != nil || o2.Target != nil {
		t.Fatalf("op refusals: %+v %+v", o1, o2)
	}
	r1, _ := json.Marshal(o1.Error.Wire())
	r2, _ := json.Marshal(o2.Error.Wire())
	if string(r1) != string(r2) {
		t.Fatalf("op refusals differ: %s %s", r1, r2)
	}
}

// A terminal SYN naming an app, and an app SYN naming a terminal,
// get not_found, even with the action in scope.
func TestKindCheck(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.createTerminal("t")
	o := e.op("k", resource.OpAppCreate, machine, `{"label":"a","port":1}`)
	if o.State != resource.OpSucceeded {
		t.Fatalf("app.create: %+v", o)
	}
	appID := o.Target.ID
	// Grants that name the resource by the wrong kind.
	if err := openTerm(e, e.lease(resource.Ref{Kind: resource.KindTerminal, ID: appID}, protocol.ActTerminalAttach), resource.Ref{Kind: resource.KindTerminal, ID: appID}); resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("terminal SYN naming app_: %v", err)
	}
	if err := openApp(e, e.lease(resource.Ref{Kind: resource.KindApp, ID: id}, protocol.ActAppOpen), resource.Ref{Kind: resource.KindApp, ID: id}); resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("http SYN naming trm_: %v", err)
	}
	// The right ref with the other purpose's action.
	if err := openApp(e, e.lease(app(appID), protocol.ActTerminalAttach), app(appID)); resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("app open with terminal.attach: %v", err)
	}
	if err := openApp(e, e.lease(app(appID), protocol.ActAppOpen), app(appID)); err != nil {
		t.Fatalf("app open: %v", err)
	}
}

// A validly verified lease or grant for a principal other than the
// owner gets not_found on stream open and for each of the four kinds.
func TestOwnerOnly(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.createTerminal("t")
	o := e.op("ka", resource.OpAppCreate, machine, `{"label":"a","port":1}`)
	appID := o.Target.ID
	other := protocol.Principal{Issuer: owner.Issuer, Subject: "u_other", Tenant: owner.Tenant}
	asB := func(g protocol.Grant) protocol.Grant { g.Principal = other; return g }

	l := e.lease(trm(id), protocol.ActTerminalAttach)
	l.g = asB(l.g)
	if err := openTerm(e, l, trm(id)); resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("terminal stream as B: %v", err)
	}
	la := e.lease(app(appID), protocol.ActAppOpen)
	la.g = asB(la.g)
	if err := openApp(e, la, app(appID)); resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("app stream as B: %v", err)
	}
	for _, c := range []struct {
		kind   resource.OpKind
		target resource.Ref
		args   string
	}{
		{resource.OpTerminalCreate, machine, `{"label":"x","cols":80,"rows":24}`},
		{resource.OpTerminalStop, trm(id), `{}`},
		{resource.OpAppCreate, machine, `{"label":"x","port":2}`},
		{resource.OpAppDelete, app(appID), `{}`},
	} {
		if o := e.apply(asB(e.grant(c.target, c.kind.Action())), randomID(), c.kind, c.target, c.args); o.Error == nil || o.Error.Code != resource.ErrNotFound {
			t.Fatalf("%s as B: %+v", c.kind, o)
		}
	}
	if r := e.row(id); r.Terminal.Status.State != resource.TermRunning {
		t.Fatal("B stopped the terminal")
	}
	if e.row(appID) == nil {
		t.Fatal("B deleted the app")
	}
	if n := len(e.m.cfg.Store.Snapshot().Resources); n != 2 {
		t.Fatalf("B created resources: %d", n)
	}
}

// Step 1: an expired, revoked or old-epoch grant is refused like a
// missing resource.
func TestAdmissionLiveness(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.createTerminal("t")
	g := e.grant(trm(id), protocol.ActTerminalStop)
	g.NotAfter = e.now() // expired in CP time
	if o := e.apply(g, "k1", resource.OpTerminalStop, trm(id), `{}`); o.Error.Code != resource.ErrNotFound {
		t.Fatalf("expired: %+v", o)
	}
	l := e.lease(trm(id), protocol.ActTerminalAttach)
	l.end()
	if err := openTerm(e, l, trm(id)); resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("dead lease: %v", err)
	}
	if err := e.m.HelloAck(3); err != nil {
		t.Fatal(err)
	}
	if err := openTerm(e, e.lease(trm(id), protocol.ActTerminalAttach), trm(id)); resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("old epoch: %v", err)
	}
	l = e.lease(trm(id), protocol.ActTerminalAttach)
	l.g.PolicyEpoch = 3
	if err := e.m.PolicyRevoke(3, []string{l.g.PermitID}, e.now()); err != nil {
		t.Fatal(err)
	}
	if err := openTerm(e, l, trm(id)); resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("revoked: %v", err)
	}
	l = e.lease(trm(id), protocol.ActTerminalAttach)
	l.g.PolicyEpoch = 3
	if err := openTerm(e, l, trm(id)); err != nil {
		t.Fatalf("current grant: %v", err)
	}
}

// An app SYN without a resource (or a type) cannot reach anything.
func TestNoResourceNoHandler(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	if err := openApp(e, e.lease(resource.Ref{}, protocol.ActAppOpen), resource.Ref{}); resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("no resource: %v", err)
	}
	if err := openApp(e, e.lease(machine, protocol.ActAppOpen), machine); resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("machine as app: %v", err)
	}
}

// A mode other than control and view is refused before admission.
func TestUnknownAttachModeUnsupported(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.createTerminal("t")
	_, err := e.m.openTerminal(context.Background(), e.lease(trm(id), protocol.ActTerminalAttach), trm(id), provider.AttachMode("admin"), 80, 24)
	if resource.CodeOf(err) != resource.ErrUnsupported {
		t.Fatalf("mode admin: %v", err)
	}
}
