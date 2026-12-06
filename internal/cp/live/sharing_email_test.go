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
	"context"
	"errors"
	"net/http"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/oidctest"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// An invitation addressed to an email gives access when its invitee
// accepts it, with no confirm by the owner (ADR-0010 §18, the owner's
// decision of 2026-12-06); a link invitation still waits for the owner's
// confirm. The controls that hold on the new path, each with the test that
// fails without it.

// acceptWith is b's POST /v1/invitations/accept (by link token, or by ID
// when tok is ""), the fake engine answering the share.grant it gets with
// reply (nil: none is expected, and none may come within the quiet
// period; reply returning nil: no answer).
func (w *sworld) acceptWith(b *cptest.Browser, tok, id string, reply func(*wire.ShareGrant) *wire.OperationResult) (*cptest.Response, *wire.ShareGrant, *wire.OperationRequestMsg) {
	w.t.Helper()
	done := make(chan *cptest.Response, 1)
	go func() { done <- invitation(b, "accept", tok, id) }()
	if reply == nil {
		// Nothing may reach the engine: a share.grant here is the failure
		// the SECURE tests that pass nil are about.
		r := <-done
		for deadline := time.Now().Add(200 * time.Millisecond); ; {
			v := w.ctl.Recv(time.Until(deadline))
			if v == nil {
				return r, nil, nil
			}
			if _, le := v.(*wire.LeaseExtend); le {
				continue
			}
			if _, op := v.(*wire.OperationRequestMsg); op {
				w.t.Fatalf("SECURE: a share.grant reached the engine for an acceptance that gives nothing: %s", r.Body)
			}
			w.t.Fatalf("unexpected %T %+v", v, v)
		}
	}
	req := cptest.Expect[wire.OperationRequestMsg](w.t, w.ctl, wait)
	doc := grantDoc(w.t, req)
	if res := reply(doc); res != nil {
		res.Envelope, res.RequestID = cptest.Env(), req.ID
		w.ctl.Send(res)
	}
	return <-done, doc, req
}

// grantDoc is the share.grant an operation.request carries.
func grantDoc(t *testing.T, req *wire.OperationRequestMsg) *wire.ShareGrant {
	t.Helper()
	raw, err := protocol.DecodeBase64URL(req.Request)
	if err != nil {
		t.Fatal(err)
	}
	v, err := wire.Decode(wire.ChanOperation, "", raw)
	if err != nil {
		t.Fatalf("the share.grant document: %v %s", err, raw)
	}
	doc, ok := v.(*wire.ShareGrant)
	if !ok {
		t.Fatalf("the engine got %T, want share.grant", v)
	}
	return doc
}

// answer sends the engine's answer to req.
func (w *sworld) answer(req *wire.OperationRequestMsg, reply func(*wire.ShareGrant) *wire.OperationResult) {
	res := reply(grantDoc(w.t, req))
	res.Envelope, res.RequestID = cptest.Env(), req.ID
	w.ctl.Send(res)
}

func shareOf(t *testing.T, r *cptest.Response) wire.ShareView {
	t.Helper()
	if r.Status != http.StatusOK {
		t.Fatalf("accept: %d %s", r.Status, r.Body)
	}
	return cptest.Body[wire.ShareResponse](t, r, "share.response").Share
}

