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
	"slices"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Sharing apps between Lem users (ADR-0013), the control plane's side,
// against a fake engine: the version gate (§3 F1, §10.1), the deployment's
// gate (§7.1), Can use, held and Continue sharing (§5.2), and the app's
// lifecycle on the machine.

const (
	app1 = "app_01JDX5Q0Z8K3M4N5P6R7S8T9A1"
	app2 = "app_01JDX5Q0Z8K3M4N5P6R7S8T9A2"
	app3 = "app_01JDX5Q0Z8K3M4N5P6R7S8T9A3"
	use  = "app.user"
)

// appSetup is sharingSetup for apps: Alice's machine reports app1 (port
// 5173) and app2 (8080) beside its terminals, its engine speaks control
// versions up to proto (2, 3 or 4), and apps can be shared on the
// deployment (its frames cross-site, cptest.WithAppSharing) unless
// appsOff (the harness's same-site frames: terminals only).
func appSetup(t *testing.T, proto int, appsOff bool, opts ...func(*cptest.Setup)) *sworld {
	t.Helper()
	gate := cptest.WithAppSharing
	if appsOff {
		gate = cptest.WithSharing
	}
	opts = append(append([]func(*cptest.Setup){cptest.WithFastTiming}, opts...), gate)
	h := cptest.New(t, opts...)
	w := &sworld{t: t, h: h, alice: h.NewBrowser(), bob: h.NewBrowser()}
	w.alice.Login("idp", cptest.Alice.Subject)
	w.bob.Login("idp", cptest.Bob.Subject)
	_, _, w.aliceID = w.alice.Me()
	_, _, w.bobID = w.bob.Me()
	w.m = cptest.EnrollMachine(t, w.alice, h.NewEngine("192.0.2.10"))
	w.apps = []wire.InventoryItem{cptest.App(app1, 5173), cptest.App(app2, 8080)}
	w.connect(proto)
	w.snap()
	return w
}

// connect connects the machine's engine speaking control versions up to
// proto; no snapshot is sent.
func (w *sworld) connect(proto int) {
	w.t.Helper()
	switch proto {
	case wire.VersionSharing:
		w.m.Sharing()
	case wire.VersionDiscovery:
		w.m.Discovery()
	case wire.VersionAppSharing:
		w.m.AppSharing()
	case wire.VersionRestart:
		w.m.Restart()
	default:
		w.t.Fatalf("proto %d", proto)
	}
	w.ctl = w.m.Connect(w.t, w.h)
	if w.m.Negotiated != proto {
		w.t.Fatalf("negotiated %d, want %d", w.m.Negotiated, proto)
	}
}

// reconnect takes the machine offline and connects it again at proto (a
// downgrade, when below the last), with no snapshot yet.
func (w *sworld) reconnect(proto int) {
	w.t.Helper()
	w.offline()
	w.connect(proto)
}

// plantApp makes an active Can use share of app for Bob in the store
// itself, past the routes' gates: what an engine below 4, or a deployment
// that stopped sharing apps, may find. held marks it held.
func (w *sworld) plantApp(app string, held bool) store.Share {
	w.t.Helper()
	ctx, now := w.t.Context(), w.h.Clock.Now()
	s, tok := w.plantInvitation(app, "", "")
	raw, err := protocol.DecodeBase64URL(tok)
	if err != nil {
		w.t.Fatal(err)
	}
	acc, err := w.h.Core.DB.Accept(ctx, s.ID, token.Hash(raw), w.bobID, cptest.Bob.Email, now, store.From{})
	if err != nil {
		w.t.Fatal(err)
	}
	a, err := w.h.Core.DB.Activate(ctx, s.ID, w.aliceID, acc.Terms(), now, now.Add(s.Lifetime), store.Unlimited, store.From{})
	if err != nil {
		w.t.Fatal(err)
	}
	if held {
		if _, err := w.h.Core.DB.SQL().Exec(`UPDATE shares SET held = 'listener_changed' WHERE id = ?`, a.ID); err != nil {
			w.t.Fatal(err)
		}
		a.Held = store.HeldListenerChanged
	}
	return a
}

// plantInvitation is Alice's Can use invitation of app in the store
// itself (bound to email under the session sid, when not ""), and its
// link token.
func (w *sworld) plantInvitation(app, email, sid string) (store.Share, string) {
	w.t.Helper()
	ref, _ := w.invite(trm3, "terminal.viewer", "") // for the tenant
	raw := token.Random(32)
	s, err := w.h.Core.DB.CreateInvitation(w.t.Context(), store.Share{ID: "shr_01JDX5Q0Z8K3M4N5P6R7S8T9P" + app[len(app)-1:],
		OwnerUserID: w.aliceID, TenantID: w.stored(ref.ID).TenantID, MachineID: w.m.ID, ResourceID: app,
		ResourceKind: store.KindApp, Role: protocol.RoleAppUser, Lifetime: store.DefaultShareLifetime[protocol.RoleAppUser],
		InviteEmail: email, InviteSID: sid, CreatedAt: w.h.Clock.Now()},
		token.Hash(raw), store.NoInvitationLimits, store.From{})
	if err != nil {
		w.t.Fatal(err)
	}
	return s, protocol.EncodeBase64URL(raw)
}

