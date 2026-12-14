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
	"net/http"
	"reflect"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/cp/workspace"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const userTerm = wsTerm

// The route exists only with an allowance.
func withRelayAllowance(s *cptest.Setup) {
	s.Config.TURN = config.TURN{URLs: []string{"turn:turn.lem.test:3478?transport=udp"},
		Secret: "turn-secret", TTL: time.Minute, Allowance: 50_000_000}
}

type boundRoute struct {
	method, path string
	body         any
	ok           int
}

// A page built for Alice, left open after the session became Bob's, must
// be refused before the handler runs: nothing of Bob's read or changed.
func TestCookieRoutesBoundToThePageUser(t *testing.T) {
	h := cptest.New(t, cptest.WithFastTiming, withRelayAllowance)
	_, aliceTenant, aliceID := signedIn(t, h, "idp", cptest.Alice.Subject)
	bob, _, bobID := signedIn(t, h, "idp", cptest.Bob.Subject)
	m := cptest.EnrollMachine(t, bob, h.NewEngine("192.0.2.21"))
	ctl := m.Connect(t, h)
	m.Snapshot(t, ctl, 1, cptest.Terminal(userTerm))
	if r := putWorkspace(wsClient{bob, bobID}, 0, split()); r.Status != http.StatusOK {
		t.Fatalf("Bob's workspace: %d %s", r.Status, r.Body)
	}
	bobMe := func() wire.MeResponse {
		return cptest.Body[wire.MeResponse](t, bob.Do(http.MethodGet, "/v1/me", nil), "me.response")
	}
	notices := bobMe().Notices
	if len(notices) == 0 {
		t.Fatal("precondition: Bob has a machine notice")
	}
	bobAlias := notices[0].Alias
	opDoc := []byte(`{"key":"k-user","kind":"terminal.create","target":{"kind":"machine","id":"` + m.ID + `"},"args":{"label":"x","cols":80,"rows":24}}`)

	routes := []boundRoute{
		{http.MethodGet, "/v1/machines", nil, http.StatusOK},
		{http.MethodGet, "/v1/machines/" + m.ID + "/resources", nil, http.StatusOK},
		{http.MethodGet, "/v1/workspace", nil, http.StatusOK},
		// The body names Bob, so that only the header can refuse it (the
		// handler's own body check would refuse one naming Alice).
		{http.MethodPut, "/v1/workspace", map[string]any{"user_id": bobID, "revision": 1, "state": workspace.Empty()}, http.StatusOK},
		{http.MethodGet, "/v1/sessions", nil, http.StatusOK},
		{http.MethodGet, "/v1/relay/usage", nil, http.StatusOK},
		{http.MethodPost, "/v1/notices/ack", map[string]any{"seq": notices[0].Seq}, http.StatusNoContent},
		{http.MethodPost, "/v1/connections", map[string]string{"user_id": bobID, "machine_id": m.ID, "resource": userTerm,
			"fp_b": protocol.EncodeBase64URL(make([]byte, 32)), "transport": "auto"}, http.StatusCreated},
		{http.MethodPost, "/v1/operations", map[string]string{"machine_id": m.ID, "request": protocol.EncodeBase64URL(opDoc)}, http.StatusAccepted},
		{http.MethodPost, "/v1/enrollments/lookup", map[string]string{"user_code": "BCDFGHJK"}, http.StatusNotFound},
		{http.MethodPost, "/v1/enrollments/approve", map[string]string{"user_code": "BCDFGHJK", "enrollment_id": "enr_x",
			"tenant_id": aliceTenant, "alias": "x"}, http.StatusNotFound},
		{http.MethodPost, "/v1/machines/" + m.ID + "/rename", map[string]string{"alias": "renamed by the page"}, http.StatusNoContent},
		// Last: these end what the others need.
		{http.MethodPost, "/v1/machines/" + m.ID + "/revoke", nil, http.StatusNoContent},
		{http.MethodPost, "/auth/logout-all", nil, http.StatusNoContent},
	}
	asAlice := *bob // Bob's cookie, a page built for Alice
	asAlice.As = aliceID
	noUser := *bob // Bob's cookie, a page older than the rule
	noUser.NoUser = true

	for _, rt := range routes {
		r := asAlice.Do(rt.method, rt.path, rt.body)
		if r.Status != http.StatusForbidden || r.Error() != "user_mismatch" {
			t.Errorf("%s %s from a page built for Alice, under Bob's session: %d %s", rt.method, rt.path, r.Status, r.Body)
			continue
		}
		if _, err := wire.Decode(wire.ChanHTTP, "problem", r.Body); err != nil {
			t.Fatalf("%s %s: the refusal says more than the problem: %s", rt.method, rt.path, r.Body)
		}
		if r := noUser.Do(rt.method, rt.path, rt.body); r.Status != http.StatusBadRequest || r.Error() != "bad_request" {
			t.Errorf("%s %s naming no user: %d %s", rt.method, rt.path, r.Status, r.Body)
		}
	}
	ctl.Quiet(300 * time.Millisecond)
	ml := cptest.Body[wire.MachineListResponse](t, bob.Do(http.MethodGet, "/v1/machines", nil), "machine.list.response")
	if len(ml.Machines) != 1 || ml.Machines[0].Status != "active" || ml.Machines[0].Alias != bobAlias {
		t.Fatalf("Bob's machines after the refusals (a rename refused too): %+v", ml.Machines)
	}
	if got := bobMe().Notices; !reflect.DeepEqual(got, notices) {
		t.Fatalf("Bob's notices after a refused acknowledgement: %+v, were %+v", got, notices)
	}
	if got := getWorkspace(t, wsClient{bob, bobID}); got.Revision != 1 || !reflect.DeepEqual(got.State, split()) {
		t.Fatalf("Bob's workspace after a refused write: %+v", got)
	}
	if st, _, _ := bob.Me(); st != http.StatusOK {
		t.Fatalf("Bob's session after a refused sign-out everywhere: %d", st)
	}

	// GET /v1/me alone is exempt: the page learns its user from it.
	if r := asAlice.Do(http.MethodGet, "/v1/me", nil); r.Status != http.StatusOK || !bytes.Contains(r.Body, []byte(bobID)) {
		t.Fatalf("GET /v1/me from a page built for Alice: %d %s", r.Status, r.Body)
	}

	for _, rt := range routes {
		if r := bob.Do(rt.method, rt.path, rt.body); r.Status != rt.ok {
			t.Fatalf("%s %s from Bob's own page: %d %s, want %d", rt.method, rt.path, r.Status, r.Body, rt.ok)
		}
	}
}

