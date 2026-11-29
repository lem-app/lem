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
	"net/http"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const firefoxLinux = "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0"

// signInAs signs sub in at issuer with a User-Agent on the callback, as a
// browser sends it.
func signInAs(t *testing.T, h *cptest.Harness, issuer, sub, ua string) *cptest.Browser {
	t.Helper()
	b := h.NewBrowser()
	cb := b.Authorize(b.StartLogin(issuer, ""), sub)
	if resp := b.DoHeader(http.MethodGet, cb, nil, http.Header{"User-Agent": {ua}}); resp.Status != http.StatusFound {
		t.Fatalf("sign-in: %d %s", resp.Status, resp.Body)
	}
	return b
}

func sessionsOf(t *testing.T, b *cptest.Browser) (wire.SessionListResponse, []byte) {
	t.Helper()
	resp := b.Do(http.MethodGet, "/v1/sessions", nil)
	return cptest.Body[wire.SessionListResponse](t, resp, "session.list.response"), resp.Body
}

// The list of recent sign-ins (ADR-0007 §3.4): the user's live sessions
// only, by the public sd_ discriminator (never the sid permits carry), with
// "this session" marked, the sign-in's network and a browser summary.
func TestSessionList(t *testing.T) {
	h := cptest.New(t)
	a1 := signInAs(t, h, "idp", cptest.Alice.Subject, firefoxLinux)
	h.Clock.Advance(time.Minute)
	a2 := signInAs(t, h, "idp", cptest.Alice.Subject, "curl/8.0")
	bob := signInAs(t, h, "idp", cptest.Bob.Subject, firefoxLinux)
	gone := signInAs(t, h, "idp", cptest.Alice.Subject, firefoxLinux)
	if r := gone.Do(http.MethodPost, "/auth/logout", nil); r.Status != http.StatusNoContent {
		t.Fatalf("logout: %d", r.Status)
	}

	list, raw := sessionsOf(t, a1)
	if list.Provider != "IdP" || len(list.Sessions) != 2 {
		t.Fatalf("SECURE: Alice's list %+v (want her two live sessions only)", list)
	}
	// Newest first; this session marked; its network and browser.
	newest, mine := list.Sessions[0], list.Sessions[1]
	if newest.Current || !mine.Current || newest.SessionID != meOf(t, a2).SessionID || mine.SessionID != meOf(t, a1).SessionID {
		t.Fatalf("list %+v", list.Sessions)
	}
	if mine.Agent != "Firefox on Linux" || mine.Network != "127.0.0.0/24" || newest.Agent != "" ||
		mine.SignedInAt != h.Clock.Now().Add(-time.Minute).UnixMilli() {
		t.Fatalf("details %+v", list.Sessions)
	}
	// No sid in the answer, nor any part of a cookie.
	for _, b := range []*cptest.Browser{a1, a2, bob} {
		sid := b.Principal().Session.SID
		if bytes.Contains(raw, []byte(sid)) {
			t.Fatal("SECURE: the session list carries a sid")
		}
		if bytes.Contains(raw, []byte(b.Jar[auth.SessionCookie])) {
			t.Fatal("SECURE: the session list carries a cookie")
		}
	}
	if l, _ := sessionsOf(t, bob); len(l.Sessions) != 1 || !l.Sessions[0].Current {
		t.Fatalf("SECURE: Bob's list %+v", l)
	}
	if r := h.NewBrowser().Do(http.MethodGet, "/v1/sessions", nil); r.Error() != "unauthenticated" {
		t.Fatalf("signed out: %d", r.Status)
	}
	// Read-only: a POST is not routed.
	if r := a1.Do(http.MethodPost, "/v1/sessions", nil); r.Status != http.StatusNotFound && r.Status != http.StatusMethodNotAllowed {
		t.Fatalf("POST /v1/sessions: %d", r.Status)
	}
}