// give is a confirmed share of resource with b in role, not yet in a
// snapshot: the caller sends one with every grant it means to keep.
func (w *sworld) give(b *cptest.Browser, resource, role string) wire.ShareView {
	w.t.Helper()
	sv, tok := w.invite(resource, role, "")
	w.accept(b, tok)
	r, _ := w.confirm(w.alice, sv.ID, succeeded)
	if r.Status != http.StatusOK {
		w.t.Fatalf("confirm: %d %s", r.Status, r.Body)
	}
	return cptest.Body[wire.ShareResponse](w.t, r, "share.response").Share
}

// grantOf is the engine's grant for a share the store holds.
func grantOf(s store.Share) wire.ShareItem {
	return wire.ShareItem{ID: s.ID, Resource: s.ResourceID, Grantee: wire.ShareGrantee{Kind: "user", Sub: s.GranteeUserID},
		Role: string(s.Role), NotAfter: s.NotAfter.UnixMilli()}
}

// repin is b's POST /v1/shares/{id}/repin, the fake engine answering the
// share.grant it gets with reply (nil: none may reach it; reply returning
// nil: no answer).
func (w *sworld) repin(b *cptest.Browser, id string, reply func(*wire.ShareGrant) *wire.OperationResult) (*cptest.Response, *wire.ShareGrant) {
	w.t.Helper()
	done := make(chan *cptest.Response, 1)
	go func() { done <- b.Do(http.MethodPost, "/v1/shares/"+id+"/repin", nil) }()
	if reply == nil {
		r := <-done
		w.ctl.Quiet(200 * time.Millisecond)
		return r, nil
	}
	req := cptest.Expect[wire.OperationRequestMsg](w.t, w.ctl, wait)
	doc := grantDoc(w.t, req)
	if res := reply(doc); res != nil {
		res.Envelope, res.RequestID = cptest.Env(), req.ID
		w.ctl.Send(res)
	}
	return <-done, doc
}

func (w *sworld) offline() {
	w.t.Helper()
	w.ctl.Close()
	eventually(w.t, "the machine offline", func() bool {
		ml := cptest.Body[wire.MachineListResponse](w.t, w.alice.Do(http.MethodGet, "/v1/machines", nil), "machine.list.response")
		return !ml.Machines[0].Online
	})
}

func (w *sworld) sharedView(b *cptest.Browser, id string) (wire.ShareView, bool) {
	w.t.Helper()
	l := cptest.Body[wire.SharedListResponse](w.t, b.Do(http.MethodGet, "/v1/shared", nil), "shared.list.response")
	for _, s := range l.Shares {
		if s.ID == id {
			return s, true
		}
	}
	return wire.ShareView{}, false
}

// ---- the version -----------------------------------------------------------------

// A CP with sharing on offers control version 4 whether or not apps can
// be shared on it (the deployment's gate decides the routes, never the
// version), and an engine that speaks 4 negotiates it.
func TestAppSharingNegotiatesV4(t *testing.T) {
	for _, off := range []bool{false, true} {
		w := appSetup(t, wire.VersionAppSharing, off)
		if w.m.Negotiated != wire.VersionAppSharing {
			t.Fatalf("apps off %v: negotiated %d", off, w.m.Negotiated)
		}
		// me.response says so from the same gate the routes read: the
		// frames' site (cross-site with WithAppSharing, same-site without).
		me := cptest.Body[wire.MeResponse](t, w.alice.Do(http.MethodGet, "/v1/me", nil), "me.response")
		if !me.Sharing || me.AppSharing == off {
			t.Fatalf("apps off %v: me %+v", off, me)
		}
	}
	if !slices.Equal(live.SharingProto, []int{1, 2, 3, 4, 5}) {
		t.Fatalf("offered %v", live.SharingProto)
	}
}