// SECURE: Alice invites bob@ by email (signed in just now); Bob accepts by
// the link and has access at once: the one share.grant is built from the
// share (Bob, the role, the lifetime from now), on an owner operation
// permit of Alice's under the session that made the invitation; the share
// is active with that not_after; the audit has Bob's acceptance and the
// grant by Alice. Alice's list shows who has it (name, verified email,
// provider), Bob's guest connection works, and Stop sharing ends it at
// once. Both sides see that it was addressed.
func TestEmailInvitationGivesAccessOnAccept(t *testing.T) {
	w := sharingSetup(t, false)
	sv, tok := w.invite(trm, "terminal.viewer", cptest.Bob.Email)
	if !sv.Addressed || sv.Email != cptest.Bob.Email {
		t.Fatalf("the invitation %+v", sv)
	}
	if s := w.stored(sv.ID); s.InviteSID != w.alice.Principal().Session.SID {
		t.Fatalf("the invitation keeps the session %q, want Alice's", s.InviteSID)
	}
	look := shareOf(t, invitation(w.bob, "lookup", tok, ""))
	if !look.Addressed || look.Email != "" || look.State != "invited" {
		t.Fatalf("Bob's lookup %+v", look)
	}
	before := w.h.Clock.Now()
	r, doc, req := w.acceptWith(w.bob, tok, "", succeeded)
	act := shareOf(t, r)
	want := before.Add(7 * 24 * time.Hour).Truncate(time.Second).UnixMilli()
	if doc.Args.GrantID != sv.ID || doc.Args.Grantee != (wire.ShareGrantee{Kind: "user", Sub: w.bobID}) ||
		doc.Args.Role != "terminal.viewer" || doc.Target != (wire.Ref{Kind: "terminal", ID: trm}) ||
		doc.Args.NotAfter != want || doc.Args.Display != "Bob" {
		t.Fatalf("SECURE: the share.grant document %+v", doc)
	}
	if c := claims(t, req.Permit); c["sub"] != w.aliceID || c["act"] != string(protocol.ActShareGrant) || c["res"] != trm {
		t.Fatalf("SECURE: the share.grant permit is not Alice's for this terminal: %v", c)
	}
	if act.State != "active" || act.NotAfter == nil || *act.NotAfter != want || act.GranteeID != w.bobID || act.Email != "" {
		t.Fatalf("Bob's answer %+v", act)
	}
	if s := w.stored(sv.ID); s.State != store.ShareActive || s.NotAfter == nil || s.NotAfter.UnixMilli() != want {
		t.Fatalf("stored %+v", s)
	}
	granted, err := w.h.Core.DB.AuditEvents(t.Context(), audit.ShareGranted)
	if err != nil {
		t.Fatal(err)
	}
	accepted, err := w.h.Core.DB.AuditEvents(t.Context(), audit.ShareAccepted)
	if err != nil {
		t.Fatal(err)
	}
	// The grant says it was given on the acceptance (N2): a reason of its
	// own, the owner as actor, the session that made the invitation.
	if len(granted) != 1 || granted[0].ActorID != w.aliceID || granted[0].GranteeID != w.bobID ||
		granted[0].SessionSID != w.alice.Principal().Session.SID || granted[0].Reason != "terminal.viewer.on_accept" ||
		len(accepted) != 1 || accepted[0].ActorID != w.bobID {
		t.Fatalf("SECURE: the audit: granted %+v accepted %+v", granted, accepted)
	}
	// The inviting session is read once, at the acceptance, and then
	// forgotten (N5).
	if s := w.stored(sv.ID); s.InviteSID != "" || s.OwnerNoticeAt == nil {
		t.Fatalf("after the activation: invite_sid %q, notice %v", s.InviteSID, s.OwnerNoticeAt)
	}
	list := cptest.Body[wire.ShareListResponse](t, w.alice.Do(http.MethodGet, "/v1/shares", nil), "share.list.response")
	if len(list.Shares) != 1 || list.Shares[0].State != "active" || list.Shares[0].GranteeName != "Bob" ||
		list.Shares[0].GranteeEmail != cptest.Bob.Email || list.Shares[0].GranteeProvider != "IdP" ||
		!list.Shares[0].JoinedNotice || list.Shares[0].Addressed {
		t.Fatalf("Alice's list %+v", list.Shares)
	}
	w.snap(item(act))
	sig := w.bob.Signal()
	cr := w.guest(sig, act)
	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+sv.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("Stop sharing: %d %s", r.Status, r.Body)
	}
	if cl := cptest.Expect[wire.ConnectionClosed](t, sig, wait); cl.CID != cr.CID || cl.Reason != "revoked" {
		t.Fatalf("SECURE: Bob's connection after Stop sharing %+v", cl)
	}
	if g, _ := revocations(w.ctl, 300*time.Millisecond); !slices.Contains(g, sv.ID) {
		t.Fatalf("SECURE: the grant was not revoked: %v", g)
	}
	// Bob's acceptance by ID (Shared with me) gives access the same way.
	sv2, _ := w.invite(trm2, "terminal.typist", cptest.Bob.Email)
	if r, _, _ := w.acceptWith(w.bob, "", sv2.ID, succeeded); shareOf(t, r).State != "active" {
		t.Fatalf("accept by ID: %s", r.Body)
	}
}

// SECURE: a link invitation is never given on its acceptance: Bob accepts,
// nothing reaches the engine, his connection is refused, the share waits
// as accepted; only Alice's confirm gives access. Without the rule
// (giveOnAccept for any invitation) the acceptance sent share.grant.
func TestLinkInvitationStillNeedsTheConfirm(t *testing.T) {
	w := sharingSetup(t, false)
	sv, tok := w.invite(trm, "terminal.viewer", "")
	if sv.Addressed {
		t.Fatalf("a link invitation is addressed %+v", sv)
	}
	if s := w.stored(sv.ID); s.InviteSID != "" {
		t.Fatalf("SECURE: a link invitation keeps a session %q", s.InviteSID)
	}
	r, _, _ := w.acceptWith(w.bob, tok, "", nil)
	if acc := shareOf(t, r); acc.State != "accepted" || acc.Addressed {
		t.Fatalf("SECURE: a link invitation accepted %+v", acc)
	}
	if r := w.bob.GuestConnection(sv.ID, w.m.ID, trm, "auto"); r.Status != http.StatusNotFound {
		t.Fatalf("SECURE: Bob connects before Alice confirms: %d %s", r.Status, r.Body)
	}
	if s := w.stored(sv.ID); s.State != store.ShareAccepted || s.GrantedAt != nil {
		t.Fatalf("SECURE: granted before the owner confirmed %+v", s)
	}
	if r, _ := w.confirm(w.alice, sv.ID, succeeded); r.Status != http.StatusOK {
		t.Fatalf("confirm: %d %s", r.Status, r.Body)
	}
}

