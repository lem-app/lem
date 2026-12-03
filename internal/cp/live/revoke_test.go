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
	"net/http"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func revokePath(id string) string { return "/v1/machines/" + id + "/revoke" }

// The owner removes a machine with a live connection (ADR-0002 §10, §11):
// the browser is told connection.closed revoked, the engine's session ends
// with 4010, its key is refused at authentication and at enrollment, the
// machine stays listed as revoked, nothing can be connected to it, the
// audit has the event, and a second revoke answers the same and changes
// nothing.
func TestMachineRevoke(t *testing.T) {
	w := setup(t)
	sig := w.b.Signal()
	establish(t, w, sig)
	if r := w.b.Do(http.MethodPost, revokePath(w.m.ID), nil); r.Status != http.StatusNoContent {
		t.Fatalf("revoke: %d %s", r.Status, r.Body)
	}
	if c := cptest.Expect[wire.ConnectionClosed](t, sig, wait); c.Reason != "revoked" {
		t.Fatalf("closed %+v", c)
	}
	if code := w.ctl.CloseCode(wait); code != wire.CloseRevoked {
		t.Fatalf("engine session closed with %d, want 4010", code)
	}
	// The key is refused from then on.
	s := w.h.DialControl(w.m.A.IP, true)
	ch := cptest.Expect[wire.AuthChallenge](t, s, wait)
	s.Send(w.m.AuthResponse(t, ch, w.m.A.Priv))
	if code := s.CloseCode(wait); code != wire.CloseRevoked {
		t.Fatalf("re-authentication with the revoked key: %d", code)
	}
	if r := w.m.A.StartWith(w.m.A.Pub); r.Status != http.StatusConflict {
		t.Fatalf("enrollment with the revoked key: %d %s", r.Status, r.Body)
	}
	ml := cptest.Body[wire.MachineListResponse](t, w.b.Do(http.MethodGet, "/v1/machines", nil), "machine.list.response")
	if len(ml.Machines) != 1 || ml.Machines[0].Status != "revoked" || ml.Machines[0].Online {
		t.Fatalf("machines after revoke %+v", ml.Machines)
	}
	if r := w.b.Connections(w.m.ID, trm, "auto"); r.Status != http.StatusNotFound {
		t.Fatalf("connection to a revoked machine: %d %s", r.Status, r.Body)
	}
	m, err := w.h.Core.DB.MachineByID(t.Context(), w.m.ID)
	if err != nil || m.Status != "revoked" || m.PolicyEpoch != 1 {
		t.Fatalf("stored %+v %v", m, err)
	}
	if n := audits(t, w, audit.MachineRevoked); n != 1 {
		t.Fatalf("%d machine.revoked events", n)
	}
	// Idempotent.
	if r := w.b.Do(http.MethodPost, revokePath(w.m.ID), nil); r.Status != http.StatusNoContent {
		t.Fatalf("second revoke: %d %s", r.Status, r.Body)
	}
	if m2, _ := w.h.Core.DB.MachineByID(t.Context(), w.m.ID); m2.PolicyEpoch != 1 || audits(t, w, audit.MachineRevoked) != 1 {
		t.Fatal("a second revoke changed the machine again")
	}
}

// Anyone but the owner gets the uniform not_found, byte for byte what a
// machine that does not exist gets, and the machine stays active.
func TestMachineRevokeByAnotherAccount(t *testing.T) {
	w := setup(t)
	bob := w.h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	theirs := bob.Do(http.MethodPost, revokePath(w.m.ID), nil)
	none := bob.Do(http.MethodPost, revokePath("m_01J00000000000000000000000"), nil)
	if theirs.Status != http.StatusNotFound || theirs.Status != none.Status || !bytes.Equal(theirs.Body, none.Body) {
		t.Fatalf("another account: %d %s; nonexistent: %d %s", theirs.Status, theirs.Body, none.Status, none.Body)
	}
	if m, _ := w.h.Core.DB.MachineByID(t.Context(), w.m.ID); m.Status != "active" {
		t.Fatal("another account revoked the machine")
	}
	w.ctl.Quiet(200 * time.Millisecond) // the engine's session is untouched
}

// The request needs the exact Origin and an empty body, and a live
// session only: no step-up (ADR-0007 §3.3, a change from ADR-0002 §11's
// ruling), so a session past the re-authentication window removes it.
func TestMachineRevokeChecks(t *testing.T) {
	w := setup(t)
	if r := w.b.DoHeader(http.MethodPost, revokePath(w.m.ID), nil, http.Header{}); r.Status != http.StatusForbidden || r.Error() != "forbidden_origin" {
		t.Fatalf("no Origin: %d %s", r.Status, r.Body)
	}
	if r := w.b.Do(http.MethodPost, revokePath(w.m.ID), map[string]string{"machine_id": w.m.ID}); r.Status != http.StatusBadRequest {
		t.Fatalf("a body: %d %s", r.Status, r.Body)
	}
	signedOut := w.h.NewBrowser()
	if r := signedOut.Do(http.MethodPost, revokePath(w.m.ID), nil); r.Status != http.StatusUnauthorized || r.Error() != "unauthenticated" {
		t.Fatalf("SECURE: no session: %d %s", r.Status, r.Body)
	}
	if m, _ := w.h.Core.DB.MachineByID(t.Context(), w.m.ID); m.Status != "active" {
		t.Fatal("SECURE: a refused request revoked the machine")
	}
	w.h.Clock.Advance(11 * time.Minute) // past the re-authentication window
	if r := w.b.Do(http.MethodPost, revokePath(w.m.ID), nil); r.Status != http.StatusNoContent {
		t.Fatalf("a live session past the window: %d %s", r.Status, r.Body)
	}
}
