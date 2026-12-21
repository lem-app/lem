// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/devicetest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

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

func TestGlobalStartLockoutFromManyNets(t *testing.T) {
	h := cptest.New(t)
	for n := 0; n < enroll.StartsGlobalPerHour/enroll.StartsPerNetPerHour; n++ {
		for i := 0; i < enroll.StartsPerNetPerHour; i++ {
			h.NewEngine(fmt.Sprintf("2001:db8:0:%x::%x", n, i+1)).StartKey(make([]byte, 3))
		}
	}
	if r := h.NewEngine("192.0.2.99").StartKey(mustKey(t)); r.Status != http.StatusCreated {
		t.Fatalf("honest start refused: %d %s", r.Status, r.Body)
	}
	if r := h.NewEngine("2001:db8:0:ffff::1").StartKey(mustKey(t)); r.Status != http.StatusTooManyRequests {
		t.Fatalf("the flooding /48: %d", r.Status)
	}
	if r := h.NewEngine("2001:db8:1:0::1").StartKey(mustKey(t)); r.Status != http.StatusCreated {
		t.Fatalf("another /48: %d", r.Status)
	}
}

func TestGlobalStartLimitAlertsAndSlows(t *testing.T) {
	var slowed atomic.Int64
	l := enroll.DefaultLimits
	l.StartsGlobal = 5
	h := cptest.New(t, withLimits(l, &slowed))
	for i := 0; i < 20; i++ {
		h.NewEngine(fmt.Sprintf("198.51.100.%d", i+1)).StartKey(make([]byte, 3))
	}
	if n := auditCount(t, h, audit.EnrollmentStartFlood); n != 0 || slowed.Load() != 0 {
		t.Fatalf("malformed starts counted globally: %d alerts, %d slowdowns", n, slowed.Load())
	}
	for i := 0; i < 8; i++ {
		if r := h.NewEngine(fmt.Sprintf("203.0.113.%d", i+1)).StartKey(mustKey(t)); r.Status != http.StatusCreated {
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

func TestUpgradeNeedsOrigin(t *testing.T) {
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

func TestProxyHeaderIgnoredByDefault(t *testing.T) {
	h := cptest.New(t, func(s *cptest.Setup) { s.Config.TrustProxyHeaders = false })
	for i := 0; i < enroll.StartsPerNetPerHour; i++ {
		h.NewEngine(fmt.Sprintf("198.51.100.%d", i+1)).StartKey(make([]byte, 3))
	}
	if r := h.NewEngine("203.0.113.50").StartKey(mustKey(t)); r.Status != http.StatusTooManyRequests {
		t.Fatalf("a forged X-Real-IP escaped the per-address limit: %d", r.Status)
	}
}

func TestPlatformGrammar(t *testing.T) {
	h := cptest.New(t)
	for i, platform := range []map[string]string{
		{"os": "linux\n"}, {"os": "Linux"}, {"engine_version": "1 0"}, {"hostname": "box"},
	} {
		a := h.NewEngine(fmt.Sprintf("192.0.2.%d", 150+i))
		rid, secret := cptest.NewRID()
		body := a.StartBody(a.Ceremony(rid, secret, true), a.Pub)
		body["platform"] = platform
		if r := a.Post("/v1/enrollments", body); r.Status != http.StatusBadRequest {
			t.Errorf("platform %q: %d", platform, r.Status)
		}
	}
}

func TestAliasRule(t *testing.T) {
	h := cptest.New(t)
	b, tenant, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	c := h.NewEngine("192.0.2.160").StartShown()
	for _, alias := range []string{"a#b", "bell\x07", strings.Repeat("x", 65), "", "rtl\u202e", "c1\u0085", "zw\u200b"} {
		if r := b.ClaimAs(c.RID, tenant, alias); r.Status != http.StatusBadRequest || r.Error() != "bad_request" {
			t.Errorf("alias %q: %d %s", alias, r.Status, r.Body)
		}
	}
	if r := b.ClaimAs(c.RID, tenant, "Büro-Rechner"); r.Status != http.StatusOK {
		t.Fatalf("UTF-8 alias: %d %s", r.Status, r.Body)
	}
}

// The alias is the browser's choice; a second machine of one name gets a number, never a refusal.
func TestAliasNumbered(t *testing.T) {
	h := cptest.New(t)
	b, tenant, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	for i, want := range []string{"box", "box 2", "box 3"} {
		c := h.NewEngine(fmt.Sprintf("192.0.2.%d", 170+i)).StartShown()
		cl := cptest.Body[wire.LinkClaimResponse](t, b.ClaimAs(c.RID, tenant, "box"), "link.claim.response")
		if r := b.ReplyEnrol(c, devicetest.New(), protocol.LinkEnrol{MachineID: cl.MachineID, KeyVersion: 1, Owner: b.Principal().User.ID, Tenant: tenant}); r.Status != http.StatusNoContent {
			t.Fatalf("reply: %d", r.Status)
		}
		if _, r := c.Finish(t); r.Status != http.StatusOK || cl.Alias != want {
			t.Fatalf("machine %d: %q (%d), want %q", i+1, cl.Alias, r.Status, want)
		}
	}
}
