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
	"context"
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/enroll"
	"github.com/lem-app/lem/internal/cp/oidctest"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// withLimits sets enrollment limits and counts slowdowns.
func withLimits(l enroll.Limits, slowed *atomic.Int64) func(*cptest.Setup) {
	return func(s *cptest.Setup) {
		s.Server.Enroll = enroll.Options{Limits: &l, Sleep: func(context.Context, time.Duration) { slowed.Add(1) }}
	}
}

func auditCount(t *testing.T, h *cptest.Harness, typ audit.Type) int {
	t.Helper()
	evs, err := h.Core.DB.AuditEvents(context.Background(), typ)
	if err != nil {
		t.Fatal(err)
	}
	return len(evs)
}

// R1, the reviewer's demonstration: one user rotating sessions cannot lock
// approval for everyone.
func TestR1GlobalCodeLockoutBySessionRotation(t *testing.T) {
	h := cptest.New(t)
	victim, vt, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	s := h.NewAgent("192.0.2.40").Start()
	for i := 0; i < enroll.CodeFailuresGlobal/enroll.CodeFailuresPerUser; i++ {
		m, _, _ := signedIn(t, h, "idp", cptest.Bob.Subject)
		for j := 0; j < enroll.CodeFailuresPerUser; j++ {
			m.Do(http.MethodPost, "/v1/enrollments/lookup", map[string]string{"user_code": "BBBBBBBB"})
		}
	}
	if r := victim.Approve(s.UserCode, vt, nil); r.Status != http.StatusNoContent {
		t.Fatalf("victim refused: %d %s", r.Status, r.Body)
	}
}

// R1: the wrong-code count is per user, so a new session does not reset it.
func TestR1CodeFailuresArePerUser(t *testing.T) {
	h := cptest.New(t)
	b, _, _ := signedIn(t, h, "idp", cptest.Bob.Subject)
	for i := 0; i < enroll.CodeFailuresPerUser; i++ {
		b.Do(http.MethodPost, "/v1/enrollments/lookup", map[string]string{"user_code": "BBBBBBBB"})
	}
	s := h.NewAgent("192.0.2.41").Start()
	again, _, _ := signedIn(t, h, "idp", cptest.Bob.Subject)
	if r := again.Do(http.MethodPost, "/v1/enrollments/lookup", map[string]string{"user_code": s.UserCode}); r.Status != http.StatusTooManyRequests {
		t.Fatalf("new session reset the count: %d", r.Status)
	}
}

// R1: past the global wrong-code count, the CP alerts once and slows
// lookups down, and a correct code still works.
func TestR1GlobalCodeLimitAlertsAndSlows(t *testing.T) {
	var slowed atomic.Int64
	l := enroll.DefaultLimits
	l.CodeFailuresGlobal = 20
	h := cptest.New(t, withLimits(l, &slowed))
	for i := 0; i < 3; i++ {
		u := oidctest.User{Subject: fmt.Sprintf("guesser-%d", i), Email: fmt.Sprintf("g%d@example.test", i)}
		h.IdP.AddUser(u)
		g, _, _ := signedIn(t, h, "idp", u.Subject)
		for j := 0; j < enroll.CodeFailuresPerUser; j++ {
			g.Do(http.MethodPost, "/v1/enrollments/lookup", map[string]string{"user_code": "BBBBBBBB"})
		}
	}
	if n := auditCount(t, h, audit.EnrollmentCodeFlood); n != 1 {
		t.Fatalf("%d flood alerts", n)
	}
	if slowed.Load() == 0 {
		t.Fatal("no slowdown")
	}
	victim, vt, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	before := slowed.Load()
	s := h.NewAgent("192.0.2.42").Start()
	if r := victim.Approve(s.UserCode, vt, nil); r.Status != http.StatusNoContent {
		t.Fatalf("correct code refused: %d %s", r.Status, r.Body)
	}
	if slowed.Load() == before {
		t.Fatal("the correct code was not slowed while over the limit")
	}
}