// S-08 on the new path. SECURE: an invitation to bob@example.test is
// never given to an account whose email is not that address as a provider
// trusted for email verified it: a lookalike (plus alias, a Cyrillic
// letter, a trailing dot, a space), Bob's address unverified, Bob's
// address at a provider not trusted for email. Each is refused at
// acceptance (invitation_mismatch by link, nothing by ID), nothing reaches
// the engine, and the invitation is still Bob's to accept. The same
// address in another case is the same address (ADR-0010 §5.3): that
// account may accept, but as Bob holds the address too it is not given
// at once (TestEmailAcceptanceTwoHoldersOfTheAddress): the owner confirms.
func TestEmailInvitationOnlyForTheVerifiedAddress(t *testing.T) {
	w := sharingSetup(t, false)
	for _, u := range []oidctest.User{
		{Subject: "plus", Email: "bob+x@example.test", EmailVerified: true, Name: "Plus"},
		{Subject: "cyrillic", Email: "bоb@example.test", EmailVerified: true, Name: "Cyrillic"},
		{Subject: "dot", Email: "bob@example.test.", EmailVerified: true, Name: "Dot"},
		{Subject: "space", Email: "bob@example.test ", EmailVerified: true, Name: "Space"},
		{Subject: "unverified", Email: cptest.Bob.Email, EmailVerified: false, Name: "Unverified"},
		{Subject: "upper", Email: "BOB@Example.TEST", EmailVerified: true, Name: "Upper"},
	} {
		w.h.IdP.AddUser(u)
	}
	sv, tok := w.invite(trm, "terminal.viewer", cptest.Bob.Email)
	strangers := map[string]*cptest.Browser{}
	for _, sub := range []string{"plus", "cyrillic", "dot", "space", "unverified"} {
		strangers[sub], _ = w.login("idp", sub)
	}
	strangers["Bob at a provider not trusted for email"], _ = w.login("other", cptest.Bob.Subject)
	for name, b := range strangers {
		r, _, _ := w.acceptWith(b, tok, "", nil)
		if r.Status != http.StatusForbidden || r.Error() != "invitation_mismatch" {
			t.Errorf("SECURE: %s accepts by link: %d %s", name, r.Status, r.Body)
		}
		if r, _, _ := w.acceptWith(b, "", sv.ID, nil); r.Status != http.StatusNotFound && r.Status != http.StatusForbidden {
			t.Errorf("SECURE: %s accepts by ID: %d %s", name, r.Status, r.Body)
		}
	}
	if s := w.stored(sv.ID); s.State != store.ShareInvited || s.GranteeUserID != "" {
		t.Fatalf("SECURE: after the strangers the invitation is %+v", s)
	}
	// Bob's address in capitals is Bob's address: that account may accept.
	// Two accounts now hold it (Bob's too), so nothing is given at once.
	upper, upperID := w.login("idp", "upper")
	r, _, _ := w.acceptWith(upper, tok, "", nil)
	if s := shareOf(t, r); s.State != "accepted" || s.GranteeID != upperID {
		t.Fatalf("the address in capitals %+v", s)
	}
	if r, _ := w.confirm(w.alice, sv.ID, succeeded); r.Status != http.StatusOK {
		t.Fatalf("Alice's confirm: %d %s", r.Status, r.Body)
	}
}

// S3 (a), the owner's decision of 2026-12-06. SECURE: when more than one
// active Lem user holds the invited address (Bob, and Bob at GitHub with
// the same address verified), "that address's account" is ambiguous: the
// acceptance sends nothing to the engine and waits as accepted, and the
// owner's confirm (which shows the name, address and provider) decides.
// With one holder the acceptance gives access. Without the check the
// acceptance sent share.grant.
func TestEmailAcceptanceTwoHoldersOfTheAddress(t *testing.T) {
	w := sharingSetup(t, false)
	one, _ := w.invite(trm, "terminal.viewer", cptest.Bob.Email)
	if r, _, _ := w.acceptWith(w.bob, "", one.ID, succeeded); shareOf(t, r).State != "active" {
		t.Fatalf("one holder of the address: %s", r.Body)
	}
	gh, ghID := w.login("gh", cptest.BobGH.Login)
	two, _ := w.invite(trm2, "terminal.viewer", cptest.Bob.Email)
	r, _, _ := w.acceptWith(gh, "", two.ID, nil)
	if s := shareOf(t, r); s.State != "accepted" || s.GranteeID != ghID {
		t.Fatalf("SECURE: given with two holders of the address %+v", s)
	}
	if s := w.stored(two.ID); s.State != store.ShareAccepted || s.GrantedAt != nil || s.OwnerNoticeAt != nil {
		t.Fatalf("SECURE: %+v", s)
	}
	if v := w.ownerView(two.ID); v.GranteeProvider != "GitHub" || v.GranteeEmail != cptest.Bob.Email || v.GranteeID != ghID {
		t.Fatalf("what Alice's confirm shows %+v", v)
	}
	if r, _ := w.confirm(w.alice, two.ID, succeeded); r.Status != http.StatusOK {
		t.Fatalf("Alice's confirm: %d %s", r.Status, r.Body)
	}
}

