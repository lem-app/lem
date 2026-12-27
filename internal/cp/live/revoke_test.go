// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"bytes"
	"net/http"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func revokePath(id string) string { return "/v1/machines/" + id + "/revoke" }

func TestMachineRevoke(t *testing.T) {
	parallel(t)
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
	s := w.h.DialControl(w.m.A.IP, true)
	ch := cptest.Expect[wire.AuthChallenge](t, s, wait)
	s.Send(w.m.AuthResponse(t, ch, w.m.A.Priv))
	if code := s.CloseCode(wait); code != wire.CloseRevoked {
		t.Fatalf("re-authentication with the revoked key: %d", code)
	}
	if r := w.m.A.StartKey(w.m.A.Pub); r.Status != http.StatusConflict {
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
	if r := w.b.Do(http.MethodPost, revokePath(w.m.ID), nil); r.Status != http.StatusNoContent {
		t.Fatalf("second revoke: %d %s", r.Status, r.Body)
	}
	if m2, _ := w.h.Core.DB.MachineByID(t.Context(), w.m.ID); m2.PolicyEpoch != 1 || audits(t, w, audit.MachineRevoked) != 1 {
		t.Fatal("a second revoke changed the machine again")
	}
}

// A machine whose engine is gone, perhaps for good: it is removed without being reached, and should it
// come back with its old key it is refused.
func TestMachineRevokeWhileOffline(t *testing.T) {
	parallel(t)
	w := setup(t)
	w.ctl.Close()
	eventually(t, "the machine to be offline", func() bool { return !w.h.Core.Hub.Online(w.m.ID) })
	if r := w.b.Do(http.MethodPost, revokePath(w.m.ID), nil); r.Status != http.StatusNoContent {
		t.Fatalf("revoke: %d %s", r.Status, r.Body)
	}
	ml := cptest.Body[wire.MachineListResponse](t, w.b.Do(http.MethodGet, "/v1/machines", nil), "machine.list.response")
	if len(ml.Machines) != 1 || ml.Machines[0].Status != "revoked" {
		t.Fatalf("machines after revoke %+v", ml.Machines)
	}
	s := w.h.DialControl(w.m.A.IP, true)
	ch := cptest.Expect[wire.AuthChallenge](t, s, wait)
	s.Send(w.m.AuthResponse(t, ch, w.m.A.Priv))
	if code := s.CloseCode(wait); code != wire.CloseRevoked {
		t.Fatalf("back with the removed key: closed with %d, want 4010", code)
	}
}

func TestMachineRevokeByAnotherAccount(t *testing.T) {
	parallel(t)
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

func TestMachineRevokeChecks(t *testing.T) {
	parallel(t)
	w := setup(t)
	if r := w.b.DoHeader(http.MethodPost, revokePath(w.m.ID), nil, http.Header{}); r.Status != http.StatusForbidden || r.Error() != "forbidden_origin" {
		t.Fatalf("no Origin: %d %s", r.Status, r.Body)
	}
	if r := w.b.Do(http.MethodPost, revokePath(w.m.ID), map[string]string{"machine_id": w.m.ID}); r.Status != http.StatusBadRequest {
		t.Fatalf("a body: %d %s", r.Status, r.Body)
	}
	signedOut := w.h.NewBrowser()
	if r := signedOut.Do(http.MethodPost, revokePath(w.m.ID), nil); r.Status != http.StatusUnauthorized || r.Error() != "unauthenticated" {
		t.Fatalf("no session: %d %s", r.Status, r.Body)
	}
	if m, _ := w.h.Core.DB.MachineByID(t.Context(), w.m.ID); m.Status != "active" {
		t.Fatal("a refused request revoked the machine")
	}
}

// A stolen cookie alone is a live session without a recent sign-in.
func TestMachineRevokeNeedsARecentSignIn(t *testing.T) {
	parallel(t)
	w := setup(t)
	w.h.Clock.Advance(auth.StepUpMaxAge + time.Second)
	if r := w.b.Do(http.MethodPost, revokePath(w.m.ID), nil); r.Status != http.StatusUnauthorized || r.Error() != "reauth_required" {
		t.Errorf("a live session past the window: %d %s, want 401 reauth_required", r.Status, r.Body)
	}
	if m, err := w.h.Core.DB.MachineByID(t.Context(), w.m.ID); err != nil || m.Status != "active" || audits(t, w, audit.MachineRevoked) != 0 {
		t.Fatalf("a stale session removed the machine: %+v %v", m, err)
	}
	w.ctl.Quiet(200 * time.Millisecond) // the engine's session is untouched
	w.b.StepUp(cptest.Alice.Subject)
	if r := w.b.Do(http.MethodPost, revokePath(w.m.ID), nil); r.Status != http.StatusNoContent {
		t.Fatalf("after the step-up: %d %s", r.Status, r.Body)
	}
	if n := audits(t, w, audit.MachineRevoked); n != 1 {
		t.Fatalf("%d machine.revoked events", n)
	}
}

// The next person at a borrowed browser, minutes after its owner signed in and answered Not now.
func TestMachineRevokeFromAnUntrustedBrowser(t *testing.T) {
	parallel(t)
	w := setup(t)
	if r := w.b.Do(http.MethodPost, "/v1/session/untrust", nil); r.Status != http.StatusNoContent {
		t.Fatalf("untrust: %d %s", r.Status, r.Body)
	}
	if r := w.b.Do(http.MethodPost, revokePath(w.m.ID), nil); r.Status != http.StatusUnauthorized || r.Error() != "reauth_required" {
		t.Errorf("before a step-up: %d %s, want 401 reauth_required", r.Status, r.Body)
	}
	if m, err := w.h.Core.DB.MachineByID(t.Context(), w.m.ID); err != nil || m.Status != "active" {
		t.Fatalf("an untrusted browser removed the machine: %+v %v", m, err)
	}
	w.b.StepUp(cptest.Alice.Subject)
	if r := w.b.Do(http.MethodPost, revokePath(w.m.ID), nil); r.Status != http.StatusNoContent {
		t.Fatalf("after a step-up: %d %s", r.Status, r.Body)
	}
}