// A refused upgrade's status is hidden from the page, so the socket is
// closed with 4003 (another user) or 4002 (none) instead; it must take none
// of the session's SocketsPerSession places.
func TestSignalingBoundToThePageUser(t *testing.T) {
	h := cptest.New(t, cptest.WithFastTiming)
	_, _, aliceID := signedIn(t, h, "idp", cptest.Alice.Subject)
	bob, _, bobID := signedIn(t, h, "idp", cptest.Bob.Subject)
	// Bob's own page holds all but one of his places while the refused
	// upgrades are made.
	var held []*cptest.Socket
	for i := 0; i < live.SocketsPerSession-1; i++ {
		held = append(held, bob.Signal())
	}
	for name, c := range map[string]struct {
		path string
		code int
	}{
		"Alice's":       {"/v1/signaling?user=" + aliceID, wire.SignalingUserMismatch},
		"none":          {"/v1/signaling?user=", wire.SignalingProtocol},
		"two":           {"/v1/signaling?user=" + bobID + "&user=" + bobID, wire.SignalingProtocol},
		"in the header": {"/v1/signaling", wire.SignalingProtocol},
	} {
		b := *bob
		b.NoUser = true // the path says it all
		hdr := http.Header{"Origin": {cptest.Origin}}
		if name == "in the header" {
			hdr.Set(cptest.UserHeader, bobID)
		}
		s, resp, err := b.DialSignalPath(c.path, hdr)
		if err != nil {
			t.Fatalf("%s: dial: %v %v", name, err, resp)
		}
		if code := s.CloseCode(2 * time.Second); code != c.code {
			t.Fatalf("signaling naming %s user under Bob's session: close %d, want %d", name, code, c.code)
		}
	}
	held = append(held, bob.Signal())
	for i, s := range held {
		if code := s.CloseCode(300 * time.Millisecond); code != 0 {
			t.Fatalf("Bob's own signaling socket %d closed with %d", i, code)
		}
	}
	if _, resp, err := bob.DialSignal(http.Header{"Origin": {cptest.Origin}}); err == nil || resp == nil || resp.StatusCode != http.StatusTooManyRequests {
		code := 0
		if resp != nil {
			code = resp.StatusCode
		}
		t.Fatalf("a socket past Bob's %d: %v %d, want 429", live.SocketsPerSession, err, code)
	}
}