// SECURE (ADR-0013 §3 F1): the share.grant the CP builds for an app, a
// grant or a repin, cannot be encoded for a session below 4, whatever the
// routes checked before; a terminal's still can from 2. Without the gate
// (encodeGrant not checking the version) an engine at 2 or 3, which
// admits an app's guests without any of sharing apps' controls, would be
// sent one.
func TestAppGrantNeverEncodedBelowV4(t *testing.T) {
	for _, v := range []int{wire.Version, wire.VersionSharing, wire.VersionDiscovery} {
		for _, repin := range []bool{false, true} {
			if b, err := live.EncodeGrantAt(v, store.KindApp, app1, protocol.RoleAppUser, repin); err == nil {
				t.Errorf("SECURE: an app share.grant (repin %v) for a session at %d: %s", repin, v, b)
			}
		}
	}
	for _, repin := range []bool{false, true} {
		b, err := live.EncodeGrantAt(wire.VersionAppSharing, store.KindApp, app1, protocol.RoleAppUser, repin)
		if err != nil || bytes.Contains(b, []byte(`"display"`)) || bytes.Contains(b, []byte(`"repin"`)) != repin {
			t.Fatalf("an app share.grant (repin %v) at 4: %v %s", repin, err, b)
		}
	}
	for _, v := range []int{wire.VersionSharing, wire.VersionDiscovery, wire.VersionAppSharing} {
		if _, err := live.EncodeGrantAt(v, store.KindTerminal, trm, protocol.RoleTerminalViewer, false); err != nil {
			t.Fatalf("a terminal's share.grant at %d: %v", v, err)
		}
	}
}

// ---- creating ----------------------------------------------------------------------

// Alice invites Bob to an app with Can use: 7 days by default, at most 90;
// an app takes Can use only and a terminal never takes it (bad_request);
// an app the engine did not report is not_found. Creating does not need
// the engine at 4.
func TestAppShareCreate(t *testing.T) {
	w := appSetup(t, wire.VersionAppSharing, false)
	sv, _ := w.invite(app1, use, cptest.Bob.Email)
	if sv.Resource != app1 || sv.Role != use || sv.Lifetime != 7*24*3600 || sv.ResourceLabel != "vite" ||
		sv.Upstream == nil || *sv.Upstream != (wire.FrameUpstream{Port: 5173, Family: "v4"}) {
		t.Fatalf("the invitation %+v", sv)
	}
	if s := w.stored(sv.ID); s.ResourceKind != store.KindApp || s.Role != protocol.RoleAppUser {
		t.Fatalf("stored %+v", s)
	}
	for _, c := range []struct{ res, role string }{{app2, "terminal.viewer"}, {app2, "terminal.typist"}, {trm, use}} {
		if r := w.tryInvite(c.res, c.role, ""); r.Status != http.StatusBadRequest || r.Error() != "bad_request" {
			t.Errorf("SECURE: %s with %s: %d %s", c.res, c.role, r.Status, r.Body)
		}
	}
	if r := w.tryInviteFor(app2, use, "", 91*24*time.Hour); r.Status != http.StatusBadRequest {
		t.Fatalf("Can use past 90 days: %d %s", r.Status, r.Body)
	}
	if r := w.tryInviteFor(app2, use, "", 90*24*time.Hour); r.Status != http.StatusCreated {
		t.Fatalf("Can use for 90 days: %d %s", r.Status, r.Body)
	}
	if r := w.tryInvite(app3, use, ""); r.Status != http.StatusNotFound {
		t.Fatalf("an app the engine did not report: %d %s", r.Status, r.Body)
	}
	old := appSetup(t, wire.VersionDiscovery, false)
	if r := old.tryInvite(app1, use, ""); r.Status != http.StatusCreated {
		t.Fatalf("an invitation on an engine at 3: %d %s", r.Status, r.Body)
	}
}

// ---- the deployment's gate ----------------------------------------------------------

// SECURE (ADR-0013 §7.1): where apps cannot be shared (resource frames
// same-site with the dashboard), every app route is the uniform not_found
// of a share or app that does not exist: inviting, confirming, Continue
// sharing, a guest connection, even to an active share; an email
// acceptance waits for the owner. Terminals are untouched. Without the
// gate each of these would act on the app.
func TestAppsOffIsNotFound(t *testing.T) {
	w := appSetup(t, wire.VersionAppSharing, true)
	ghost := w.tryInvite(app3, use, "")
	if r := w.tryInvite(app1, use, ""); r.Status != http.StatusNotFound || !same(r, ghost) {
		t.Fatalf("SECURE: an app invitation where apps are not shared: %d %s", r.Status, r.Body)
	}
	if r := w.tryInvite(trm, "terminal.viewer", ""); r.Status != http.StatusCreated {
		t.Fatalf("a terminal invitation: %d %s", r.Status, r.Body)
	}
	s := w.plantApp(app1, true)
	w.snap(grantOf(s))
	// A lease extension (and the re-read after a guest connection is
	// recorded) refuses an app guest here, even under an active share.
	if w.h.Core.Hub.GuestStillAllowed(t.Context(), s.ID, w.bobID, w.aliceID, w.m.ID, app1, w.h.Clock.Now()) {
		t.Fatalf("SECURE: an app guest's lease extended where apps are not shared")
	}
	for name, r := range map[string]*cptest.Response{
		"confirm": w.alice.Do(http.MethodPost, "/v1/shares/"+s.ID+"/confirm", w.terms(s.ID)),
		"repin":   w.alice.Do(http.MethodPost, "/v1/shares/"+s.ID+"/repin", nil),
		"guest":   w.bob.GuestConnection(s.ID, w.m.ID, app1, "auto"),
	} {
		var want *cptest.Response
		switch name {
		case "guest":
			want = w.bob.GuestConnection(noShare, w.m.ID, app1, "auto")
		case "confirm":
			want = w.alice.Do(http.MethodPost, "/v1/shares/"+noShare+"/confirm", w.terms(s.ID))
		default:
			want = w.alice.Do(http.MethodPost, "/v1/shares/"+noShare+"/repin", nil)
		}
		if r.Status != http.StatusNotFound || !same(r, want) {
			t.Errorf("SECURE: apps off, %s: %d %s", name, r.Status, r.Body)
		}
	}
	w.ctl.Quiet(200 * time.Millisecond)
	// An invitation of app2 addressed to Bob under Alice's session, which
	// would give access on its acceptance where apps are shared: it waits
	// for the owner, and nothing reaches the engine.
	em, etok := w.plantInvitation(app2, cptest.Bob.Email, w.alice.Principal().Session.SID)
	if r, _, _ := w.acceptWith(w.bob, etok, "", nil); shareOf(t, r).State != "accepted" {
		t.Fatalf("SECURE: an email acceptance where apps are not shared: %s", r.Body)
	}
	if st := w.stored(em.ID); st.State != store.ShareAccepted {
		t.Fatalf("SECURE: the email share %+v", st)
	}
	// Stopping it still works.
	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+s.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("Stop sharing: %d %s", r.Status, r.Body)
	}
}