// S3 (a), the race. SECURE: a second holder of the address that appears
// while the acceptance's grant is on its way (between the engine's answer
// and the activation) is counted in the activation's own transaction: the
// activation is refused, the engine's grant revoked at once, and the share
// waits as accepted for the owner. Checking only before the grant missed
// it.
func TestEmailAcceptanceSecondHolderAppearsMeanwhile(t *testing.T) {
	w := sharingSetup(t, false)
	sv, tok := w.invite(trm, "terminal.viewer", cptest.Bob.Email)
	release := make(chan struct{})
	reached := make(chan struct{}, 1)
	w.h.Core.Hub.BeforeActivate(func(ctx context.Context, _ string) context.Context {
		reached <- struct{}{}
		<-release
		return ctx
	})
	done := make(chan *cptest.Response, 1)
	go func() { done <- invitation(w.bob, "accept", tok, "") }()
	w.answer(cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait), succeeded)
	select {
	case <-reached:
	case <-time.After(wait):
		t.Fatal("the acceptance's grant never reached its activation")
	}
	w.login("gh", cptest.BobGH.Login)
	close(release)
	if s := shareOf(t, <-done); s.State != "accepted" {
		t.Fatalf("SECURE: given though a second holder appeared %+v", s)
	}
	if g, _ := revocations(w.ctl, 500*time.Millisecond); !slices.Contains(g, sv.ID) {
		t.Fatalf("SECURE: the engine's grant was not revoked: %v", g)
	}
	if s := w.stored(sv.ID); s.State != store.ShareAccepted || s.GrantedAt != nil {
		t.Fatalf("SECURE: %+v", s)
	}
}

// SECURE: two acceptances of one email invitation at once (two tabs: the
// link and Shared with me) give exactly one grant: one is active with the
// not_after the engine was sent, the other not_found, one share.grant
// reaches the engine and nothing revokes it. The store's compare-and-set
// on invited is what holds it: the second acceptance is not_found before
// anything is given.
func TestEmailInvitationTwoAcceptancesAtOnce(t *testing.T) {
	w := sharingSetup(t, false)
	sv, tok := w.invite(trm, "terminal.viewer", cptest.Bob.Email)
	answers := make(chan *cptest.Response, 2)
	start := make(chan struct{})
	for _, ref := range [][2]string{{tok, ""}, {"", sv.ID}} {
		go func() {
			<-start
			answers <- invitation(w.bob, "accept", ref[0], ref[1])
		}()
	}
	close(start)
	var reqs []*wire.OperationRequestMsg
	var got []*cptest.Response
	deadline := time.After(3 * wait)
	for len(got) < 2 {
		select {
		case r := <-answers:
			got = append(got, r)
		case <-deadline:
			t.Fatalf("two acceptances: %d answers", len(got))
		default:
			if m, ok := w.ctl.Recv(20 * time.Millisecond).(*wire.OperationRequestMsg); ok {
				reqs = append(reqs, m)
				w.answer(m, succeeded)
			}
		}
	}
	for _, v := range collect(w.ctl, 300*time.Millisecond) {
		switch m := v.(type) {
		case *wire.OperationRequestMsg:
			reqs = append(reqs, m)
		case *wire.PolicyRevoke:
			if slices.Contains(m.Grants, sv.ID) {
				t.Errorf("SECURE: the share's grant was revoked")
			}
		}
	}
	if len(reqs) != 1 {
		t.Fatalf("SECURE: %d share.grant for one invitation accepted twice at once", len(reqs))
	}
	var ok, missed int
	var act wire.ShareView
	for _, r := range got {
		switch r.Status {
		case http.StatusOK:
			ok++
			act = shareOf(t, r)
		case http.StatusNotFound:
			missed++
		}
	}
	if ok != 1 || missed != 1 {
		t.Fatalf("SECURE: two acceptances at once: %d %s / %d %s", got[0].Status, got[0].Body, got[1].Status, got[1].Body)
	}
	if act.State != "active" || act.NotAfter == nil || *act.NotAfter != grantDoc(t, reqs[0]).Args.NotAfter {
		t.Fatalf("SECURE: the active share %+v, not_after sent %d", act, grantDoc(t, reqs[0]).Args.NotAfter)
	}
	if s := w.stored(sv.ID); s.State != store.ShareActive || s.GranteeUserID != act.GranteeID {
		t.Fatalf("stored %+v", s)
	}
}

// SECURE: the owner's confirm cannot run beside an acceptance's grant: an
// accepted email invitation's share.grant in flight makes the owner's
// confirm (Review, Give access in another tab) conflict, and exactly one
// share.grant reaches the engine. The acceptance takes the confirm's own
// path, one confirm per share at a time; a path of its own sent two.
func TestEmailAcceptanceAndAConfirmAtOnce(t *testing.T) {
	w := sharingSetup(t, false)
	sv, tok := w.invite(trm, "terminal.viewer", cptest.Bob.Email)
	release := make(chan struct{})
	reached := make(chan struct{}, 1)
	w.h.Core.Hub.BeforeActivate(func(ctx context.Context, _ string) context.Context {
		reached <- struct{}{}
		<-release
		return ctx
	})
	done := make(chan *cptest.Response, 1)
	go func() { done <- invitation(w.bob, "accept", tok, "") }()
	req := cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait)
	w.answer(req, succeeded)
	select {
	case <-reached:
	case <-time.After(wait):
		t.Fatal("the acceptance's grant never reached its activation")
	}
	r, _ := w.confirm(w.alice, sv.ID, nil)
	close(release)
	if r.Status != http.StatusConflict || r.Error() != "conflict" {
		t.Errorf("SECURE: the owner's confirm beside the acceptance's grant: %d %s", r.Status, r.Body)
	}
	if s := shareOf(t, <-done); s.State != "active" {
		t.Fatalf("the acceptance %+v", s)
	}
	for _, v := range collect(w.ctl, 300*time.Millisecond) {
		switch m := v.(type) {
		case *wire.OperationRequestMsg:
			t.Errorf("SECURE: a second share.grant")
		case *wire.PolicyRevoke:
			if slices.Contains(m.Grants, sv.ID) {
				t.Errorf("SECURE: the share's grant was revoked")
			}
		}
	}
}

