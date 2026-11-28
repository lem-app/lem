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

package server_test

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"testing"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/authz"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Cross-tenant access (N-16/N-25 at the CP): another tenant's machine and
// a nonexistent one get the identical response; another tenant cannot be
// approved into; a list shows only one's own machines.
func TestCrossTenantAccess(t *testing.T) {
	h := cptest.New(t)
	alice, aliceTenant, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	bob, bobTenant, _ := signedIn(t, h, "idp", cptest.Bob.Subject)
	c := cptest.Enroll(t, alice, h.NewAgent("192.0.2.1"), nil)

	// Naming another tenant's machine (as the one to replace) answers
	// exactly like naming a machine that does not exist.
	probe := h.NewAgent("192.0.2.3").Start()
	theirs := bob.Approve(probe.UserCode, bobTenant, map[string]string{"replaces_machine_id": c.MachineID})
	missing := bob.Approve(probe.UserCode, bobTenant, map[string]string{"replaces_machine_id": "m_01NOSUCHMACHINE0000000000"})
	if theirs.Status != http.StatusNotFound || theirs.Status != missing.Status || !bytes.Equal(theirs.Body, missing.Body) {
		t.Fatalf("another tenant's machine %d %q vs missing %d %q", theirs.Status, theirs.Body, missing.Status, missing.Body)
	}
	list := cptest.Body[wire.MachineListResponse](t, bob.Do(http.MethodGet, "/v1/machines", nil), "machine.list.response")
	if len(list.Machines) != 0 {
		t.Fatalf("Bob sees %v", list.Machines)
	}
	if mine := cptest.Body[wire.MachineListResponse](t, alice.Do(http.MethodGet, "/v1/machines", nil), "machine.list.response"); len(mine.Machines) != 1 {
		t.Fatalf("Alice sees %v", mine.Machines)
	}

	// Approving into another tenant answers exactly like a nonexistent one.
	s := h.NewAgent("192.0.2.2").Start()
	into := bob.Approve(s.UserCode, aliceTenant, nil)
	none := bob.Approve(s.UserCode, "t_01NOSUCHTENANT00000000000", nil)
	if into.Status != http.StatusNotFound || into.Status != none.Status || !bytes.Equal(into.Body, none.Body) {
		t.Fatalf("approve into Alice's tenant %d %q vs missing %d %q", into.Status, into.Body, none.Status, none.Body)
	}
	// The enrollment is still pending, and Bob can approve into his own.
	if resp := bob.Approve(s.UserCode, bobTenant, nil); resp.Status != http.StatusNoContent {
		t.Fatalf("Bob into his own tenant: %d", resp.Status)
	}
}

// authorize() alone: owner-only, every refusal is ErrNotFound.
func TestAuthorize(t *testing.T) {
	h := cptest.New(t)
	alice, aliceTenant, aliceID := signedIn(t, h, "idp", cptest.Alice.Subject)
	_, bobTenant, bobID := signedIn(t, h, "idp", cptest.Bob.Subject)
	c := cptest.Enroll(t, alice, h.NewAgent("192.0.2.3"), nil)
	ctx := context.Background()
	aliceU, _ := h.Core.DB.UserByID(ctx, aliceID)
	bobU, _ := h.Core.DB.UserByID(ctx, bobID)

	allow := []struct {
		act authz.Action
		ref authz.Ref
	}{
		{authz.TenantRead, authz.Tenant(aliceTenant)},
		{authz.TenantEnroll, authz.Tenant(aliceTenant)},
		{authz.MachineRead, authz.Machine(c.MachineID)},
		{authz.MachineConnect, authz.Machine(c.MachineID)},
		{authz.MachineReplace, authz.Machine(c.MachineID)},
	}
	for _, a := range allow {
		if _, err := h.Core.Authz.Authorize(ctx, aliceU, a.act, a.ref); err != nil {
			t.Errorf("Alice %s %v: %v", a.act, a.ref, err)
		}
		if _, err := h.Core.Authz.Authorize(ctx, bobU, a.act, a.ref); err != authz.ErrNotFound {
			t.Errorf("Bob %s %v: %v", a.act, a.ref, err)
		}
	}
	deny := []struct {
		act authz.Action
		ref authz.Ref
	}{
		{"machine.delete_everything", authz.Machine(c.MachineID)}, // unknown action
		{authz.MachineRead, authz.Tenant(aliceTenant)},            // wrong kind
		{authz.TenantRead, authz.Machine(c.MachineID)},
		{authz.TenantRead, authz.Tenant("")},
		{authz.TenantRead, authz.Tenant(bobTenant)},
	}
	for _, d := range deny {
		if _, err := h.Core.Authz.Authorize(ctx, aliceU, d.act, d.ref); err != authz.ErrNotFound {
			t.Errorf("Alice %s %v: %v", d.act, d.ref, err)
		}
	}
	// A disabled user is refused everything; a revoked machine allows reads only.
	disabled := aliceU
	disabled.Status = "disabled"
	if _, err := h.Core.Authz.Authorize(ctx, disabled, authz.TenantRead, authz.Tenant(aliceTenant)); err != authz.ErrNotFound {
		t.Errorf("disabled user: %v", err)
	}
	if _, err := h.Core.DB.SQL().Exec(`UPDATE machines SET status = 'revoked'`); err != nil {
		t.Fatal(err)
	}
	if _, err := h.Core.Authz.Authorize(ctx, aliceU, authz.MachineConnect, authz.Machine(c.MachineID)); err != authz.ErrNotFound {
		t.Errorf("connect to a revoked machine: %v", err)
	}
	if _, err := h.Core.Authz.Authorize(ctx, aliceU, authz.MachineRead, authz.Machine(c.MachineID)); err != nil {
		t.Errorf("read a revoked machine: %v", err)
	}
}