// S-01 (the HTTP side; internal/cp/live has the connections): logout-all
// revokes every session of the user, needs the exact Origin and an empty
// body, sends no Set-Cookie, and leaves another user's sessions alone.
func TestS01LogoutAllChecks(t *testing.T) {
	h := cptest.New(t)
	a1, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	a2, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	ag, _, _ := signedIn(t, h, "gh", cptest.AliceGH.Login) // another account, same person
	bob, _, _ := signedIn(t, h, "idp", cptest.Bob.Subject)
	for name, hdr := range map[string]http.Header{
		"no Origin":    {},
		"app origin":   {"Origin": {cptest.AppOrigin}},
		"cross-site":   {"Origin": {cptest.Origin}, "Sec-Fetch-Site": {"cross-site"}},
		"foreign site": {"Origin": {"https://evil.test"}},
	} {
		if r := a1.DoHeader(http.MethodPost, "/auth/logout-all", nil, hdr); r.Status != http.StatusForbidden {
			t.Fatalf("SECURE: %s: %d %s", name, r.Status, r.Body)
		}
	}
	if r := a1.Do(http.MethodPost, "/auth/logout-all", map[string]string{}); r.Status != http.StatusBadRequest {
		t.Fatalf("a body: %d %s", r.Status, r.Body)
	}
	if st, _, _ := a2.Me(); st != http.StatusOK {
		t.Fatal("SECURE: a refused logout-all revoked a session")
	}
	r := a1.Do(http.MethodPost, "/auth/logout-all", nil)
	if r.Status != http.StatusNoContent || r.Header.Get("Set-Cookie") != "" {
		t.Fatalf("logout-all: %d %q", r.Status, r.Header.Get("Set-Cookie"))
	}
	for name, b := range map[string]*cptest.Browser{"this session": a1, "her other session": a2} {
		if st, _, _ := b.Me(); st != http.StatusUnauthorized {
			t.Fatalf("SECURE: %s survived logout-all: %d", name, st)
		}
	}
	for name, b := range map[string]*cptest.Browser{"Bob": bob, "her GitHub account": ag} {
		if st, _, _ := b.Me(); st != http.StatusOK {
			t.Fatalf("SECURE: logout-all ended %s's session: %d", name, st)
		}
	}
	evs, _ := h.Core.DB.AuditEvents(context.Background(), audit.SessionRevoked)
	if len(evs) != 2 || evs[0].Reason != "sign_out_everywhere" {
		t.Fatalf("audit %+v", evs)
	}
	// Signed out, it is unauthenticated (and a second one changes nothing).
	if r := a1.Do(http.MethodPost, "/auth/logout-all", nil); r.Error() != "unauthenticated" {
		t.Fatalf("again: %d %s", r.Status, r.Body)
	}
}

// B-01: an approval and a replacement each raise the banner on another live
// session of the owner (me.response's notices), with the network the
// approval came from; another tenant sees nothing; after 14 days it is gone.
func TestB01MachineNotices(t *testing.T) {
	h := cptest.New(t)
	approver, tenant, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	other, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	bob, _, _ := signedIn(t, h, "idp", cptest.Bob.Subject)
	if n := meOf(t, other).Notices; len(n) != 0 {
		t.Fatalf("notices before anything: %+v", n)
	}
	// The approval comes from 198.51.100.7 (the harness trusts X-Real-IP).
	agent := h.NewAgent("192.0.2.80")
	s := agent.Start()
	eid := cptest.Body[wire.EnrollmentLookupResponse](t, approver.Lookup(s.UserCode), "enrollment.lookup.response").EnrollmentID
	resp := approver.DoHeader(http.MethodPost, "/v1/enrollments/approve", map[string]string{
		"user_code": s.UserCode, "tenant_id": tenant, "enrollment_id": eid, "alias": "laptop",
	}, http.Header{"Origin": {cptest.Origin}, "X-Real-IP": {"198.51.100.7"}})
	if resp.Status != http.StatusNoContent {
		t.Fatalf("approve: %d %s", resp.Status, resp.Body)
	}
	// Approved but not yet confirmed: no machine, no notice.
	if n := meOf(t, other).Notices; len(n) != 0 {
		t.Fatalf("a notice before the machine exists: %+v", n)
	}
	ex := agent.Approved(s.DeviceCode)
	sig := cptest.SignConfirm(t, agent.Priv, s, agent.Pub, protocol.DecisionAccept, ex.Tenant.ID, ex.OwnerUserID)
	m := cptest.Body[wire.EnrollmentConfirmResponse](t, agent.Confirm(s.DeviceCode, protocol.DecisionAccept, sig), "enrollment.confirm.response")
	n := meOf(t, other).Notices
	if len(n) != 1 || n[0].Kind != "added" || n[0].MachineID != m.MachineID || n[0].Alias != "laptop" ||
		n[0].Network != "198.51.100.0/24" || n[0].At != h.Clock.Now().UnixMilli() {
		t.Fatalf("SECURE: no banner for the added machine on another session: %+v", n)
	}
	// A replacement of that machine.
	h.Clock.Advance(time.Hour)
	approver.StepUp(cptest.Alice.Subject)
	cptest.Enroll(t, approver, h.NewAgent("192.0.2.81"), map[string]string{"replaces_machine_id": m.MachineID})
	n = meOf(t, other).Notices
	if len(n) != 2 || n[0].Kind != "rekeyed" || n[0].MachineID != m.MachineID || n[0].Alias != "laptop" || n[1].Kind != "added" {
		t.Fatalf("SECURE: no banner for the re-keyed machine on another session: %+v", n)
	}
	if n := meOf(t, bob).Notices; len(n) != 0 {
		t.Fatalf("SECURE: another tenant sees the notices: %+v", n)
	}
	// Fourteen days after the replacement, both are gone (seen from a new
	// session: the old ones have expired by then).
	h.Clock.Advance(auth.NoticeWindow + time.Second)
	later, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	if n := meOf(t, later).Notices; len(n) != 0 {
		t.Fatalf("notices after 14 days: %+v", n)
	}
}