// SECURE: the owner stops sharing while an acceptance's grant lands
// (between the engine's answer and the activation): the share ends
// (declined), the activation is refused, the engine's grant is revoked at
// once, and Bob's answer is not access.
func TestStopSharingWhileAnAcceptanceLands(t *testing.T) {
	w := sharingSetup(t, false)
	sv, tok := w.invite(trm, "terminal.viewer", cptest.Bob.Email)
	release := make(chan struct{})
	reached := make(chan struct{}, 1)
	w.h.Core.Hub.BeforeActivate(func(ctx context.Context, _ string) context.Context {
		reached <- struct{}{}
		<-release
		return ctx
	})
	done := make(chan *cptest.Response, 1)
	go func() { done <- invitation(w.bob, "accept", tok, "") }()
	w.answer(cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait), succeeded)
	select {
	case <-reached:
	case <-time.After(wait):
		t.Fatal("the acceptance's grant never reached its activation")
	}
	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+sv.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("Stop sharing: %d %s", r.Status, r.Body)
	}
	close(release)
	if s := shareOf(t, <-done); s.State == "active" {
		t.Fatalf("SECURE: Bob's answer after Stop sharing %+v", s)
	}
	if s := w.stored(sv.ID); s.State != store.ShareDeclined {
		t.Fatalf("SECURE: after Stop sharing the share is %+v", s)
	}
	if g, _ := revocations(w.ctl, 500*time.Millisecond); !slices.Contains(g, sv.ID) {
		t.Fatalf("SECURE: the engine's grant was not revoked: %v", g)
	}
	if r := w.bob.GuestConnection(sv.ID, w.m.ID, trm, "auto"); r.Status != http.StatusNotFound {
		t.Fatalf("SECURE: Bob connects after Stop sharing: %d %s", r.Status, r.Body)
	}
}

// SECURE: the owner's active-shares limit holds on acceptance: at the
// limit, an email invitation's acceptance sends nothing to the engine and
// waits as accepted (the owner's confirm then answers limit_reached); and
// two acceptances of two invitations at once, both past the count at
// their start, leave exactly one active, the other's grant revoked at
// once (the count in the activation's transaction).
func TestEmailAcceptanceHoldsTheLimit(t *testing.T) {
	w := sharingSetup(t, false, cptest.WithPlans(plan(map[string]string{"shares": "1"})))
	sa, tokA := w.invite(trm, "terminal.viewer", cptest.Bob.Email)
	sb, tokB := w.invite(trm2, "terminal.viewer", cptest.Bob.Email)
	hook, reached, release := stall(t)
	w.h.Core.Hub.BeforeConfirm(hook)
	late := make(chan *cptest.Response, 1)
	go func() { late <- invitation(w.bob, "accept", tokB, "") }()
	select {
	case <-reached:
	case <-time.After(wait):
		t.Fatal("B's acceptance never passed its count")
	}
	if r, _, _ := w.acceptWith(w.bob, tokA, "", succeeded); shareOf(t, r).State != "active" {
		t.Fatalf("A: %s", r.Body)
	}
	release()
	w.answer(cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait), succeeded)
	var r *cptest.Response
	select {
	case r = <-late:
	case <-time.After(2 * wait):
		t.Fatal("B's acceptance never answered")
	}
	if s := shareOf(t, r); s.State != "accepted" {
		t.Errorf("SECURE: B past the limit of one: %+v", s)
	}
	if g, _ := revocations(w.ctl, 500*time.Millisecond); !slices.Contains(g, sb.ID) {
		t.Errorf("SECURE: B's grant on the engine was not revoked: %v", g)
	}
	if s := w.stored(sa.ID); s.State != store.ShareActive {
		t.Errorf("A: %s", s.State)
	}
	// At the limit: nothing is sent at all.
	sc, tokC := w.invite(trm3, "terminal.viewer", cptest.Bob.Email)
	if r, _, _ := w.acceptWith(w.bob, tokC, "", nil); shareOf(t, r).State != "accepted" {
		t.Fatalf("SECURE: C at the limit: %s", r.Body)
	}
	if r, _ := w.confirm(w.alice, sc.ID, nil); r.Status != http.StatusTooManyRequests || limitOf(t, r) != "shares" {
		t.Fatalf("the owner's confirm of C: %d %s", r.Status, r.Body)
	}
}