// R2, the reviewer's demonstration: many /64s cannot refuse an honest start.
func TestR2GlobalStartLockoutFromManyNets(t *testing.T) {
	h := cptest.New(t)
	for n := 0; n < enroll.StartsGlobalPerHour/enroll.StartsPerNetPerHour; n++ {
		for i := 0; i < enroll.StartsPerNetPerHour; i++ {
			h.NewAgent(fmt.Sprintf("2001:db8:0:%x::%x", n, i+1)).StartWith(make([]byte, 3))
		}
	}
	if r := h.NewAgent("192.0.2.99").StartWith(mustKey(t)); r.Status != http.StatusCreated {
		t.Fatalf("honest start refused: %d %s", r.Status, r.Body)
	}
	// The /48 they came from is limited as a whole; another /48 is not.
	if r := h.NewAgent("2001:db8:0:ffff::1").StartWith(mustKey(t)); r.Status != http.StatusTooManyRequests {
		t.Fatalf("the flooding /48: %d", r.Status)
	}
	if r := h.NewAgent("2001:db8:1:0::1").StartWith(mustKey(t)); r.Status != http.StatusCreated {
		t.Fatalf("another /48: %d", r.Status)
	}
}

// R2: the global start count takes well-formed starts only, alerts once
// and slows, never refuses.
func TestR2GlobalStartLimitAlertsAndSlows(t *testing.T) {
	var slowed atomic.Int64
	l := enroll.DefaultLimits
	l.StartsGlobal = 5
	h := cptest.New(t, withLimits(l, &slowed))
	for i := 0; i < 20; i++ {
		h.NewAgent(fmt.Sprintf("198.51.100.%d", i+1)).StartWith(make([]byte, 3))
	}
	if n := auditCount(t, h, audit.EnrollmentStartFlood); n != 0 || slowed.Load() != 0 {
		t.Fatalf("malformed starts counted globally: %d alerts, %d slowdowns", n, slowed.Load())
	}
	for i := 0; i < 8; i++ {
		if r := h.NewAgent(fmt.Sprintf("203.0.113.%d", i+1)).StartWith(mustKey(t)); r.Status != http.StatusCreated {
			t.Fatalf("start %d refused: %d %s", i+1, r.Status, r.Body)
		}
	}
	if n := auditCount(t, h, audit.EnrollmentStartFlood); n != 1 {
		t.Fatalf("%d flood alerts", n)
	}
	if slowed.Load() == 0 {
		t.Fatal("no slowdown past the global count")
	}
}

// R4: a WebSocket upgrade on a cookie route needs the exact Origin, even as
// a GET and without Fetch Metadata.
func TestR4UpgradeNeedsOrigin(t *testing.T) {
	h := cptest.New(t)
	b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	upgrade := http.Header{"Upgrade": {"websocket"}, "Connection": {"Upgrade"}}
	for name, origin := range map[string][]string{"none": nil, "app origin": {cptest.AppOrigin}, "null": {"null"}} {
		hdr := upgrade.Clone()
		if origin != nil {
			hdr["Origin"] = origin
		}
		if r := b.DoHeader(http.MethodGet, "/v1/me", nil, hdr); r.Status != http.StatusForbidden || r.Error() != "forbidden_origin" {
			t.Errorf("%s: %d %s", name, r.Status, r.Body)
		}
	}
	if r := b.DoHeader(http.MethodGet, "/v1/me", nil, http.Header{"Connection": {"keep-alive, Upgrade"}}); r.Status != http.StatusForbidden {
		t.Errorf("Connection: Upgrade without Origin: %d", r.Status)
	}
	hdr := upgrade.Clone()
	hdr.Set("Origin", cptest.Origin)
	if r := b.DoHeader(http.MethodGet, "/v1/me", nil, hdr); r.Status != http.StatusOK {
		t.Errorf("with the dashboard Origin: %d", r.Status)
	}
}

// R6: X-Real-IP is ignored unless the operator trusts the proxy.
func TestProxyHeaderIgnoredByDefault(t *testing.T) {
	h := cptest.New(t, func(s *cptest.Setup) { s.Config.TrustProxyHeaders = false })
	for i := 0; i < enroll.StartsPerNetPerHour; i++ {
		h.NewAgent(fmt.Sprintf("198.51.100.%d", i+1)).StartWith(make([]byte, 3))
	}
	if r := h.NewAgent("203.0.113.50").StartWith(mustKey(t)); r.Status != http.StatusTooManyRequests {
		t.Fatalf("a forged X-Real-IP escaped the per-address limit: %d", r.Status)
	}
}

