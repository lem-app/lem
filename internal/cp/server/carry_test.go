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

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/enroll"
	"github.com/lem-app/lem/internal/cp/oidctest"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Unknown API paths, and known ones with another method, answer with the
// problem body (review control-live 1, N4).
func TestUnknownAPIPathsGetTheProblemBody(t *testing.T) {
	h := cptest.New(t)
	b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	for _, c := range []struct{ method, path string }{
		{http.MethodGet, "/v1/nope"}, {http.MethodGet, "/auth/nope"}, {http.MethodGet, "/__lem/nope"},
		{http.MethodPost, "/v1/me"}, {http.MethodGet, "/v1/connections"},
	} {
		if r := b.Do(c.method, c.path, nil); r.Status != http.StatusNotFound || r.Error() != "not_found" {
			t.Errorf("%s %s: %d %s", c.method, c.path, r.Status, r.Body)
		}
	}
}

// An approver whose provider sent no email is shown without one, never with
// a placeholder (contract change: approver.email optional).
func TestApproverWithoutEmail(t *testing.T) {
	h := cptest.New(t)
	h.IdP.Set(func(s *oidctest.Settings) {
		s.Mutate = func(_, c map[string]any) { delete(c, "email"); delete(c, "name") }
	})
	b, tenant, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	a := h.NewEngine("192.0.2.180")
	s := a.Start()
	if r := b.Approve(s.UserCode, tenant, nil); r.Status != http.StatusNoContent {
		t.Fatalf("approve: %d %s", r.Status, r.Body)
	}
	h.Clock.Advance(enroll.PollInterval + time.Second)
	resp := a.Exchange(s.DeviceCode)
	ex := cptest.Body[wire.EnrollmentExchangeResponse](t, resp, "enrollment.exchange.response")
	if ex.Approver.Email != "" || ex.Approver.EmailVerified || bytes.Contains(resp.Body, []byte("(none)")) || ex.Approver.Name == "" {
		t.Fatalf("exchange %s", resp.Body)
	}
	me := cptest.Body[wire.MeResponse](t, b.Do(http.MethodGet, "/v1/me", nil), "me.response")
	if me.User.Email != "" || me.Tenant.ID != tenant {
		t.Fatalf("me %+v", me)
	}
}

// GET /v1/me answers with its contract body; GET /v1/session is gone
// (review control-live 1: me.response is the one "who is signed in").
func TestMe(t *testing.T) {
	h := cptest.New(t)
	b, tenant, user := signedIn(t, h, "idp", cptest.Alice.Subject)
	me := cptest.Body[wire.MeResponse](t, b.Do(http.MethodGet, "/v1/me", nil), "me.response")
	if me.User.ID != user || me.Tenant.ID != tenant || me.User.Email != cptest.Alice.Email || !me.StepUpFresh ||
		me.CPOrigin != cptest.Origin {
		t.Fatalf("me %+v", me)
	}
	if r := h.NewBrowser().Do(http.MethodGet, "/v1/me", nil); r.Error() != "unauthenticated" {
		t.Fatalf("signed out: %d %s", r.Status, r.Body)
	}
	if r := b.Do(http.MethodGet, "/v1/session", nil); r.Status != http.StatusNotFound {
		t.Fatalf("/v1/session: %d %s", r.Status, r.Body)
	}
}

// me.response's session_id (the dashboard's pending-logout binding) is
// stable for a session, step-up included, differs across sessions of the
// same user, is neither the SID permits carry nor in the cookie, and
// cannot be used to look a session up or to authenticate.
func TestMeSessionID(t *testing.T) {
	h := cptest.New(t)
	b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	id := func(br *cptest.Browser) string {
		return cptest.Body[wire.MeResponse](t, br.Do(http.MethodGet, "/v1/me", nil), "me.response").SessionID
	}
	first := id(b)
	if first == "" || id(b) != first {
		t.Fatalf("not stable: %q", first)
	}
	b.StepUp(cptest.Alice.Subject)
	if id(b) != first {
		t.Fatal("a step-up changed the session's id")
	}
	b2, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	if second := id(b2); second == "" || second == first {
		t.Fatalf("two sessions share %q", first)
	}
	sid := b.Principal().Session.SID
	for name, v := range b.Jar {
		if v == first || bytes.Contains([]byte(v), []byte(first)) {
			t.Fatalf("cookie %s carries the session id", name)
		}
	}
	if first == sid || bytes.Contains([]byte(first), []byte(sid)) {
		t.Fatal("session_id is the SID")
	}
	if _, err := h.Core.DB.LiveSessionBySID(context.Background(), first, time.Now()); err == nil {
		t.Fatal("a session was found by its session_id")
	}
	// As a cookie it authenticates nothing.
	forged := h.NewBrowser()
	forged.Jar["__Host-lem_session"] = first
	if r := forged.Do(http.MethodGet, "/v1/me", nil); r.Status != http.StatusUnauthorized {
		t.Fatalf("session_id as a cookie: %d", r.Status)
	}
}