// SECURE: an invitation the owner cancelled, or that expired, before its
// invitee accepted cannot be given: the acceptance is not_found and
// nothing reaches the engine.
func TestEmailInvitationEndedBeforeAcceptance(t *testing.T) {
	w := sharingSetup(t, false)
	cancelled, tok := w.invite(trm, "terminal.viewer", cptest.Bob.Email)
	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+cancelled.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("cancel: %d %s", r.Status, r.Body)
	}
	if r, _, _ := w.acceptWith(w.bob, tok, "", nil); r.Status != http.StatusNotFound {
		t.Fatalf("SECURE: a cancelled invitation accepted: %d %s", r.Status, r.Body)
	}
	if r, _, _ := w.acceptWith(w.bob, "", cancelled.ID, nil); r.Status != http.StatusNotFound {
		t.Fatalf("SECURE: a cancelled invitation accepted by ID: %d %s", r.Status, r.Body)
	}
	expired, tok2 := w.invite(trm2, "terminal.viewer", cptest.Bob.Email)
	w.h.Clock.Advance(store.InvitationLifetime + time.Minute)
	w.bob.Login("idp", cptest.Bob.Subject)
	if r, _, _ := w.acceptWith(w.bob, tok2, "", nil); r.Status != http.StatusNotFound {
		t.Fatalf("SECURE: an expired invitation accepted: %d %s", r.Status, r.Body)
	}
	if r, _, _ := w.acceptWith(w.bob, "", expired.ID, nil); r.Status != http.StatusNotFound {
		t.Fatalf("SECURE: an expired invitation accepted by ID: %d %s", r.Status, r.Body)
	}
	for _, id := range []string{cancelled.ID, expired.ID} {
		if s := w.stored(id); s.State == store.ShareActive || s.GranteeUserID != "" {
			t.Fatalf("SECURE: %+v", s)
		}
	}
}

// SECURE: the owner's re-authentication moves from the confirm to the
// invitation: an invitation addressed to an email, "Can view" too, needs a
// fresh sign-in (reauth_required), as the confirm it replaces did; a link
// invitation to view does not. Without it a stolen session cookie alone
// could invite its thief's address and have access on acceptance.
func TestEmailInvitationNeedsAFreshSignIn(t *testing.T) {
	w := sharingSetup(t, false)
	w.h.Clock.Advance(11 * time.Minute) // past the re-authentication window
	for _, role := range []string{"terminal.viewer", "terminal.typist"} {
		if r := w.tryInvite(trm, role, cptest.Bob.Email); r.Status != http.StatusUnauthorized || r.Error() != "reauth_required" {
			t.Fatalf("SECURE: an email invitation (%s) without a fresh sign-in: %d %s", role, r.Status, r.Body)
		}
	}
	if n, err := w.h.Core.DB.CountPendingInvitations(t.Context(), w.aliceID); err != nil || n != 0 {
		t.Fatalf("SECURE: a refused invitation was stored: %d %v", n, err)
	}
	if r := w.tryInvite(trm, "terminal.viewer", ""); r.Status != http.StatusCreated {
		t.Fatalf("a link invitation to view: %d %s", r.Status, r.Body)
	}
	w.alice.StepUp(cptest.Alice.Subject)
	if r := w.tryInvite(trm2, "terminal.viewer", cptest.Bob.Email); r.Status != http.StatusCreated {
		t.Fatalf("after the step-up: %d %s", r.Status, r.Body)
	}
	// "Can type" by email, made with a fresh sign-in, is given on
	// acceptance; that sign-in is the owner's authorisation of it.
	sv, tok := w.invite(trm3, "terminal.typist", cptest.Bob.Email)
	w.bob.StepUp(cptest.Bob.Subject)
	if r, _, _ := w.acceptWith(w.bob, tok, "", succeeded); shareOf(t, r).Role != "terminal.typist" || shareOf(t, r).State != "active" {
		t.Fatalf("Can type by email: %s", r.Body)
	}
	_ = sv
}

// SECURE: access is given only under the owner's session that made the
// invitation, while it is live: once Alice signed out everywhere (her
// session that made it revoked), Bob's acceptance sends nothing to the
// engine and waits as accepted, for Alice to confirm from a new sign-in.
func TestEmailAcceptanceNeedsTheOwnersSession(t *testing.T) {
	w := sharingSetup(t, false)
	sv, tok := w.invite(trm, "terminal.viewer", cptest.Bob.Email)
	again, _ := w.login("idp", cptest.Alice.Subject)
	if r := again.Do(http.MethodPost, "/auth/logout-all", nil); r.Status != http.StatusNoContent {
		t.Fatalf("logout-all: %d %s", r.Status, r.Body)
	}
	r, _, _ := w.acceptWith(w.bob, tok, "", nil)
	if s := shareOf(t, r); s.State != "accepted" {
		t.Fatalf("SECURE: given after the owner's session ended %+v", s)
	}
	if s := w.stored(sv.ID); s.State != store.ShareAccepted || s.GrantedAt != nil {
		t.Fatalf("SECURE: %+v", s)
	}
	w.alice.Login("idp", cptest.Alice.Subject)
	if r, _ := w.confirm(w.alice, sv.ID, succeeded); r.Status != http.StatusOK {
		t.Fatalf("Alice's confirm: %d %s", r.Status, r.Body)
	}
}