// R6: the hint grammar at start (the wire contract's hints).
func TestHintGrammar(t *testing.T) {
	h := cptest.New(t)
	for i, hints := range []map[string]string{
		{"hostname": "box\x1b[2J"}, {"hostname": strings.Repeat("a", 65)}, {"os": "linux\n"}, {"os": "Linux"},
		{"agent_version": "1 0"}, {"platform": "linux"}, {"hostname": ""},
	} {
		r := h.NewAgent(fmt.Sprintf("192.0.2.%d", 150+i)).Post("/v1/enrollments", map[string]any{
			"device_pub": protocol.EncodeBase64URL(mustKey(t)), "hints": hints,
		})
		if r.Status != http.StatusBadRequest {
			t.Errorf("hints %q: %d", hints, r.Status)
		}
	}
}

// R6: aliases a user types are validated strictly (the contract's label).
func TestAliasRule(t *testing.T) {
	h := cptest.New(t)
	b, tenant, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	s := h.NewAgent("192.0.2.160").Start()
	for _, alias := range []string{"a#b", "bell\x07", strings.Repeat("x", 65), "", "rtl\u202e", "c1\u0085", "zw\u200b"} {
		if r := b.Approve(s.UserCode, tenant, map[string]string{"alias": alias}); r.Status != http.StatusBadRequest || r.Error() != "bad_request" {
			t.Errorf("alias %q: %d %s", alias, r.Status, r.Body)
		}
	}
	if r := b.Approve(s.UserCode, tenant, map[string]string{"alias": "Büro-Rechner"}); r.Status != http.StatusNoContent {
		t.Fatalf("UTF-8 alias: %d %s", r.Status, r.Body)
	}
}

// R6: confirm re-checks that the machine being replaced is still active in
// the tenant; and the agent is shown the alias the machine keeps.
func TestReplacementRecheckedAtConfirm(t *testing.T) {
	h := cptest.New(t)
	b, tenant, user := signedIn(t, h, "idp", cptest.Alice.Subject)
	first := cptest.Enroll(t, b, h.NewAgent("192.0.2.170"), map[string]string{"alias": "nas"})
	a := h.NewAgent("192.0.2.171")
	s := a.Start()
	if r := b.Approve(s.UserCode, tenant, map[string]string{"replaces_machine_id": first.MachineID, "alias": "other"}); r.Status != http.StatusNoContent {
		t.Fatalf("approve: %d %s", r.Status, r.Body)
	}
	ex := a.Approved(s.DeviceCode)
	var alias string
	if err := h.Core.DB.SQL().QueryRow(`SELECT alias FROM enrollments WHERE id = ?`, s.EnrollmentID).Scan(&alias); err != nil ||
		ex.ReplacesMachineID != first.MachineID || alias != "nas" {
		t.Fatalf("replacement recorded alias %q (%v), exchange %+v", alias, err, ex)
	}
	if _, err := h.Core.DB.SQL().Exec(`UPDATE machines SET status = 'revoked' WHERE id = ?`, first.MachineID); err != nil {
		t.Fatal(err)
	}
	sig := cptest.SignConfirm(t, a.Priv, s, a.Pub, protocol.DecisionAccept, tenant, user)
	if r := a.Confirm(s.DeviceCode, protocol.DecisionAccept, sig); r.Status != http.StatusConflict {
		t.Fatalf("confirm onto a removed machine: %d %s", r.Status, r.Body)
	}
	if known, _ := h.Core.DB.KeyEverRecorded(context.Background(), a.Pub); known {
		t.Fatal("the new key was recorded")
	}
}

// The approval page sees the start network, not the address.
func TestLookupShowsTheNetwork(t *testing.T) {
	h := cptest.New(t)
	b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	for ip, want := range map[string]string{"192.0.2.201": "192.0.2.0/24", "2001:db8:5:6::7": "2001:db8:5::/48"} {
		s := h.NewAgent(ip).Start()
		lk := cptest.Body[wire.EnrollmentLookupResponse](t, b.Lookup(s.UserCode), "enrollment.lookup.response")
		if lk.StartNetwork != want {
			t.Errorf("%s: %q", ip, lk.StartNetwork)
		}
	}
}
