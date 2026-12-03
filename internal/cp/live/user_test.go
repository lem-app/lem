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

package live_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// A connection request names the user the page was built for. A page
// built for Alice, left open after the browser's session became Bob's
// (signed in in another tab), sends Bob's cookie: it is refused, 403
// user_mismatch, before the machine is looked up. No permit, TURN
// credential or connection is made, nothing reaches Bob's host, and the
// refusal is the same whether the machine is Bob's or does not exist. The
// request naming the session's own user is served as before; one naming
// no user is a bad request.
func TestConnectionForAnotherUserRefused(t *testing.T) {
	w := setup(t, withTURN)
	_, _, alice := w.b.Me()
	bobB := w.h.NewBrowser()
	bobB.Login("idp", cptest.Bob.Subject)
	_, _, bob := bobB.Me()
	bm := cptest.EnrollMachine(t, bobB, w.h.NewEngine("192.0.2.11"))
	bctl := bm.Connect(t, w.h)
	bm.Snapshot(t, bctl, 1, cptest.Terminal(trm))
	if alice == "" || bob == "" || alice == bob {
		t.Fatalf("users %q %q", alice, bob)
	}
	hub := w.h.Core.Hub
	ghost := "m_01NOSUCHMACHINE0000000000"

	// The order: "no machine" and "Alice's machine" under Bob's session
	// pin the check before Authorize, which would answer them not_found;
	// "Bob's machine" pins it before anything is minted (201 otherwise).
	for name, c := range map[string]struct {
		as      *cptest.Browser
		user    string
		machine string
	}{
		"Bob's session, Alice's page, Bob's machine":   {bobB, alice, bm.ID},
		"Bob's session, Alice's page, Alice's machine": {bobB, alice, w.m.ID},
		"Bob's session, Alice's page, no machine":      {bobB, alice, ghost},
		"Alice's session, Bob's page, Alice's machine": {w.b, bob, w.m.ID},
		"Alice's session, Bob's page, Bob's machine":   {w.b, bob, bm.ID},
	} {
		before := hub.Conns()
		r := c.as.ConnectionsFor(c.user, c.machine, trm, "auto")
		if r.Status != http.StatusForbidden || r.Error() != "user_mismatch" {
			t.Fatalf("SECURE: %s: %d %s", name, r.Status, r.Body)
		}
		// The bare problem (its schema is closed): no permit, no TURN
		// credential, no host key.
		if _, err := wire.Decode(wire.ChanHTTP, "problem", r.Body); err != nil {
			t.Fatalf("SECURE: %s: the refusal says more than user_mismatch: %v %s", name, err, r.Body)
		}
		for _, s := range []string{"turn:", bm.ID, w.m.ID, protocol.EncodeBase64URL(bm.A.Pub), protocol.EncodeBase64URL(w.m.A.Pub)} {
			if bytes.Contains(r.Body, []byte(s)) {
				t.Fatalf("SECURE: %s: the refusal carries %q: %s", name, s, r.Body)
			}
		}
		if n := hub.Conns(); n != before {
			t.Fatalf("SECURE: %s: a connection was recorded (%d, was %d)", name, n, before)
		}
	}
	// Nothing of a refused request reached either host.
	bctl.Quiet(300 * time.Millisecond)
	w.ctl.Quiet(10 * time.Millisecond)

	// No user named: the schema's bad request, and nothing made.
	before := hub.Conns()
	nobody := bobB.Do(http.MethodPost, "/v1/connections", map[string]string{"machine_id": bm.ID, "resource": trm,
		"fp_b": protocol.EncodeBase64URL(make([]byte, 32)), "transport": "auto"})
	if nobody.Status != http.StatusBadRequest || nobody.Error() != "bad_request" || bytes.Contains(nobody.Body, []byte("turn:")) {
		t.Fatalf("SECURE: a request naming no user: %d %s", nobody.Status, nobody.Body)
	}
	if n := hub.Conns(); n != before {
		t.Fatalf("SECURE: a request naming no user recorded a connection (%d, was %d)", n, before)
	}

	// The session's own user: served, the permit for that user.
	for _, c := range []struct {
		as      *cptest.Browser
		user    string
		machine string
	}{{bobB, bob, bm.ID}, {w.b, alice, w.m.ID}} {
		r := c.as.ConnectionsFor(c.user, c.machine, trm, "auto")
		if r.Status != http.StatusCreated {
			t.Fatalf("%s's own request: %d %s", c.user, r.Status, r.Body)
		}
		cr := cptest.Body[wire.ConnectionCreateResponse](t, r, "connection.create.response")
		if sub := permitSub(t, cr.Permit); sub != c.user {
			t.Fatalf("%s's permit names %q", c.user, sub)
		}
	}
}

// permitSub is the sub claim of a permit (the signature is the engine's to
// check; the claims are what the CP put in).
func permitSub(t *testing.T, permit string) string {
	t.Helper()
	parts := strings.Split(permit, ".")
	if len(parts) != 3 {
		t.Fatalf("permit %q", permit)
	}
	payload, err := protocol.DecodeBase64URL(parts[1])
	if err != nil {
		t.Fatal(err)
	}
	var claims struct {
		Sub string `json:"sub"`
	}
	if err := json.Unmarshal(payload, &claims); err != nil {
		t.Fatal(err)
	}
	return claims.Sub
}
