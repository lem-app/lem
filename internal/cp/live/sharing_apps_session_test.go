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
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func (w *sworld) mintApp(s wire.ShareView) wire.ConnectionCreateResponse {
	w.t.Helper()
	r := w.bob.GuestConnection(s.ID, w.m.ID, app1, "auto")
	if r.Status != http.StatusCreated {
		w.t.Fatalf("Bob's connection: %d %s", r.Status, r.Body)
	}
	return cptest.Body[wire.ConnectionCreateResponse](w.t, r, "connection.create.response")
}

func (w *sworld) openRefused(cr wire.ConnectionCreateResponse) {
	w.t.Helper()
	sig := w.bob.Signal()
	sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cr.CID})
	if e := cptest.Expect[wire.BrowserConnectionError](w.t, sig, wait); e.CID != cr.CID || e.Code != "rejected" {
		w.t.Fatalf("the open %+v", e)
	}
	for deadline := time.Now().Add(300 * time.Millisecond); ; {
		v := w.ctl.Recv(time.Until(deadline))
		if v == nil {
			return
		}
		if req, ok := v.(*wire.ConnectionRequest); ok {
			w.t.Fatalf("a guest permit minted for another engine session was sent: %+v", req)
		}
	}
}

// Without the binding the version-3 engine would be handed an app.open
// permit, which it admits without sharing apps' controls.
func TestGuestPermitOnlyToItsSession(t *testing.T) {
	parallel(t)
	w := appSetup(t, wire.VersionAppSharing, false)
	s := w.share(app1, use)
	cr := w.mintApp(s)
	w.reconnect(wire.VersionDiscovery)
	revocations(w.ctl, 200*time.Millisecond) // the app grant, revoked first
	w.openRefused(cr)

	w = appSetup(t, wire.VersionAppSharing, false)
	s = w.share(app1, use)
	cr = w.mintApp(s)
	w.reconnect(wire.VersionAppSharing)
	w.snap(item(s))
	w.openRefused(cr)
	sig := w.bob.Signal()
	w.guest(sig, s)
}

// Without it the app grant would be revoked only at the first snapshot,
// after the session was routable.
func TestBelowV4RevokesAppGrantsFirst(t *testing.T) {
	parallel(t)
	w := appSetup(t, wire.VersionAppSharing, false)
	s := w.give(w.bob, app1, use)
	ts := w.give(w.bob, trm, "terminal.viewer")
	w.snap(item(s), item(ts))
	w.reconnect(wire.VersionDiscovery)
	first := w.ctl.Recv(wait)
	if pr, ok := first.(*wire.PolicyRevoke); !ok || !slices.Equal(pr.Grants, []string{s.ID}) {
		t.Fatalf("the first message after hello_ack is %T %+v, want policy.revoke of the app grant", first, first)
	}
	w.snap(item(s), item(ts))
	if st := w.stored(s.ID); st.State != store.ShareEnded || st.EndReason != store.EndLostOnMachine {
		t.Fatalf("the app share %+v", st)
	}
	if st := w.stored(ts.ID); st.State != store.ShareActive {
		t.Fatalf("the terminal share %+v", st)
	}
	w4 := appSetup(t, wire.VersionAppSharing, false)
	a := w4.share(app1, use)
	w4.reconnect(wire.VersionAppSharing)
	if g, _ := revocations(w4.ctl, 300*time.Millisecond); slices.Contains(g, a.ID) {
		t.Fatalf("revoked at 4: %v", g)
	}
}

// Without guestStillAllowed's app branch the version-3 engine would be told
// to keep it.
func TestOpenedAppGuestEndsBelowV4(t *testing.T) {
	parallel(t)
	w := appSetup(t, wire.VersionAppSharing, false)
	s := w.share(app1, use)
	sig := w.bob.Signal()
	cr := w.guest(sig, s)
	w.offline()
	w.m.Discovery()
	ctl := w.m.Connect(t, w.h)
	w.ctl = ctl
	if cl := cptest.Expect[wire.ConnectionClosed](t, sig, wait); cl.CID != cr.CID || cl.Reason != "revoked" {
		t.Fatalf("Bob's app connection %+v", cl)
	}
	for deadline := time.Now().Add(300 * time.Millisecond); ; {
		v := ctl.Recv(time.Until(deadline))
		if v == nil {
			break
		}
		if le, ok := v.(*wire.LeaseExtend); ok && le.CID == cr.CID {
			t.Fatalf("the app guest's lease extended on a session at 3")
		}
	}
}

