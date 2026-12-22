// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package server_test

import (
	"bytes"
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/enroll"
	"github.com/lem-app/lem/internal/cp/oidctest"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol/wire"
)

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

func TestUnknownAPIPathUpgradesNothingAndAuditsNothing(t *testing.T) {
	h := cptest.New(t)
	audit := func() int {
		var n int
		if err := h.Core.DB.SQL().QueryRow(`SELECT count(*) FROM audit_events`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	before := audit()

	u := "ws" + strings.TrimPrefix(h.CP.URL, "http") + "/v1/nope"
	ws, resp, err := websocket.DefaultDialer.Dial(u, http.Header{"Host": {cptest.Host}, "X-Real-IP": {"192.0.2.181"}})
	if err == nil {
		_ = ws.Close()
		t.Fatal("an unknown path upgraded")
	}
	if resp == nil || resp.StatusCode != http.StatusNotFound {
		t.Fatalf("handshake: %v %+v", err, resp)
	}
	_ = resp.Body.Close()
	if n := audit(); n != before {
		t.Fatalf("audit rows %d, were %d", n, before)
	}
}

// The account a machine is told it joined is the one the service shows everywhere else, also
// when the identity provider gave neither email nor name.
func TestAccountWithoutEmail(t *testing.T) {
	h := cptest.New(t)
	h.IdP.Set(func(s *oidctest.Settings) {
		s.Mutate = func(_, c map[string]any) { delete(c, "email"); delete(c, "name") }
	})
	b, tenant, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	if c := cptest.Enroll(t, b, h.NewEngine("192.0.2.180")); c.Account != "Unnamed account" {
		t.Fatalf("account %q", c.Account)
	}
	me := cptest.Body[wire.MeResponse](t, b.Do(http.MethodGet, "/v1/me", nil), "me.response")
	if me.User.Email != "" || me.Tenant.ID != tenant {
		t.Fatalf("me %+v", me)
	}
}

func TestMeAnswersAndSessionRouteIsGone(t *testing.T) {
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

// session_id binds a pending logout: stable across step-up, never the SID permits
// carry, and no use for looking a session up or authenticating.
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
	forged := h.NewBrowser()
	forged.Jar["__Host-lem_session"] = first
	if r := forged.Do(http.MethodGet, "/v1/me", nil); r.Status != http.StatusUnauthorized {
		t.Fatalf("session_id as a cookie: %d", r.Status)
	}
}

// A late logout for an old session must not end a newer sign-in in the same
// browser.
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
	// No Set-Cookie: a newer sign-in in the browser meanwhile would keep its cookie.
	if r := b.Do(http.MethodPost, "/auth/logout?session="+second, nil); r.Status != http.StatusNoContent ||
		len(r.Header.Values("Set-Cookie")) != 0 {
		t.Fatalf("a logout for the current session: %d %s %v", r.Status, r.Body, r.Header.Values("Set-Cookie"))
	}
	if st, _, _ := b.Me(); st != http.StatusUnauthorized {
		t.Fatalf("still signed in: %d", st)
	}
	// Idempotent: succeeds when already signed out.
	if r := b.Do(http.MethodPost, "/auth/logout?session="+second, nil); r.Status != http.StatusNoContent {
		t.Fatalf("again: %d %s", r.Status, r.Body)
	}
}

func TestPruneEnrollments(t *testing.T) {
	h := cptest.New(t)
	b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	cptest.Enroll(t, b, h.NewEngine("192.0.2.183"))
	h.NewEngine("192.0.2.184").StartShown()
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