// ---- the version gate on the routes ------------------------------------------------

// SECURE (ADR-0013 §3 F1): on an engine at 3, confirming an app share is
// engine_outdated and nothing reaches the engine (the share stays
// accepted); an email acceptance gives nothing, and the share waits for
// the owner; Continue sharing is engine_outdated; a guest connection to an
// active app share is the uniform not_found. Offline: unavailable, and
// the share stays accepted. Without the checks of the session's version
// the engine would be sent an app grant it applies with none of the
// controls (EncodeOperationAt refusing it is the last guard,
// TestAppGrantNeverEncodedBelowV4).
func TestAppShareEngineBelowV4(t *testing.T) {
	w := appSetup(t, wire.VersionDiscovery, false)
	sv, tok := w.invite(app1, use, "")
	w.accept(w.bob, tok)
	if r, _ := w.confirm(w.alice, sv.ID, nil); r.Status != http.StatusConflict || r.Error() != "engine_outdated" {
		t.Fatalf("SECURE: confirm on an engine at 3: %d %s", r.Status, r.Body)
	}
	w.ctl.Quiet(200 * time.Millisecond)
	if s := w.stored(sv.ID); s.State != store.ShareAccepted {
		t.Fatalf("after engine_outdated %+v", s)
	}
	em, etok := w.invite(app2, use, cptest.Bob.Email)
	if r, _, _ := w.acceptWith(w.bob, etok, "", nil); shareOf(t, r).State != "accepted" {
		t.Fatalf("SECURE: an email acceptance on an engine at 3: %s", r.Body)
	}
	if s := w.stored(em.ID); s.State != store.ShareAccepted {
		t.Fatalf("the email share %+v", s)
	}
	// Planted active (and held): what such an engine must never be used for.
	s := w.plantApp(app2, true)
	if r := w.bob.GuestConnection(s.ID, w.m.ID, app2, "auto"); r.Status != http.StatusNotFound ||
		!same(r, w.bob.GuestConnection(noShare, w.m.ID, app2, "auto")) {
		t.Fatalf("SECURE: a guest connection to an app on an engine at 3: %d %s", r.Status, r.Body)
	}
	if r, _ := w.repin(w.alice, s.ID, nil); r.Status != http.StatusConflict || r.Error() != "engine_outdated" {
		t.Fatalf("SECURE: Continue sharing on an engine at 3: %d %s", r.Status, r.Body)
	}

	// Offline at 4.
	w4 := appSetup(t, wire.VersionAppSharing, false)
	sv4, tok4 := w4.invite(app1, use, "")
	w4.accept(w4.bob, tok4)
	w4.offline()
	if r, _ := w4.confirm(w4.alice, sv4.ID, nil); r.Status != http.StatusServiceUnavailable {
		t.Fatalf("confirm offline: %d %s", r.Status, r.Body)
	}
	if s := w4.stored(sv4.ID); s.State != store.ShareAccepted {
		t.Fatalf("after offline %+v", s)
	}
}