func TestEmailInvitationGivesAnApp(t *testing.T) {
	parallel(t)
	w := appSetup(t, wire.VersionAppSharing, false)
	sv, tok := w.invite(app1, use, cptest.Bob.Email)
	r, doc, _ := w.acceptWith(w.bob, tok, "", succeeded)
	act := shareOf(t, r)
	if act.State != "active" || doc.Target != (wire.Ref{Kind: "app", ID: app1}) || doc.Args.GrantID != sv.ID ||
		doc.Args.Role != use || doc.Args.Display != "" || doc.Args.Repin {
		t.Fatalf("the acceptance %+v, the grant %+v", act, doc)
	}
}

// The routes' checks are skipped, so only encodeGrant on the send path
// stops the app's grant.
func TestSendGrantEncodesAtTheSession(t *testing.T) {
	parallel(t)
	w := appSetup(t, wire.VersionDiscovery, false)
	sv, tok := w.invite(app1, use, "")
	w.accept(w.bob, tok)
	if err := w.h.Core.Hub.SendGrantSkippingChecks(t.Context(), w.alice.Principal(), w.stored(sv.ID)); err == nil {
		t.Fatalf("an app share.grant sent to a session at 3")
	}
	w.ctl.Quiet(200 * time.Millisecond)
	tv, ttok := w.invite(trm, "terminal.viewer", "")
	w.accept(w.bob, ttok)
	done := make(chan error, 1)
	p, ts := w.alice.Principal(), w.stored(tv.ID)
	go func() { done <- w.h.Core.Hub.SendGrantSkippingChecks(t.Context(), p, ts) }()
	if req := cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait); grantDoc(t, req).Target.ID != trm {
		t.Fatalf("the terminal's grant %+v", req)
	}
	<-done // unanswered: it times out
}

// Without it the CP would say not held while the engine holds.
func TestRepinKeepsALaterHold(t *testing.T) {
	parallel(t)
	w := appSetup(t, wire.VersionAppSharing, false)
	s := w.share(app1, use)
	held := item(s)
	held.Held = wire.HeldListenerChanged
	w.snap(held)
	done := make(chan *cptest.Response, 1)
	go func() { done <- w.alice.Do(http.MethodPost, "/v1/shares/"+s.ID+"/repin", nil) }()
	req := cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait)
	w.snap(held) // held again, reported before the answer
	w.answer(req, succeeded)
	r := <-done
	if r.Status != http.StatusOK {
		t.Fatalf("Continue sharing: %d %s", r.Status, r.Body)
	}
	if out := cptest.Body[wire.ShareResponse](t, r, "share.response").Share; out.Held != wire.HeldListenerChanged {
		t.Fatalf("the answer %+v", out)
	}
	if st := w.stored(s.ID); st.Held != store.HeldListenerChanged {
		t.Fatalf("stored %+v", st)
	}
	w.snap(item(s))
	if st := w.stored(s.ID); st.Held != "" {
		t.Fatalf("after the engine cleared it %+v", st)
	}
}

// Nothing says the app was deleted, so not resource_gone.
func TestDegradedEngineLosesAppShares(t *testing.T) {
	parallel(t)
	w := appSetup(t, wire.VersionAppSharing, false)
	s := w.share(app1, use)
	w.m.Degraded = "state_lost"
	w.reconnect(wire.VersionAppSharing)
	w.h.Clock.Advance(time.Minute) // past the grace of a grant just given
	w.apps = nil
	w.snap()
	if st := w.stored(s.ID); st.State != store.ShareEnded || st.EndReason != store.EndLostOnMachine {
		t.Fatalf("after a degraded snapshot %+v", st)
	}
}