// The machine offline at the acceptance: as for a confirm then, nothing
// is granted and nothing is retried later on its own; the share waits as
// accepted, and the owner's confirm gives access once the machine is back.
func TestEmailAcceptanceWhileOffline(t *testing.T) {
	w := sharingSetup(t, false)
	sv, tok := w.invite(trm, "terminal.viewer", cptest.Bob.Email)
	w.ctl.Close()
	eventually(t, "the machine offline", func() bool {
		ml := cptest.Body[wire.MachineListResponse](t, w.alice.Do(http.MethodGet, "/v1/machines", nil), "machine.list.response")
		return !ml.Machines[0].Online
	})
	if s := shareOf(t, invitation(w.bob, "accept", tok, "")); s.State != "accepted" {
		t.Fatalf("accepted while offline %+v", s)
	}
	w.ctl = w.m.Connect(t, w.h)
	w.snap()
	if s := w.stored(sv.ID); s.State != store.ShareAccepted {
		t.Fatalf("after the machine came back %+v", s)
	}
	if r, _ := w.confirm(w.alice, sv.ID, succeeded); r.Status != http.StatusOK {
		t.Fatalf("the owner's confirm: %d %s", r.Status, r.Body)
	}
}

// sessionRefused records what the acceptance's lookup of the inviting
// session answered; check fails the test unless that lookup itself
// (auth.SessionPrincipal) refused, once. The signer and authz check the
// owner again later, so an outcome alone cannot show that this check
// held: without it they would still refuse.
func (w *sworld) sessionRefused(why string) (check func()) {
	var mu sync.Mutex
	var seen []error
	w.h.Core.Hub.SessionAsSeen(func(err error) {
		mu.Lock()
		defer mu.Unlock()
		seen = append(seen, err)
	})
	return func() {
		w.t.Helper()
		mu.Lock()
		defer mu.Unlock()
		if len(seen) != 1 || !errors.Is(seen[0], auth.ErrUnauthenticated) {
			w.t.Fatalf("SECURE: the inviting session's own check did not refuse (%s): %v", why, seen)
		}
	}
}

// S1. SECURE: access is given under the session that made the invitation,
// not under any session of the owner's: Alice made the invitation in one
// browser and signed out there (one /auth/logout), while her session in
// another browser stays live. Bob's acceptance sends nothing to the engine
// and waits as accepted; Alice confirms from the other browser. Minting
// under any live session of the owner's would have given it.
func TestEmailAcceptanceAfterTheInvitingSessionSignedOut(t *testing.T) {
	w := sharingSetup(t, false)
	other, _ := w.login("idp", cptest.Alice.Subject)
	sv, tok := w.invite(trm, "terminal.viewer", cptest.Bob.Email)
	if r := w.alice.Do(http.MethodPost, "/auth/logout", nil); r.Status != http.StatusNoContent {
		t.Fatalf("logout: %d %s", r.Status, r.Body)
	}
	if st, _, _ := other.Me(); st != http.StatusOK {
		t.Fatalf("precondition: Alice's other session: %d", st)
	}
	refused := w.sessionRefused("signed out, another session live")
	r, _, _ := w.acceptWith(w.bob, tok, "", nil)
	refused()
	if s := shareOf(t, r); s.State != "accepted" {
		t.Fatalf("SECURE: given after the inviting session signed out (another of the owner's live) %+v", s)
	}
	if s := w.stored(sv.ID); s.State != store.ShareAccepted || s.GrantedAt != nil || s.OwnerNoticeAt != nil {
		t.Fatalf("SECURE: %+v", s)
	}
	if r, _ := w.confirm(other, sv.ID, succeeded); r.Status != http.StatusOK {
		t.Fatalf("Alice's confirm from her other browser: %d %s", r.Status, r.Body)
	}
}

// S1. SECURE: an owner disabled between the invitation and its acceptance
// (the operator's disallow) gives nothing: the acceptance sends nothing to
// the engine and the share is not active, and it is the inviting session's
// own check that refused (sessionRefused): authz refuses an inactive owner
// too, so the outcome alone would not show it.
func TestEmailAcceptanceOwnerDisabled(t *testing.T) {
	// The share sweep ends a disabled owner's shares (owner_disabled) on
	// its own; slowed here so that the acceptance always meets the check.
	w := sharingSetup(t, false, func(s *cptest.Setup) { s.Server.Timing.ShareSweep = time.Hour })
	sv, tok := w.invite(trm, "terminal.viewer", cptest.Bob.Email)
	w.h.MustAdmin("disallow", "idp", w.h.IdP.Issuer(), cptest.Alice.Subject)
	refused := w.sessionRefused("owner disabled")
	r, _, _ := w.acceptWith(w.bob, tok, "", nil)
	refused()
	if r.Status == http.StatusOK && shareOf(t, r).State == "active" {
		t.Fatalf("SECURE: given for a disabled owner %s", r.Body)
	}
	if s := w.stored(sv.ID); s.State == store.ShareActive || s.GrantedAt != nil {
		t.Fatalf("SECURE: %+v", s)
	}
}