// SECURE (messages.md, the version gate): reconciling with an engine
// below 4 revokes every app grant it reports, the CP's or not, and ends
// that machine's active app shares lost_on_machine; terminal grants are
// untouched. At 4 the same grant stays. Without it an engine at 3 would
// keep admitting the app's guests with none of the controls.
func TestReconcileBelowV4EndsAppShares(t *testing.T) {
	w := appSetup(t, wire.VersionDiscovery, false)
	term := w.share(trm, "terminal.viewer")
	s := w.plantApp(app1, false)
	stray := wire.ShareItem{ID: "shr_01JDX5Q0Z8K3M4N5P6R7S8T9Q1", Resource: app2,
		Grantee: wire.ShareGrantee{Kind: "user", Sub: w.bobID}, Role: use, NotAfter: s.NotAfter.UnixMilli()}
	revoked := w.snap(item(term), grantOf(s), stray)
	if !slices.Contains(revoked, s.ID) || !slices.Contains(revoked, stray.ID) || slices.Contains(revoked, term.ID) {
		t.Fatalf("SECURE: revoked %v", revoked)
	}
	if st := w.stored(s.ID); st.State != store.ShareEnded || st.EndReason != store.EndLostOnMachine {
		t.Fatalf("SECURE: the app share after reconciling at 3 %+v", st)
	}
	if st := w.stored(term.ID); st.State != store.ShareActive {
		t.Fatalf("the terminal share %+v", st)
	}
	w4 := appSetup(t, wire.VersionAppSharing, false)
	a := w4.share(app1, use)
	if revoked := w4.snap(item(a)); len(revoked) != 0 {
		t.Fatalf("at 4: revoked %v", revoked)
	}
	if st := w4.stored(a.ID); st.State != store.ShareActive {
		t.Fatalf("at 4 %+v", st)
	}
}

// ---- Can use -----------------------------------------------------------------------

// Bob's guest connection to an app he may use: a guest permit for
// app.open on exactly that app, with no mode; Alice's view and Bob's show
// the app's port. A terminal share's ID does not open the app, nor the
// app share's a terminal. App connections count under
// guest_connections_per_person.
func TestAppGuestConnection(t *testing.T) {
	w := appSetup(t, wire.VersionAppSharing, false, cptest.WithPlans(plan(map[string]string{"guest_connections": "8"})))
	s := w.give(w.bob, app1, use)
	ts := w.give(w.bob, trm, "terminal.viewer")
	w.snap(item(s), item(ts))
	if !w.h.Core.Hub.GuestStillAllowed(t.Context(), s.ID, w.bobID, w.aliceID, w.m.ID, app1, w.h.Clock.Now()) {
		t.Fatalf("Bob's lease under an active app share")
	}
	ghost := w.bob.GuestConnection(noShare, w.m.ID, app1, "auto")
	for name, r := range map[string]*cptest.Response{
		"a terminal share on the app":  w.bob.GuestConnection(ts.ID, w.m.ID, app1, "auto"),
		"the app share on a terminal":  w.bob.GuestConnection(s.ID, w.m.ID, trm, "auto"),
		"the app share on another app": w.bob.GuestConnection(s.ID, w.m.ID, app2, "auto"),
	} {
		if r.Status != http.StatusNotFound || !same(r, ghost) {
			t.Errorf("SECURE: %s: %d %s", name, r.Status, r.Body)
		}
	}
	r := w.bob.GuestConnection(s.ID, w.m.ID, app1, "auto")
	if r.Status != http.StatusCreated || bytes.Contains(r.Body, []byte(`"mode"`)) {
		t.Fatalf("Bob's connection: %d %s", r.Status, r.Body)
	}
	if r := w.bob.GuestConnection(s.ID, w.m.ID, app1, "auto"); r.Status != http.StatusCreated {
		t.Fatalf("Bob's second: %d %s", r.Status, r.Body)
	}
	if r := w.bob.GuestConnection(s.ID, w.m.ID, app1, "auto"); r.Status != http.StatusTooManyRequests ||
		limitOf(t, r) != live.LimitGuestConnectionsPerPerson {
		t.Fatalf("SECURE: Bob's third: %d %s", r.Status, r.Body)
	}
	cr := cptest.Body[wire.ConnectionCreateResponse](t, r, "connection.create.response")
	if c := claims(t, cr.Permit); c["act"] != string(protocol.ActAppOpen) || c["res"] != app1 || c["grt"] != s.ID ||
		c["sub"] != w.bobID {
		t.Fatalf("SECURE: the guest permit %v", c)
	}
	for who, b := range map[string]*cptest.Browser{"Alice": w.alice, "Bob": w.bob} {
		var v wire.ShareView
		if who == "Alice" {
			v = w.ownerView(s.ID)
		} else {
			v, _ = w.sharedView(b, s.ID)
		}
		if v.Upstream == nil || *v.Upstream != (wire.FrameUpstream{Port: 5173, Family: "v4"}) || v.ResourceLabel != "vite" {
			t.Errorf("%s's view %+v", who, v)
		}
	}
}

// ---- held and Continue sharing ---------------------------------------------------