// A disabled user's session stops working.
func TestDisabledUser(t *testing.T) {
	h := cptest.New(t)
	b, _, id := signedIn(t, h, "idp", cptest.Alice.Subject)
	if _, err := h.Core.DB.SQL().Exec(`UPDATE users SET status = 'disabled' WHERE id = ?`, id); err != nil {
		t.Fatal(err)
	}
	if st, _, _ := b.Me(); st != http.StatusUnauthorized {
		t.Fatalf("disabled user's session: %d", st)
	}
	b2 := h.NewBrowser()
	if resp := b2.Callback(b2.Authorize(b2.StartLogin("idp", ""), cptest.Alice.Subject)); resp.Status != http.StatusBadRequest {
		t.Fatalf("disabled user signed in: %d", resp.Status)
	}
}

// Secrets the CP only compares are stored as hashes: after a full sign-in
// and enrollment, no raw cookie, code or token appears anywhere in the
// database.
func TestNoRawSecretsInTheDatabase(t *testing.T) {
	h := cptest.New(t)
	b := h.NewBrowser()
	authURL := b.StartLogin("idp", "")
	preauth := b.Jar[auth.PreauthCookie]
	b.Callback(b.Authorize(authURL, cptest.Alice.Subject))
	session := b.Jar[auth.SessionCookie]
	_, tenant, _ := b.Me()
	a := h.NewAgent("192.0.2.4")
	s := a.Start()
	b.Approve(s.UserCode, tenant, nil)
	ex := a.Approved(s.DeviceCode)
	var conf struct {
		ContinuityToken string `json:"continuity_token"`
	}
	a.Confirm(s.DeviceCode, protocol.DecisionAccept,
		cptest.SignConfirm(t, a.Priv, s, a.Pub, protocol.DecisionAccept, ex.Tenant.ID, ex.OwnerUserID)).JSON(t, &conf)
	code, _ := enrollCode(s.UserCode)
	tok, _ := protocol.DecodeBase64URL(conf.ContinuityToken)
	secrets := map[string][]byte{
		"session cookie": []byte(session), "preauth cookie": []byte(preauth), "device code": []byte(s.DeviceCode),
		"user code": []byte(code), "continuity token": []byte(conf.ContinuityToken), "continuity raw": tok,
	}
	for name, v := range secrets {
		if len(v) == 0 {
			t.Fatalf("%s is empty", name)
		}
	}
	rows, err := h.Core.DB.SQL().Query(`SELECT name FROM sqlite_schema WHERE type = 'table'`)
	if err != nil {
		t.Fatal(err)
	}
	var tables []string
	for rows.Next() {
		var n string
		_ = rows.Scan(&n)
		tables = append(tables, n)
	}
	rows.Close()
	for _, table := range tables {
		r, err := h.Core.DB.SQL().Query(fmt.Sprintf(`SELECT * FROM %q`, table))
		if err != nil {
			t.Fatal(err)
		}
		cols, _ := r.Columns()
		for r.Next() {
			vals := make([]any, len(cols))
			ptrs := make([]any, len(cols))
			for i := range vals {
				ptrs[i] = &vals[i]
			}
			if err := r.Scan(ptrs...); err != nil {
				t.Fatal(err)
			}
			for i, v := range vals {
				var raw []byte
				switch x := v.(type) {
				case string:
					raw = []byte(x)
				case []byte:
					raw = x
				default:
					continue
				}
				for name, s := range secrets {
					if bytes.Contains(raw, s) {
						t.Errorf("%s found in %s.%s", name, table, cols[i])
					}
				}
			}
		}
		r.Close()
	}
}

func enrollCode(s string) (string, bool) {
	out := make([]byte, 0, 8)
	for i := 0; i < len(s); i++ {
		if s[i] != '-' {
			out = append(out, s[i])
		}
	}
	return string(out), len(out) == 8
}
