// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package server_test

import (
	"bytes"
	"fmt"
	"net/http"
	"testing"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func TestCrossTenantAccess(t *testing.T) {
	h := cptest.New(t)
	alice, aliceTenant, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	bob, bobTenant, _ := signedIn(t, h, "idp", cptest.Bob.Subject)
	cptest.Enroll(t, alice, h.NewEngine("192.0.2.1"))

	list := cptest.Body[wire.MachineListResponse](t, bob.Do(http.MethodGet, "/v1/machines", nil), "machine.list.response")
	if len(list.Machines) != 0 {
		t.Fatalf("Bob sees %v", list.Machines)
	}
	if mine := cptest.Body[wire.MachineListResponse](t, alice.Do(http.MethodGet, "/v1/machines", nil), "machine.list.response"); len(mine.Machines) != 1 {
		t.Fatalf("Alice sees %v", mine.Machines)
	}

	rid, secret, _ := bob.OpenLine()
	c := h.NewEngine("192.0.2.2").StartLine(rid, secret)
	into := bob.Claim(c.RID, aliceTenant)
	none := bob.Claim(c.RID, "t_01NOSUCHTENANT00000000000")
	if into.Status != http.StatusNotFound || into.Status != none.Status || !bytes.Equal(into.Body, none.Body) {
		t.Fatalf("claim into Alice's tenant %d %q vs missing %d %q", into.Status, into.Body, none.Status, none.Body)
	}
	if resp := bob.Claim(c.RID, bobTenant); resp.Status != http.StatusOK {
		t.Fatalf("Bob into his own tenant: %d", resp.Status)
	}
}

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
	if resp := b2.Callback(b2.Authorize(b2.StartLogin("idp", ""), cptest.Alice.Subject)); resp.Status != http.StatusForbidden ||
		b2.Jar[auth.SessionCookie] != "" {
		t.Fatalf("disabled user signed in: %d", resp.Status)
	}
}

func TestNoRawSecretsInTheDatabase(t *testing.T) {
	h := cptest.New(t)
	b := h.NewBrowser()
	authURL := b.StartLogin("idp", "")
	preauth := b.Jar[auth.PreauthCookie]
	b.Callback(b.Authorize(authURL, cptest.Alice.Subject))
	session := b.Jar[auth.SessionCookie]
	c := cptest.Claimed(t, b, h.NewEngine("192.0.2.4"), nil)
	var conf struct {
		ContinuityToken string `json:"continuity_token"`
	}
	_, resp := c.Finish(t)
	resp.JSON(t, &conf)
	tok, _ := protocol.DecodeBase64URL(conf.ContinuityToken)
	secrets := map[string][]byte{
		"session cookie": []byte(session), "preauth cookie": []byte(preauth), "device code": []byte(c.Start.DeviceCode),
		"rendezvous id": []byte(c.RID), "continuity token": []byte(conf.ContinuityToken), "continuity raw": tok,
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