// The engine's held is shown on the active app share to both parties, and
// goes when the engine stops reporting it. Continue sharing (repin) is
// the owner's alone: the grantee, another grantee of the app and a
// stranger get the uniform not_found; the owner needs a fresh
// re-authentication; conflict unless the share is held (a terminal share,
// a share not held) and while another repin is in flight; unavailable
// while the engine refuses, does not answer or is offline. It sends a
// share.grant with repin and the share's own grant_id, grantee, resource,
// role and not_after, clears held at once, and is audited (share.updated
// "repin", by the owner).
func TestRepin(t *testing.T) {
	w := appSetup(t, wire.VersionAppSharing, false)
	carol, _ := w.login("idp", cptest.Carol.Subject)
	dave, _ := w.login("other", cptest.Alice.Subject)
	s := w.give(w.bob, app1, use)
	cs := w.give(carol, app1, use)
	ts := w.give(w.bob, trm, "terminal.viewer")
	w.snap(item(s), item(cs), item(ts))
	if r, _ := w.repin(w.alice, s.ID, nil); r.Status != http.StatusConflict || r.Error() != "conflict" {
		t.Fatalf("a share not held: %d %s", r.Status, r.Body)
	}
	held := item(s)
	held.Held = wire.HeldListenerChanged
	w.snap(held, item(cs), item(ts))
	if st := w.stored(s.ID); st.Held != store.HeldListenerChanged {
		t.Fatalf("held not stored %+v", st)
	}
	if v := w.ownerView(s.ID); v.Held != wire.HeldListenerChanged {
		t.Fatalf("Alice's view %+v", v)
	}
	if v, _ := w.sharedView(w.bob, s.ID); v.Held != wire.HeldListenerChanged {
		t.Fatalf("Bob's view %+v", v)
	}
	// Only the owner.
	for who, b := range map[string]*cptest.Browser{"Bob": w.bob, "Carol": carol, "a stranger": dave} {
		r, _ := w.repin(b, s.ID, nil)
		if ghost, _ := w.repin(b, noShare, nil); r.Status != http.StatusNotFound || !same(r, ghost) {
			t.Errorf("SECURE: %s continues sharing: %d %s", who, r.Status, r.Body)
		}
	}
	if r, _ := w.repin(w.alice, ts.ID, nil); r.Status != http.StatusConflict {
		t.Fatalf("a terminal share: %d %s", r.Status, r.Body)
	}
	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+s.ID+"/repin", map[string]any{"not_after": 1}); r.Status != http.StatusBadRequest {
		t.Fatalf("a body: %d %s", r.Status, r.Body)
	}
	// A fresh re-authentication.
	w.h.Clock.Advance(11 * time.Minute)
	if r, _ := w.repin(w.alice, s.ID, nil); r.Status != http.StatusUnauthorized || r.Error() != "reauth_required" {
		t.Fatalf("SECURE: Continue sharing without a step-up: %d %s", r.Status, r.Body)
	}
	w.alice.StepUp(cptest.Alice.Subject)
	// The engine refuses, then does not answer: unavailable, still held.
	if r, _ := w.repin(w.alice, s.ID, failed("unavailable")); r.Status != http.StatusServiceUnavailable {
		t.Fatalf("refused: %d %s", r.Status, r.Body)
	}
	if r, _ := w.repin(w.alice, s.ID, func(*wire.ShareGrant) *wire.OperationResult { return nil }); r.Status != http.StatusServiceUnavailable {
		t.Fatalf("no answer: %d %s", r.Status, r.Body)
	}
	revocations(w.ctl, 200*time.Millisecond) // the unanswered permit, revoked
	if st := w.stored(s.ID); st.Held != store.HeldListenerChanged {
		t.Fatalf("held cleared without the engine %+v", st)
	}
	// One at a time.
	done := make(chan *cptest.Response, 1)
	go func() { done <- w.alice.Do(http.MethodPost, "/v1/shares/"+s.ID+"/repin", nil) }()
	req := cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait)
	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+s.ID+"/repin", nil); r.Status != http.StatusConflict {
		t.Fatalf("a second repin in flight: %d %s", r.Status, r.Body)
	}
	if r, _ := w.confirm(w.alice, s.ID, nil); r.Status != http.StatusConflict {
		t.Fatalf("a confirm while a repin is in flight: %d %s", r.Status, r.Body)
	}
	doc := grantDoc(t, req)
	w.answer(req, succeeded)
	r := <-done
	if r.Status != http.StatusOK {
		t.Fatalf("Continue sharing: %d %s", r.Status, r.Body)
	}
	if doc.Target != (wire.Ref{Kind: "app", ID: app1}) || !doc.Args.Repin || doc.Args.GrantID != s.ID ||
		doc.Args.Grantee != (wire.ShareGrantee{Kind: "user", Sub: w.bobID}) || doc.Args.Role != use ||
		doc.Args.NotAfter != *s.NotAfter || doc.Args.Display != "" {
		t.Fatalf("SECURE: the repin's share.grant %+v", doc)
	}
	if c := claims(t, req.Permit); c["sub"] != w.aliceID || c["act"] != string(protocol.ActShareGrant) || c["res"] != app1 {
		t.Fatalf("SECURE: the repin's permit %v", c)
	}
	out := cptest.Body[wire.ShareResponse](t, r, "share.response").Share
	if out.Held != "" || out.State != "active" || out.NotAfter == nil || *out.NotAfter != *s.NotAfter {
		t.Fatalf("the answer %+v", out)
	}
	if st := w.stored(s.ID); st.Held != "" || st.State != store.ShareActive {
		t.Fatalf("stored %+v", st)
	}
	ev, err := w.h.Core.DB.AuditEvents(t.Context(), audit.ShareUpdated)
	if err != nil || len(ev) != 1 || ev[0].Reason != "repin" || ev[0].ActorID != w.aliceID || ev[0].GrantID != s.ID ||
		ev[0].GranteeID != w.bobID {
		t.Fatalf("the audit %+v %v", ev, err)
	}
	if r, _ := w.repin(w.alice, s.ID, nil); r.Status != http.StatusConflict {
		t.Fatalf("again, not held: %d %s", r.Status, r.Body)
	}
	// The engine's snapshot is the authority again: held, then not.
	w.snap(held, item(cs), item(ts))
	if v, _ := w.sharedView(w.bob, s.ID); v.Held == "" {
		t.Fatalf("held again %+v", v)
	}
	w.offline()
	if r, _ := w.repin(w.alice, s.ID, nil); r.Status != http.StatusServiceUnavailable {
		t.Fatalf("offline: %d %s", r.Status, r.Body)
	}
	w.ctl = w.m.Connect(t, w.h)
	w.snap(item(s), item(cs), item(ts))
	if v := w.ownerView(s.ID); v.Held != "" {
		t.Fatalf("the engine cleared it %+v", v)
	}
}