// A logout bound to a session (?session=, me.response's session_id) ends
// the cookie's session only if it is that one: after a sign-in of the same
// user in the same browser, a late logout for the old session is refused
// and the new session lives (ADR-0003 §9.4).
func TestLogoutBoundToItsSession(t *testing.T) {
	h := cptest.New(t)
	b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	id := func() string {
		return cptest.Body[wire.MeResponse](t, b.Do(http.MethodGet, "/v1/me", nil), "me.response").SessionID
	}
	first := id()
	b.Login("idp", cptest.Alice.Subject)
	second := id()
	if second == first {
		t.Fatal("no new session")
	}
	if r := b.Do(http.MethodPost, "/auth/logout?session="+first, nil); r.Status != http.StatusConflict || r.Error() != "conflict" ||
		len(r.Header.Values("Set-Cookie")) != 0 {
		t.Fatalf("a logout for the old session: %d %s %v", r.Status, r.Body, r.Header.Values("Set-Cookie"))
	}
	if st, _, _ := b.Me(); st != http.StatusOK {
		t.Fatalf("the newer session was ended: %d", st)
	}
	for _, q := range []string{"?session=", "?session=nope", "?session=" + second + "&x=1", "?x=1"} {
		if r := b.Do(http.MethodPost, "/auth/logout"+q, nil); r.Status != http.StatusBadRequest {
			t.Errorf("%s: %d %s", q, r.Status, r.Body)
		}
	}
	if st, _, _ := b.Me(); st != http.StatusOK {
		t.Fatalf("a malformed logout ended the session: %d", st)
	}
	// The matching logout revokes, and sends no Set-Cookie: a newer
	// sign-in in the browser meanwhile would keep its cookie.
	if r := b.Do(http.MethodPost, "/auth/logout?session="+second, nil); r.Status != http.StatusNoContent ||
		len(r.Header.Values("Set-Cookie")) != 0 {
		t.Fatalf("a logout for the current session: %d %s %v", r.Status, r.Body, r.Header.Values("Set-Cookie"))
	}
	if st, _, _ := b.Me(); st != http.StatusUnauthorized {
		t.Fatalf("still signed in: %d", st)
	}
	// Signed out, a bound logout still succeeds: it is idempotent.
	if r := b.Do(http.MethodPost, "/auth/logout?session="+second, nil); r.Status != http.StatusNoContent {
		t.Fatalf("again: %d %s", r.Status, r.Body)
	}
}

// A replacement sends no alias; one that does is refused by the contract.
func TestReplacementTakesNoAlias(t *testing.T) {
	h := cptest.New(t)
	b, tenant, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	c := cptest.Enroll(t, b, h.NewEngine("192.0.2.181"), nil)
	s := h.NewEngine("192.0.2.182").Start()
	if r := b.Approve(s.UserCode, tenant, map[string]string{"replaces_machine_id": c.MachineID, "alias": "x"}); r.Error() != "bad_request" {
		t.Fatalf("alias with a replacement: %d %s", r.Status, r.Body)
	}
}

// Expired enrollments are pruned after the retention, except a machine's.
func TestPruneEnrollments(t *testing.T) {
	h := cptest.New(t)
	b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	cptest.Enroll(t, b, h.NewEngine("192.0.2.183"), nil)
	h.NewEngine("192.0.2.184").Start()
	ctx := context.Background()
	if n, err := h.Core.DB.PruneEnrollments(ctx, h.Clock.Now()); err != nil || n != 0 {
		t.Fatalf("pruned live rows: %d %v", n, err)
	}
	h.Clock.Advance(enroll.Lifetime + store.EnrollmentRetention + time.Second)
	if n, err := h.Core.DB.PruneEnrollments(ctx, h.Clock.Now()); err != nil || n != 1 {
		t.Fatalf("pruned %d %v", n, err)
	}
	var left int
	if err := h.Core.DB.SQL().QueryRow(`SELECT count(*) FROM enrollments`).Scan(&left); err != nil || left != 1 {
		t.Fatalf("%d left %v", left, err)
	}
}

// An unbound logout still clears the cookie, as before the binding.
func TestUnboundLogoutClearsTheCookie(t *testing.T) {
	h := cptest.New(t)
	b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	r := b.Do(http.MethodPost, "/auth/logout", nil)
	if r.Status != http.StatusNoContent || len(r.Header.Values("Set-Cookie")) != 1 {
		t.Fatalf("%d %v", r.Status, r.Header.Values("Set-Cookie"))
	}
}