// S1. SECURE: the inviting session past its idle expiry, or past its
// absolute expiry, while the invitation is still open: the acceptance
// sends nothing to the engine and waits as accepted, and it is the
// inviting session's own check that refused (sessionRefused): the signer
// checks the session again, so the outcome alone would not show it.
func TestEmailAcceptanceInvitingSessionExpired(t *testing.T) {
	for _, c := range []struct {
		name           string
		idle, absolute time.Duration
		// used: Alice keeps the session in use for this long (each request
		// moves its idle expiry on, never past the absolute one).
		used time.Duration
		// gone: how long after the invitation Bob accepts.
		gone time.Duration
	}{
		{name: "idle", idle: 2 * time.Hour, absolute: 30 * 24 * time.Hour, gone: 3 * time.Hour},
		{name: "absolute", idle: 2 * time.Hour, absolute: 5 * time.Hour, used: 4 * time.Hour, gone: 5*time.Hour + 30*time.Minute},
	} {
		t.Run(c.name, func(t *testing.T) {
			w := sharingSetup(t, false, func(s *cptest.Setup) {
				s.Config.SessionIdle, s.Config.SessionAbsolute = c.idle, c.absolute
			})
			sid := w.alice.Principal().Session.SID
			sv, tok := w.invite(trm, "terminal.viewer", cptest.Bob.Email)
			live := func() bool {
				_, err := w.h.Core.DB.LiveSessionBySID(t.Context(), sid, w.h.Clock.Now())
				return err == nil
			}
			for d := time.Duration(0); d < c.used; d += time.Hour {
				w.h.Clock.Advance(time.Hour)
				if st, _, _ := w.alice.Me(); st != http.StatusOK || !live() {
					t.Fatalf("precondition: the session in use at %s: %d", d+time.Hour, st)
				}
			}
			w.h.Clock.Advance(c.gone - c.used)
			if live() {
				t.Fatal("precondition: the inviting session is still live")
			}
			if !w.h.Clock.Now().Before(time.UnixMilli(sv.InviteExpiresAt)) {
				t.Fatal("precondition: the invitation expired")
			}
			w.bob.Login("idp", cptest.Bob.Subject)
			refused := w.sessionRefused(c.name + " expiry")
			r, _, _ := w.acceptWith(w.bob, tok, "", nil)
			refused()
			if s := shareOf(t, r); s.State != "accepted" {
				t.Fatalf("SECURE: given under an inviting session past its %s expiry %+v", c.name, s)
			}
			if s := w.stored(sv.ID); s.State != store.ShareAccepted || s.GrantedAt != nil {
				t.Fatalf("SECURE: %+v", s)
			}
		})
	}
}

// S2. The owner is told, reliably: a share given on its acceptance carries
// the owner's notice (joined_notice) on every read of the owner's list,
// days later too, until the owner dismisses it (POST .../dismiss), after
// which it stays gone; Stop sharing takes it away as well. The grantee
// never sees it, nobody else can dismiss it, and a share the owner
// confirmed has none.
func TestJoinedNoticeUntilDismissed(t *testing.T) {
	w := sharingSetup(t, false)
	a, tokA := w.invite(trm, "terminal.viewer", cptest.Bob.Email)
	shareOf(t, func() *cptest.Response { r, _, _ := w.acceptWith(w.bob, tokA, "", succeeded); return r }())
	b, tokB := w.invite(trm2, "terminal.viewer", cptest.Bob.Email)
	shareOf(t, func() *cptest.Response { r, _, _ := w.acceptWith(w.bob, tokB, "", succeeded); return r }())
	link, tokL := w.invite(trm3, "terminal.viewer", "")
	shareOf(t, func() *cptest.Response { r, _, _ := w.acceptWith(w.bob, tokL, "", nil); return r }())
	if r, _ := w.confirm(w.alice, link.ID, succeeded); r.Status != http.StatusOK {
		t.Fatalf("confirm: %d %s", r.Status, r.Body)
	}
	w.h.Clock.Advance(3 * 24 * time.Hour)
	w.alice.Login("idp", cptest.Alice.Subject)
	w.bob.Login("idp", cptest.Bob.Subject)
	for _, id := range []string{a.ID, b.ID} {
		if v := w.ownerView(id); !v.JoinedNotice || v.State != "active" {
			t.Fatalf("days later, the notice of %s: %+v", id, v)
		}
	}
	if v := w.ownerView(link.ID); v.JoinedNotice {
		t.Fatalf("a share the owner confirmed has a notice %+v", v)
	}
	shared := cptest.Body[wire.SharedListResponse](t, w.bob.Do(http.MethodGet, "/v1/shared", nil), "shared.list.response")
	for _, s := range shared.Shares {
		if s.JoinedNotice {
			t.Fatalf("the grantee sees the owner's notice %+v", s)
		}
	}
	if r := w.bob.Do(http.MethodPost, "/v1/shares/"+a.ID+"/dismiss", nil); r.Status != http.StatusNotFound {
		t.Fatalf("the grantee dismisses the owner's notice: %d %s", r.Status, r.Body)
	}
	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+a.ID+"/dismiss", nil); r.Status != http.StatusNoContent {
		t.Fatalf("dismiss: %d %s", r.Status, r.Body)
	}
	if v := w.ownerView(a.ID); v.JoinedNotice || v.State != "active" {
		t.Fatalf("after dismiss %+v", v)
	}
	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+a.ID+"/dismiss", nil); r.Status != http.StatusNotFound {
		t.Fatalf("a second dismiss: %d %s", r.Status, r.Body)
	}
	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+link.ID+"/dismiss", nil); r.Status != http.StatusNotFound {
		t.Fatalf("dismiss with no notice: %d %s", r.Status, r.Body)
	}
	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+b.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("Stop sharing: %d %s", r.Status, r.Body)
	}
	if v := w.ownerView(b.ID); v.JoinedNotice {
		t.Fatalf("after Stop sharing %+v", v)
	}
}