// ---- the app's lifecycle ----------------------------------------------------------

// Renaming an app keeps its shares; deleting it (the engine reports it no
// more, nor its grants) ends them resource_gone; a new app on the same
// port is a new resource: no share of it, and the old share does not open
// it.
func TestAppLifecycle(t *testing.T) {
	w := appSetup(t, wire.VersionAppSharing, false)
	s := w.share(app1, use)
	w.apps[0].Label = "renamed"
	w.snap(item(s))
	if v := w.ownerView(s.ID); v.State != "active" || v.ResourceLabel != "renamed" {
		t.Fatalf("after a rename %+v", v)
	}
	w.h.Clock.Advance(time.Minute) // past the grace of a grant just given
	w.apps = w.apps[1:]
	w.snap()
	if st := w.stored(s.ID); st.State != store.ShareEnded || st.EndReason != store.EndResourceGone {
		t.Fatalf("after the app was deleted %+v", st)
	}
	if v, _ := w.sharedView(w.bob, s.ID); v.Upstream != nil {
		t.Fatalf("the port of an app that is gone %+v", v)
	}
	w.apps = append(w.apps, cptest.App(app3, 5173))
	w.snap()
	if r := w.bob.GuestConnection(s.ID, w.m.ID, app3, "auto"); r.Status != http.StatusNotFound {
		t.Fatalf("SECURE: the old share opens the new app: %d %s", r.Status, r.Body)
	}
	l := cptest.Body[wire.SharedListResponse](t, w.bob.Do(http.MethodGet, "/v1/shared", nil), "shared.list.response")
	for _, v := range l.Shares {
		if v.Resource == app3 {
			t.Fatalf("SECURE: a share of the new app %+v", v)
		}
	}
}

// ---- presence ---------------------------------------------------------------------

// App connections (mode use) pass through to presence as terminals'
// attachments do, named for the parties. (Below 4 the socket refuses an
// app's entry: the version's schema has none.)
func TestAppPresence(t *testing.T) {
	w := appSetup(t, wire.VersionAppSharing, false)
	s := w.share(app1, use)
	w.attached = []wire.Attachment{{Resource: app1, Sub: w.aliceID, Mode: wire.ModeUse},
		{Resource: app1, Sub: w.bobID, Mode: wire.ModeUse}, {Resource: trm, Sub: w.aliceID, Mode: "control"}}
	w.snap(item(s))
	own := cptest.Body[wire.PresenceResponse](t, w.alice.Do(http.MethodGet, "/v1/machines/"+w.m.ID+"/presence", nil), "presence.response")
	if len(own.AttachedBy) != 3 || own.AttachedBy[1] != (wire.PresenceItem{Resource: app1, UserID: w.bobID, Mode: wire.ModeUse, Name: "Bob"}) {
		t.Fatalf("Alice's presence %+v", own.AttachedBy)
	}
	theirs := cptest.Body[wire.PresenceResponse](t, w.bob.Do(http.MethodGet, "/v1/shared/"+s.ID+"/presence", nil), "presence.response")
	if len(theirs.AttachedBy) != 2 || theirs.AttachedBy[0].Name != "Alice" || theirs.AttachedBy[1].Name != "Bob" {
		t.Fatalf("Bob's presence %+v", theirs.AttachedBy)
	}
}

// ---- the wrong party, route by route --------------------------------------------

// SECURE: every share route for an app share answers the wrong party with
// the uniform not_found of a share that does not exist, byte for byte:
// the owner's routes to the grantee, another grantee of the same app and
// a stranger; the grantee's routes to the other grantee and the stranger.
func TestAppShareRoutesWrongParty(t *testing.T) {
	w := appSetup(t, wire.VersionAppSharing, false)
	carol, _ := w.login("idp", cptest.Carol.Subject)
	dave, _ := w.login("other", cptest.Alice.Subject)
	s := w.give(w.bob, app1, use)
	cs := w.give(carol, app1, use)
	held := item(s)
	held.Held = wire.HeldListenerChanged
	w.snap(held, item(cs))
	type route struct{ method, path string }
	owners := []route{{http.MethodPost, "/confirm"}, {http.MethodPost, "/revoke"}, {http.MethodPost, "/repin"},
		{http.MethodPost, "/dismiss"}}
	call := func(b *cptest.Browser, id string, rt route) *cptest.Response {
		var body any
		if rt.path == "/confirm" {
			body = w.terms(s.ID)
		}
		return b.Do(rt.method, "/v1/shares/"+id+rt.path, body)
	}
	for who, b := range map[string]*cptest.Browser{"Bob": w.bob, "Carol": carol, "a stranger": dave} {
		for _, rt := range owners {
			if r := call(b, s.ID, rt); r.Status != http.StatusNotFound || !same(r, call(b, noShare, rt)) {
				t.Errorf("SECURE: %s, %s %s: %d %s", who, rt.method, rt.path, r.Status, r.Body)
			}
		}
	}
	for who, b := range map[string]*cptest.Browser{"Carol": carol, "a stranger": dave} {
		if r := b.Do(http.MethodPost, "/v1/shares/"+s.ID+"/leave", nil); r.Status != http.StatusNotFound ||
			!same(r, b.Do(http.MethodPost, "/v1/shares/"+noShare+"/leave", nil)) {
			t.Errorf("SECURE: %s leaves Bob's share: %d %s", who, r.Status, r.Body)
		}
		if r := b.Do(http.MethodGet, "/v1/shared/"+s.ID+"/presence", nil); r.Status != http.StatusNotFound ||
			!same(r, b.Do(http.MethodGet, "/v1/shared/"+noShare+"/presence", nil)) {
			t.Errorf("SECURE: %s reads presence by Bob's share: %d %s", who, r.Status, r.Body)
		}
		if r := b.GuestConnection(s.ID, w.m.ID, app1, "auto"); r.Status != http.StatusNotFound ||
			!same(r, b.GuestConnection(noShare, w.m.ID, app1, "auto")) {
			t.Errorf("SECURE: %s connects by Bob's share: %d %s", who, r.Status, r.Body)
		}
		if _, ok := w.sharedView(b, s.ID); ok {
			t.Errorf("SECURE: Bob's share in %s's Shared with me", who)
		}
	}
	if r := w.bob.Do(http.MethodGet, "/v1/machines/"+w.m.ID+"/presence", nil); r.Status != http.StatusNotFound {
		t.Errorf("SECURE: Bob reads the machine's presence: %d %s", r.Status, r.Body)
	}
	w.ctl.Quiet(200 * time.Millisecond)
	if st := w.stored(s.ID); st.State != store.ShareActive || st.Held != store.HeldListenerChanged {
		t.Fatalf("SECURE: the wrong parties changed it %+v", st)
	}
	// Bob may leave his own; the engine's grant is revoked.
	if r := w.bob.Do(http.MethodPost, "/v1/shares/"+s.ID+"/leave", nil); r.Status != http.StatusNoContent {
		t.Fatalf("Bob leaves: %d %s", r.Status, r.Body)
	}
	if g, _ := revocations(w.ctl, 300*time.Millisecond); !slices.Contains(g, s.ID) {
		t.Fatalf("SECURE: the app grant was not revoked: %v", g)
	}
}

// SECURE: Stop sharing an app closes the guest's connection and revokes
// the grant on the engine, as for a terminal.
func TestStopSharingAnApp(t *testing.T) {
	w := appSetup(t, wire.VersionAppSharing, false)
	s := w.share(app1, use)
	sig := w.bob.Signal()
	cr := w.guest(sig, s)
	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+s.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("Stop sharing: %d %s", r.Status, r.Body)
	}
	if cl := cptest.Expect[wire.ConnectionClosed](t, sig, wait); cl.CID != cr.CID || cl.Reason != "revoked" {
		t.Fatalf("SECURE: Bob's connection %+v", cl)
	}
	if g, _ := revocations(w.ctl, 300*time.Millisecond); !slices.Contains(g, s.ID) {
		t.Fatalf("SECURE: the grant was not revoked: %v", g)
	}
}
