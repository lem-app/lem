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
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/entitlements"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The sharing review's findings (PR #191, "Review fixes"), each with the
// test that failed without its fix.

// ownerView is the share as Alice's sharing list shows it.
func (w *sworld) ownerView(id string) wire.ShareView {
	w.t.Helper()
	l := cptest.Body[wire.ShareListResponse](w.t, w.alice.Do(http.MethodGet, "/v1/shares", nil), "share.list.response")
	for _, s := range l.Shares {
		if s.ID == id {
			return s
		}
	}
	w.t.Fatalf("%s is not in Alice's list", id)
	return wire.ShareView{}
}

func seen(v wire.ShareView) map[string]any {
	return map[string]any{"grantee_id": v.GranteeID, "role": v.Role, "lifetime": v.Lifetime}
}

func (w *sworld) exec(q string, args ...any) {
	w.t.Helper()
	if _, err := w.h.Core.DB.SQL().Exec(q, args...); err != nil {
		w.t.Fatal(err)
	}
}

func (w *sworld) login(issuer, sub string) (*cptest.Browser, string) {
	b := w.h.NewBrowser()
	b.Login(issuer, sub)
	_, _, id := b.Me()
	return b, id
}

// M1. SECURE: the confirm names what the owner's screen showed (grantee,
// role, lifetime): a share whose grantee or role changed after the owner
// looked, or a body naming another lifetime, is conflict, and nothing
// reaches the engine; and a change that lands after the engine granted,
// before the activation, is refused by the activation itself (the grant
// revoked at once, the share not active).
func TestConfirmBindsWhatTheOwnerSaw(t *testing.T) {
	w := sharingSetup(t, false)
	_, carolID := w.login("idp", cptest.Carol.Subject)
	sv, tok := w.invite(trm, "terminal.viewer", "")
	w.accept(w.bob, tok)
	view := w.ownerView(sv.ID)
	if view.GranteeID != w.bobID {
		t.Fatalf("Alice sees %+v", view)
	}
	for _, c := range []struct{ name, set, back string }{
		{"the grantee changed", "UPDATE shares SET grantee_user_id = '" + carolID + "' WHERE id = ?",
			"UPDATE shares SET grantee_user_id = '" + w.bobID + "' WHERE id = ?"},
		{"the role changed", "UPDATE shares SET role = 'terminal.typist' WHERE id = ?",
			"UPDATE shares SET role = 'terminal.viewer' WHERE id = ?"},
		{"the lifetime changed", "UPDATE shares SET lifetime = 2592000 WHERE id = ?",
			"UPDATE shares SET lifetime = 604800 WHERE id = ?"},
	} {
		w.exec(c.set, sv.ID)
		if r, _ := w.confirmWith(w.alice, sv.ID, seen(view), nil); r.Status != http.StatusConflict || r.Error() != "conflict" {
			t.Fatalf("SECURE: confirm when %s: %d %s", c.name, r.Status, r.Body)
		}
		w.ctl.Quiet(150 * time.Millisecond) // nothing minted, nothing sent
		w.exec(c.back, sv.ID)
	}
	other := seen(view)
	other["lifetime"] = 3600
	if r, _ := w.confirmWith(w.alice, sv.ID, other, nil); r.Status != http.StatusConflict {
		t.Fatalf("SECURE: a body naming another lifetime: %d %s", r.Status, r.Body)
	}
	w.ctl.Quiet(150 * time.Millisecond)
	if s := w.stored(sv.ID); s.State != store.ShareAccepted {
		t.Fatalf("a refused confirm changed it %+v", s)
	}

	// The grantee changes between the engine's grant and the activation.
	w.h.Core.Hub.BeforeActivate(func(ctx context.Context, id string) context.Context {
		w.exec("UPDATE shares SET grantee_user_id = '"+carolID+"' WHERE id = ?", id)
		return ctx
	})
	r, doc := w.confirmWith(w.alice, sv.ID, seen(view), succeeded)
	w.h.Core.Hub.BeforeActivate(func(ctx context.Context, _ string) context.Context { return ctx })
	if doc.Args.Grantee.Sub != w.bobID {
		t.Fatalf("SECURE: share.grant names %+v, the owner saw Bob", doc.Args.Grantee)
	}
	if r.Status != http.StatusConflict {
		t.Fatalf("SECURE: activated after its grantee changed: %d %s", r.Status, r.Body)
	}
	if g, _ := revocations(w.ctl, 300*time.Millisecond); !slices.Contains(g, sv.ID) {
		t.Fatalf("SECURE: the engine's grant for Bob is not revoked: %v", g)
	}
	if s := w.stored(sv.ID); s.State != store.ShareAccepted || s.GrantedAt != nil {
		t.Fatalf("SECURE: %+v", s)
	}

	// What the owner saw, still so: granted.
	w.exec("UPDATE shares SET grantee_user_id = '"+w.bobID+"' WHERE id = ?", sv.ID)
	if r, _ := w.confirmWith(w.alice, sv.ID, seen(view), succeeded); r.Status != http.StatusOK {
		t.Fatalf("confirm: %d %s", r.Status, r.Body)
	}
}

// M3. SECURE: two confirms of one share at once send one share.grant: the
// second is conflict while the first is in flight, the first activates
// the share, and the engine's grant is never revoked. A retry after a
// timeout is still a confirm of its own (TestShareConfirmEngineAnswers).
func TestConcurrentConfirms(t *testing.T) {
	w := sharingSetup(t, false)
	sv, tok := w.invite(trm, "terminal.viewer", "")
	w.accept(w.bob, tok)
	body := w.terms(sv.ID)
	first, second := make(chan *cptest.Response, 1), make(chan *cptest.Response, 1)
	go func() { first <- w.alice.Do(http.MethodPost, "/v1/shares/"+sv.ID+"/confirm", body) }()
	reqs := []*wire.OperationRequestMsg{cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait)}
	go func() { second <- w.alice.Do(http.MethodPost, "/v1/shares/"+sv.ID+"/confirm", body) }()
	var r2 *cptest.Response
	select {
	case r2 = <-second:
	case <-time.After(500 * time.Millisecond):
	}
	for _, v := range collect(w.ctl, 300*time.Millisecond) {
		if req, ok := v.(*wire.OperationRequestMsg); ok {
			reqs = append(reqs, req)
		}
	}
	for _, req := range reqs {
		raw, _ := protocol.DecodeBase64URL(req.Request)
		v, err := wire.Decode(wire.ChanOperation, "", raw)
		if err != nil {
			t.Fatal(err)
		}
		res := succeeded(v.(*wire.ShareGrant))
		res.Envelope, res.RequestID = cptest.Env(), req.ID
		w.ctl.Send(res)
	}
	r1 := <-first
	if r2 == nil {
		r2 = <-second
	}
	if len(reqs) != 1 {
		t.Errorf("SECURE: %d share.grant sent for one share", len(reqs))
	}
	if r1.Status != http.StatusOK || r2.Status != http.StatusConflict || r2.Error() != "conflict" {
		t.Errorf("SECURE: the confirms: %d %s; %d %s", r1.Status, r1.Body, r2.Status, r2.Body)
	}
	if g, _ := revocations(w.ctl, 300*time.Millisecond); slices.Contains(g, sv.ID) {
		t.Errorf("SECURE: the share's grant was revoked: %v", g)
	}
	if s := w.stored(sv.ID); s.State != store.ShareActive {
		t.Fatalf("SECURE: the share %+v", s)
	}
}

// SECURE: of two confirms at once, the one that read the share (accepted)
// before the other activated it, and was marked in flight only after the
// other ended, sends no share.grant: it is conflict, as for a share
// already active. Without the re-read under the mark it sent a second
// share.grant, renewing the grant on the engine to its own not_after (past
// the one recorded), and answered 200 (the probe's accept-confirm,
// intermittently).
func TestConfirmAfterAnotherConfirmEnded(t *testing.T) {
	w := sharingSetup(t, false)
	sv, tok := w.invite(trm, "terminal.viewer", "")
	w.accept(w.bob, tok)
	body := w.terms(sv.ID)
	hook, reached, release := stall(t)
	w.h.Core.Hub.BeforeConfirm(hook)
	late := make(chan *cptest.Response, 1)
	go func() { late <- w.alice.Do(http.MethodPost, "/v1/shares/"+sv.ID+"/confirm", body) }()
	select {
	case <-reached:
	case <-time.After(wait):
		t.Fatal("the late confirm never reached the mark")
	}
	// The other confirm runs to its end: one share.grant, active.
	if r, _ := w.confirmWith(w.alice, sv.ID, body, succeeded); r.Status != http.StatusOK {
		t.Fatalf("the other confirm: %d %s", r.Status, r.Body)
	}
	release()
	var grants int
	var revoked []string
	var r *cptest.Response
	deadline := time.After(2 * wait)
	for r == nil {
		select {
		case r = <-late:
		case <-deadline:
			t.Fatal("the late confirm never answered")
		default:
			switch m := w.ctl.Recv(50 * time.Millisecond).(type) {
			case *wire.PolicyRevoke:
				revoked = append(revoked, m.Grants...)
			case *wire.OperationRequestMsg:
				grants++
				raw, _ := protocol.DecodeBase64URL(m.Request)
				v, err := wire.Decode(wire.ChanOperation, "", raw)
				if err != nil {
					t.Fatal(err)
				}
				res := succeeded(v.(*wire.ShareGrant)) // the engine renews, as it does
				res.Envelope, res.RequestID = cptest.Env(), m.ID
				w.ctl.Send(res)
			}
		}
	}
	if grants != 0 {
		t.Errorf("SECURE: the late confirm sent %d share.grant for a share another confirm activated", grants)
	}
	if r.Status != http.StatusConflict || r.Error() != "conflict" {
		t.Errorf("SECURE: the late confirm: %d %s, want 409 conflict", r.Status, r.Body)
	}
	g, _ := revocations(w.ctl, 300*time.Millisecond)
	if g = append(revoked, g...); slices.Contains(g, sv.ID) {
		t.Errorf("SECURE: the share's grant was revoked: %v", g)
	}
	if s := w.stored(sv.ID); s.State != store.ShareActive {
		t.Fatalf("the share %+v", s)
	}
}

// stall holds the first call of a hook until release, from the test's
// goroutine: reached is closed when it is held. release is also a cleanup,
// so that a test that stops early frees the handler.
func stall(t *testing.T) (hook func(string), reached chan struct{}, release func()) {
	reached, goOn := make(chan struct{}), make(chan struct{})
	release = sync.OnceFunc(func() { close(goOn) })
	t.Cleanup(release)
	var held atomic.Bool
	return func(string) {
		if held.CompareAndSwap(false, true) {
			close(reached)
			<-goOn
		}
	}, reached, release
}

// SECURE: the owner declines an accepted share in one tab while she
// confirms it in another, and the confirm lands first (between the
// decline's read of the share and its end of it): the share is revoked,
// its grant revoked on the engine, not left active behind a 204. Before,
// the decline was decided on the state read (accepted), the store refused
// it as the share was active by then, and that conflict was answered as a
// share already ended.
func TestStopSharingWhileAConfirmLands(t *testing.T) {
	w := sharingSetup(t, false)
	sv, tok := w.invite(trm, "terminal.viewer", "")
	w.accept(w.bob, tok)
	hook, reached, release := stall(t)
	w.h.Core.Hub.BeforeEnd(hook)
	end := make(chan *cptest.Response, 1)
	go func() { end <- w.alice.Do(http.MethodPost, "/v1/shares/"+sv.ID+"/revoke", nil) }()
	select {
	case <-reached:
	case <-time.After(wait):
		t.Fatal("the decline never read the share")
	}
	if r, _ := w.confirm(w.alice, sv.ID, succeeded); r.Status != http.StatusOK {
		t.Fatalf("the confirm: %d %s", r.Status, r.Body)
	}
	release()
	var r *cptest.Response
	select {
	case r = <-end:
	case <-time.After(2 * wait):
		t.Fatal("the decline never answered")
	}
	if r.Status != http.StatusNoContent {
		t.Fatalf("the decline: %d %s", r.Status, r.Body)
	}
	if s := w.stored(sv.ID); s.State != store.ShareRevoked {
		t.Errorf("SECURE: after the owner ended it the share is %s", s.State)
	}
	if g, _ := revocations(w.ctl, 500*time.Millisecond); !slices.Contains(g, sv.ID) {
		t.Errorf("SECURE: the engine's grant was not revoked: %v", g)
	}
}

// SECURE: the owner's active-shares limit holds for two shares confirmed
// at once: both pass the count at the start of the confirm (none active),
// and the one activated second is refused by the count in its activation's
// transaction, limit_reached, its grant revoked at once. Before, the
// limit was counted only before the grant, and both became active.
func TestActiveSharesLimitAtActivation(t *testing.T) {
	w := sharingSetup(t, false, cptest.WithPlans(plan(map[string]string{"shares": "1"})))
	sa, tokA := w.invite(trm, "terminal.viewer", "")
	w.accept(w.bob, tokA)
	sb, tokB := w.invite(trm2, "terminal.viewer", "")
	w.accept(w.bob, tokB)
	hook, reached, release := stall(t)
	w.h.Core.Hub.BeforeConfirm(hook)
	late := make(chan *cptest.Response, 1)
	go func() { late <- w.alice.Do(http.MethodPost, "/v1/shares/"+sb.ID+"/confirm", w.terms(sb.ID)) }()
	select {
	case <-reached:
	case <-time.After(wait):
		t.Fatal("the confirm of B never passed its count")
	}
	if r, _ := w.confirm(w.alice, sa.ID, succeeded); r.Status != http.StatusOK {
		t.Fatalf("the confirm of A: %d %s", r.Status, r.Body)
	}
	release()
	// B's share.grant: the engine grants it.
	req := cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait)
	raw, _ := protocol.DecodeBase64URL(req.Request)
	v, err := wire.Decode(wire.ChanOperation, "", raw)
	if err != nil {
		t.Fatal(err)
	}
	res := succeeded(v.(*wire.ShareGrant))
	res.Envelope, res.RequestID = cptest.Env(), req.ID
	w.ctl.Send(res)
	var r *cptest.Response
	select {
	case r = <-late:
	case <-time.After(2 * wait):
		t.Fatal("the confirm of B never answered")
	}
	if r.Status != http.StatusTooManyRequests || r.Error() != "limit_reached" || limitOf(t, r) != "shares" {
		t.Errorf("SECURE: the confirm of B past the limit: %d %s", r.Status, r.Body)
	}
	if s := w.stored(sb.ID); s.State == store.ShareActive {
		t.Errorf("SECURE: B is active past the limit of one")
	}
	if g, _ := revocations(w.ctl, 500*time.Millisecond); !slices.Contains(g, sb.ID) {
		t.Errorf("SECURE: B's grant on the engine was not revoked: %v", g)
	}
	if s := w.stored(sa.ID); s.State != store.ShareActive {
		t.Errorf("A: %s", s.State)
	}
}

// M3. SECURE: a confirm whose activation is refused because the share was
// activated meanwhile, on the same terms (another control plane's
// confirm), keeps the engine's grant: it reads the share again and
// revokes only a grant the share does not hold.
func TestConfirmActivatedMeanwhileKeepsTheGrant(t *testing.T) {
	w := sharingSetup(t, false)
	sv, tok := w.invite(trm, "terminal.viewer", "")
	w.accept(w.bob, tok)
	w.h.Core.Hub.BeforeActivate(func(ctx context.Context, id string) context.Context {
		s := w.stored(id)
		now := w.h.Clock.Now()
		if _, err := w.h.Core.DB.Activate(context.Background(), id, w.aliceID, s.Terms(), now, now.Add(time.Hour),
			store.Unlimited, store.From{}); err != nil {
			t.Error(err)
		}
		return ctx
	})
	r, _ := w.confirm(w.alice, sv.ID, succeeded)
	w.h.Core.Hub.BeforeActivate(func(ctx context.Context, _ string) context.Context { return ctx })
	if r.Status != http.StatusOK || cptest.Body[wire.ShareResponse](t, r, "share.response").Share.State != "active" {
		t.Fatalf("confirm: %d %s", r.Status, r.Body)
	}
	if g, _ := revocations(w.ctl, 300*time.Millisecond); slices.Contains(g, sv.ID) {
		t.Fatalf("SECURE: an active share's grant was revoked: %v", g)
	}
	if s := w.stored(sv.ID); s.State != store.ShareActive {
		t.Fatalf("%+v", s)
	}
}

// collect is every message s gets within d.
func collect(s *cptest.Socket, d time.Duration) []any {
	var out []any
	deadline := time.Now().Add(d)
	for {
		v := s.Recv(time.Until(deadline))
		if v == nil {
			return out
		}
		out = append(out, v)
	}
}

// M2. SECURE: an email is shown to the other party only when a provider
// trusted for email verified it, the rule invitations are matched by: Bob
// at a provider that asserts email_verified but is not trusted for email
// is shown to Alice by name and provider, with no email; and the same for
// an owner whose account is at such a provider, to the invitee.
func TestEmailShownOnlyWhenTrusted(t *testing.T) {
	w := sharingSetup(t, false)
	bobOther, _ := w.login("other", cptest.Bob.Subject)
	sv, tok := w.invite(trm, "terminal.viewer", "")
	acc := w.accept(bobOther, tok)
	if acc.GranteeEmail != "" {
		t.Fatalf("SECURE: Bob's own view names an untrusted email %q", acc.GranteeEmail)
	}
	v := w.ownerView(sv.ID)
	if v.GranteeName != "Bob" || v.GranteeProvider != "Other" || v.GranteeEmail != "" {
		t.Fatalf("SECURE: Alice sees an untrusted email: %+v", v)
	}
	// A trusted one is shown.
	_, tok2 := w.invite(trm2, "terminal.viewer", "")
	if a := w.accept(w.bob, tok2); a.OwnerEmail != cptest.Alice.Email {
		t.Fatalf("a trusted owner email: %+v", a)
	}
	// The owner's account at a provider not trusted for email.
	w.exec("UPDATE users SET issuer = ? WHERE id = ?", w.h.Other.Issuer(), w.aliceID)
	_, tok3 := w.invite(trm3, "terminal.viewer", "")
	look := invitation(w.bob, "lookup", tok3, "")
	if lv := cptest.Body[wire.ShareResponse](t, look, "share.response").Share; lv.OwnerEmail != "" || lv.OwnerProvider != "Other" {
		t.Fatalf("SECURE: the invitee sees an untrusted owner email: %+v", lv)
	}
}

// L1. SECURE: once a share is final neither party sees the other's email,
// and 30 days after it ended the owner sees only the grantee's ID: not
// what the account is now called, for someone who held the share or who
// merely declined a link.
func TestEndedSharesForgetThePerson(t *testing.T) {
	w := sharingSetup(t, false)
	s := w.share(trm, "terminal.viewer")
	if v := w.ownerView(s.ID); v.GranteeEmail != cptest.Bob.Email {
		t.Fatalf("an active share: %+v", v)
	}
	if r := w.bob.Do(http.MethodPost, "/v1/shares/"+s.ID+"/leave", nil); r.Status != http.StatusNoContent {
		t.Fatalf("leave: %d %s", r.Status, r.Body)
	}
	carol, _ := w.login("idp", cptest.Carol.Subject)
	dv, dtok := w.invite(trm2, "terminal.viewer", "")
	if r := invitation(carol, "decline", dtok, ""); r.Status != http.StatusNoContent {
		t.Fatalf("decline: %d %s", r.Status, r.Body)
	}
	left := w.ownerView(s.ID)
	if left.GranteeName != "Bob" || left.GranteeEmail != "" || left.GranteeID != w.bobID {
		t.Fatalf("SECURE: a left share shows the ex-grantee's email: %+v", left)
	}
	if d := w.ownerView(dv.ID); d.GranteeName != "Carol" || d.GranteeID == "" {
		t.Fatalf("a declined link shows the decliner's name: %+v", d)
	}
	shared := cptest.Body[wire.SharedListResponse](t, w.bob.Do(http.MethodGet, "/v1/shared", nil), "shared.list.response")
	if len(shared.Shares) != 1 || shared.Shares[0].OwnerEmail != "" || shared.Shares[0].OwnerName != "Alice" {
		t.Fatalf("SECURE: Bob's ended share shows the owner's email: %+v", shared.Shares)
	}
	w.h.Clock.Advance(store.PersonShownAfterEnd + time.Minute)
	w.alice.Login("idp", cptest.Alice.Subject)
	for _, id := range []string{s.ID, dv.ID} {
		v := w.ownerView(id)
		if v.GranteeID == "" || v.GranteeName != "" || v.GranteeEmail != "" || v.GranteeProvider != "" || v.GranteeSince != nil {
			t.Fatalf("SECURE: 30 days on, the owner still sees the person: %+v", v)
		}
	}
}

// L2. SECURE: presence names only the owner and the grantees of active
// shares of that terminal: a snapshot that claims Carol (no share), Bob
// on a terminal not shared with him, or an unknown subject is attached
// gets unnamed entries, with no user ID, for the owner and the grantee
// alike. Participants see each other: once Carol holds a share of the
// terminal too, Bob sees her by name.
func TestPresenceNamesOnlyParties(t *testing.T) {
	w := sharingSetup(t, false)
	carol, carolID := w.login("idp", cptest.Carol.Subject)
	s := w.share(trm, "terminal.viewer")
	lying := func(grants ...wire.ShareItem) {
		w.seq++
		w.m.SnapshotV2(t, w.ctl, w.seq, grants, []wire.Attachment{
			{Resource: trm, Sub: w.aliceID, Mode: "control"}, {Resource: trm, Sub: w.bobID, Mode: "view"},
			{Resource: trm, Sub: carolID, Mode: "control"}, {Resource: trm2, Sub: w.bobID, Mode: "control"},
			{Resource: trm, Sub: "u_01JDX5Q0Z8K3M4N5P6R7S8T9X0", Mode: "view"}},
			cptest.Terminal(trm), cptest.Terminal(trm2), cptest.Terminal(trm3))
	}
	lying(item(s))
	names := func(p wire.PresenceResponse) string {
		var out []string
		for _, x := range p.AttachedBy {
			n := x.Name
			if n == "" && x.UserID == "" {
				n = "?"
			} else if n == "" || x.UserID == "" {
				t.Fatalf("SECURE: a half-named entry %+v", x)
			}
			out = append(out, x.Resource[len(x.Resource)-2:]+":"+n)
		}
		return strings.Join(out, " ")
	}
	own := cptest.Body[wire.PresenceResponse](t, w.alice.Do(http.MethodGet, "/v1/machines/"+w.m.ID+"/presence", nil), "presence.response")
	end := trm[len(trm)-2:]
	if got, want := names(own), end+":Alice "+end+":Bob "+end+":? "+trm2[len(trm2)-2:]+":? "+end+":?"; got != want {
		t.Fatalf("SECURE: Alice's presence %q, want %q", got, want)
	}
	theirs := cptest.Body[wire.PresenceResponse](t, w.bob.Do(http.MethodGet, "/v1/shared/"+s.ID+"/presence", nil), "presence.response")
	if got, want := names(theirs), end+":Alice "+end+":Bob "+end+":? "+end+":?"; got != want {
		t.Fatalf("SECURE: Bob's presence %q, want %q", got, want)
	}
	// Carol holds a share of the terminal too.
	cv, ctok := w.invite(trm, "terminal.viewer", "")
	w.accept(carol, ctok)
	r, _ := w.confirm(w.alice, cv.ID, succeeded)
	cs := cptest.Body[wire.ShareResponse](t, r, "share.response").Share
	lying(item(s), item(cs))
	theirs = cptest.Body[wire.PresenceResponse](t, w.bob.Do(http.MethodGet, "/v1/shared/"+s.ID+"/presence", nil), "presence.response")
	if got, want := names(theirs), end+":Alice "+end+":Bob "+end+":Carol "+end+":?"; got != want {
		t.Fatalf("Bob's presence with Carol a participant %q, want %q", got, want)
	}
}

// L3. SECURE: a share revoked after a guest connection's decision and
// before it is recorded (where Stop sharing finds no connection to close)
// is seen by the read after the record: not_found, no connection kept,
// the permit revoked on the engine.
func TestGuestConnectionRevokedWhileMinted(t *testing.T) {
	w := sharingSetup(t, false)
	s := w.share(trm, "terminal.viewer")
	hub := w.h.Core.Hub
	hub.GuestMinted(func() {
		if _, err := w.h.Core.DB.Revoke(context.Background(), s.ID, w.aliceID, w.h.Clock.Now(), store.From{}); err != nil {
			t.Error(err)
		}
	})
	before := hub.Conns()
	r := w.bob.GuestConnection(s.ID, w.m.ID, trm, "auto")
	hub.GuestMinted(func() {})
	if r.Status != http.StatusNotFound {
		t.Fatalf("SECURE: a guest connection under a share revoked meanwhile: %d %s", r.Status, r.Body)
	}
	if hub.Conns() != before {
		t.Fatalf("SECURE: the connection was kept")
	}
	if _, permits := revocations(w.ctl, 300*time.Millisecond); len(permits) == 0 {
		t.Fatalf("SECURE: the minted permit is not revoked")
	}
}

// L7. SECURE: guest connections created and never opened stop counting
// toward the owner's limit after a short grace, so a grantee cannot hold
// the terminal's places with connections that do nothing; and the limit
// holds again at connection.open, so those created after the grace cannot
// all be opened past it.
func TestGuestLimitCountsOpenedConnections(t *testing.T) {
	w := sharingSetup(t, false, cptest.WithPlans(plan(map[string]string{"guest_connections": "1"})))
	s := w.share(trm, "terminal.viewer")
	conn := func() *cptest.Response { return w.bob.GuestConnection(s.ID, w.m.ID, trm, "auto") }
	r1 := conn()
	if r1.Status != http.StatusCreated {
		t.Fatalf("the first: %d %s", r1.Status, r1.Body)
	}
	if r := conn(); r.Status != http.StatusTooManyRequests || r.Error() != "limit_reached" {
		t.Fatalf("SECURE: within the grace: %d %s", r.Status, r.Body)
	}
	time.Sleep(cptest.FastTiming.GuestOpenGrace + 100*time.Millisecond)
	r3 := conn()
	if r3.Status != http.StatusCreated {
		t.Fatalf("SECURE: an unopened connection holds the limit past the grace: %d %s", r3.Status, r3.Body)
	}
	c1 := cptest.Body[wire.ConnectionCreateResponse](t, r1, "connection.create.response")
	c3 := cptest.Body[wire.ConnectionCreateResponse](t, r3, "connection.create.response")
	sig := w.bob.Signal()
	sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: c3.CID})
	if req := cptest.Expect[wire.ConnectionRequest](t, w.ctl, wait); req.CID != c3.CID {
		t.Fatalf("connection.request %+v", req)
	}
	sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: c1.CID})
	if e := cptest.Expect[wire.BrowserConnectionError](t, sig, wait); e.CID != c1.CID {
		t.Fatalf("SECURE: a second connection opened past the limit: %+v", e)
	}
	if _, permits := revocations(w.ctl, 300*time.Millisecond); !slices.Contains(permits, jti(t, c1.Permit)) {
		t.Fatalf("SECURE: the refused connection's permit is not revoked: %v", permits)
	}
}

// L5. SECURE: refused invitation attempts are audited, bounded: one
// share.invitation_refused for the first refusal in the user's window and
// one for the refusal that reaches the limit (after it nothing counts),
// whatever the number of attempts.
func TestInvitationRefusalsAudited(t *testing.T) {
	w := sharingSetup(t, false)
	carol, carolID := w.login("idp", cptest.Carol.Subject)
	_, tok := w.invite(trm, "terminal.viewer", "someone@example.test")
	if r := invitation(carol, "accept", tok, ""); r.Status != http.StatusForbidden {
		t.Fatalf("a mismatch: %d %s", r.Status, r.Body)
	}
	for range 20 {
		invitation(carol, "lookup", protocol.EncodeBase64URL(token.Random(32)), "")
	}
	evs, err := w.h.Core.DB.AuditEvents(t.Context(), audit.ShareInvitationRefused)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, e := range evs {
		if e.ActorID != carolID {
			t.Fatalf("an event for another actor %+v", e)
		}
		got = append(got, e.Reason)
	}
	if strings.Join(got, " ") != "invitation_mismatch=1 not_found=10" {
		t.Fatalf("SECURE: share.invitation_refused %q", got)
	}
}

// L6. SECURE: one owner cannot crowd Bob's invitations: at most three of
// the shown ones are any one owner's (the newest), and the total counts
// them all.
func TestInvitationsNotCrowdedByOneOwner(t *testing.T) {
	w := sharingSetup(t, false)
	carol, _ := w.login("idp", cptest.Carol.Subject)
	cm := cptest.EnrollMachine(t, carol, w.h.NewEngine("192.0.2.11")).Sharing()
	cctl := cm.Connect(t, w.h)
	cm.SnapshotV2(t, cctl, 1, nil, nil, cptest.Terminal(trm))
	var alices []string
	for range 5 {
		s, _ := w.invite(trm, "terminal.viewer", cptest.Bob.Email)
		alices = append(alices, s.ID)
		w.h.Clock.Advance(time.Second)
	}
	r := carol.Do(http.MethodPost, "/v1/shares", map[string]any{"machine_id": cm.ID, "resource": trm,
		"role": "terminal.viewer", "email": cptest.Bob.Email})
	if r.Status != http.StatusCreated {
		t.Fatalf("Carol's invitation: %d %s", r.Status, r.Body)
	}
	carols := cptest.Body[wire.ShareCreateResponse](t, r, "share.create.response").Share.ID
	shared := cptest.Body[wire.SharedListResponse](t, w.bob.Do(http.MethodGet, "/v1/shared", nil), "shared.list.response")
	var ids []string
	for _, s := range shared.Shares {
		ids = append(ids, s.ID)
	}
	want := []string{carols, alices[4], alices[3], alices[2]}
	if !slices.Equal(ids, want) || shared.InvitationsTotal != 6 {
		t.Fatalf("SECURE: Bob's invitations %v (total %d), want %v of 6", ids, shared.InvitationsTotal, want)
	}
}

// csam (ADR-0011 §12.3, carried). SECURE: two colluding parties to
// shares who report each other as much as every limit lets them, hour
// after hour (Bob's reports naming Alice, the subject of the honest
// report too), leave a third party's csam report about Alice, from
// another network, stored with its text whole: csam
// reports are held only by their own reporter's and network's limits,
// never by a subject's daily figure or the daily cap others can fill.
func TestCSAMReportsNotCrowdedOut(t *testing.T) {
	w := sharingSetup(t, false)
	s := w.share(trm, "terminal.viewer")
	s3 := w.share(trm3, "terminal.viewer")
	carol, carolID := w.login("idp", cptest.Carol.Subject)
	_, ctok := w.invite(trm2, "terminal.viewer", "")
	cs := w.accept(carol, ctok)
	report := func(b *cptest.Browser, ip, share string) *cptest.Response {
		return b.DoHeader(http.MethodPost, "/v1/reports", map[string]string{"share_id": share, "reason": "csam",
			"text": "what I saw"}, http.Header{"X-Real-Ip": {ip}, "Origin": {b.Origin}})
	}
	colluders := []struct {
		b         *cptest.Browser
		ip, share string
		n         int
	}{{b: w.alice, ip: "198.51.100.7", share: s.ID}, {b: w.bob, ip: "198.18.0.7", share: s3.ID}}
	for round := range 3 {
		if round > 0 {
			w.h.Clock.Advance(61 * time.Minute) // the hourly limits free
			w.alice.Me()
			w.bob.Me()
			carol.Me()
		}
		for i := range colluders {
			c := &colluders[i]
			for range 12 {
				if r := report(c.b, c.ip, c.share); r.Status == http.StatusCreated {
					c.n++
				} else if r.Status != http.StatusTooManyRequests {
					t.Fatalf("a colluder's report: %d %s", r.Status, r.Body)
				}
			}
		}
	}
	if r := report(carol, "203.0.113.9", cs.ID); r.Status != http.StatusCreated {
		t.Fatalf("SECURE: an honest party's csam report after two colluders: %d %s", r.Status, r.Body)
	}
	rs, err := w.h.Core.DB.Reports(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	stored := false
	for _, r := range rs {
		if r.ReporterUserID == carolID && r.Reason == "csam" && r.Text == "what I saw" && r.SubjectUserID == w.aliceID {
			stored = true
		}
	}
	if !stored {
		t.Fatalf("SECURE: the honest party's csam report is not stored whole")
	}
	for _, c := range colluders {
		if c.n != 3 {
			t.Errorf("a colluder stored %d csam reports in a day, want 3", c.n)
		}
	}
}

// limitOf is the limit a limit_reached refusal names ("" none).
func limitOf(t *testing.T, r *cptest.Response) string {
	t.Helper()
	v, err := wire.Decode(wire.ChanHTTP, "problem", r.Body)
	if err != nil {
		t.Fatalf("not a problem the contract takes: %v %s", err, r.Body)
	}
	return v.(*wire.Problem).Limit
}

// N1. SECURE: a request abandoned right after the engine granted still
// records the grant: the activation runs without the request's context,
// so the share ends active and the engine's grant is not revoked.
func TestConfirmSurvivesCancelAfterGrant(t *testing.T) {
	w := sharingSetup(t, false)
	sv, tok := w.invite(trm, "terminal.viewer", "")
	w.accept(w.bob, tok)
	w.h.Core.Hub.BeforeActivate(func(ctx context.Context, _ string) context.Context {
		c, cancel := context.WithCancel(ctx)
		cancel() // the page went away with the engine's answer in flight
		return c
	})
	r, _ := w.confirm(w.alice, sv.ID, succeeded)
	w.h.Core.Hub.BeforeActivate(func(ctx context.Context, _ string) context.Context { return ctx })
	if g, _ := revocations(w.ctl, 300*time.Millisecond); slices.Contains(g, sv.ID) {
		t.Fatalf("SECURE: the grant was revoked (tombstoned) for an abandoned request: %v", g)
	}
	if s := w.stored(sv.ID); s.State != store.ShareActive || r.Status != http.StatusOK {
		t.Fatalf("SECURE: an abandoned confirm left %+v (%d %s)", s, r.Status, r.Body)
	}
}

// N1. SECURE: an activation that fails for no refusal (a database error)
// leaves the engine's grant alone and answers unavailable; the owner's
// retry then activates the share. A grant the control plane never
// activates is revoked by the share sweep once the hold ends, without
// waiting for the engine's next snapshot.
func TestConfirmActivationErrorKeepsTheGrant(t *testing.T) {
	w := sharingSetup(t, false)
	// The trigger is planted and removed on one connection of its own. Each
	// pooled connection caches the schema, and SQLite parses CREATE TRIGGER
	// against that cache: a connection idle since it last saw the trigger,
	// handed out after another one dropped it, refuses "already exists".
	ddl, err := w.h.Core.DB.SQL().Conn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ddl.Close() })
	trigger := func(on bool) {
		t.Helper()
		q := `DROP TRIGGER planted_fail`
		if on {
			q = `CREATE TRIGGER planted_fail BEFORE UPDATE OF state ON shares WHEN NEW.state = 'active'
				BEGIN SELECT RAISE(ABORT, 'planted'); END`
		}
		if _, err := ddl.ExecContext(t.Context(), q); err != nil {
			t.Fatal(err)
		}
	}
	sv, tok := w.invite(trm, "terminal.viewer", "")
	w.accept(w.bob, tok)
	trigger(true)
	if r, _ := w.confirm(w.alice, sv.ID, succeeded); r.Status != http.StatusServiceUnavailable || r.Error() != "unavailable" {
		t.Fatalf("an activation that failed: %d %s", r.Status, r.Body)
	}
	trigger(false)
	if g, _ := revocations(w.ctl, 300*time.Millisecond); slices.Contains(g, sv.ID) {
		t.Fatalf("SECURE: a database error revoked (tombstoned) the grant: %v", g)
	}
	if r, _ := w.confirm(w.alice, sv.ID, succeeded); r.Status != http.StatusOK {
		t.Fatalf("SECURE: the retry: %d %s", r.Status, r.Body)
	}
	if s := w.stored(sv.ID); s.State != store.ShareActive {
		t.Fatalf("after the retry %+v", s)
	}

	// No retry: reconciliation revokes the grant once the hold ends.
	sv2, tok2 := w.invite(trm2, "terminal.viewer", "")
	acc := w.accept(w.bob, tok2)
	trigger(true)
	r, doc := w.confirm(w.alice, sv2.ID, succeeded)
	trigger(false)
	if r.Status != http.StatusServiceUnavailable {
		t.Fatalf("an activation that failed: %d %s", r.Status, r.Body)
	}
	active := w.ownerView(sv.ID)
	held := wire.ShareItem{ID: sv2.ID, Resource: trm2, Grantee: wire.ShareGrantee{Kind: "user", Sub: acc.GranteeID},
		Role: "terminal.viewer", NotAfter: doc.Args.NotAfter}
	if g := w.snap(item(active), held); slices.Contains(g, sv2.ID) {
		t.Fatalf("SECURE: a held grant was revoked during the hold: %v", g)
	}
	// The share sweep revokes it when the hold ends, without waiting for
	// the engine's next snapshot.
	if g, _ := revocations(w.ctl, cptest.FastTiming.ConfirmHold+500*time.Millisecond); !slices.Contains(g, sv2.ID) {
		t.Fatalf("SECURE: a grant the control plane never activated is not revoked when the hold ends: %v", g)
	}
	if s := w.stored(sv2.ID); s.State != store.ShareAccepted {
		t.Fatalf("after the hold %+v", s)
	}
}

// N1. SECURE: a confirm abandoned while it waits for the engine revokes
// its operation permit (as the timeout does) and keeps the hold, so the
// owner's retry activates the share.
func TestConfirmCancelledWhileWaiting(t *testing.T) {
	w := sharingSetup(t, false)
	sv, tok := w.invite(trm, "terminal.viewer", "")
	w.accept(w.bob, tok)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan *cptest.Response, 1)
	body := w.terms(sv.ID)
	go func() { done <- w.alice.DoContext(ctx, http.MethodPost, "/v1/shares/"+sv.ID+"/confirm", body) }()
	req := cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait)
	cancel()
	<-done
	if _, permits := revocations(w.ctl, 500*time.Millisecond); !slices.Contains(permits, jti(t, req.Permit)) {
		t.Fatalf("SECURE: the abandoned confirm's operation permit is not revoked: %v", permits)
	}
	if r, _ := w.confirm(w.alice, sv.ID, succeeded); r.Status != http.StatusOK {
		t.Fatalf("the retry: %d %s", r.Status, r.Body)
	}
}

// N2. SECURE: one grantee holds at most two guest connections to a
// terminal (the engine's two attachments per person), counted as the
// terminal's limit is (open, or created within the grace), and checked
// again at connection.open: one grantee cannot use up the terminal's
// limit, and another grantee still connects.
func TestGuestConnectionsPerPerson(t *testing.T) {
	w := sharingSetup(t, false, cptest.WithPlans(plan(map[string]string{"guest_connections": "8"})))
	s := w.share(trm, "terminal.viewer")
	carol, _ := w.login("idp", cptest.Carol.Subject)
	cv, ctok := w.invite(trm, "terminal.viewer", "")
	w.accept(carol, ctok)
	if r, _ := w.confirm(w.alice, cv.ID, succeeded); r.Status != http.StatusOK {
		t.Fatalf("Carol's share: %d %s", r.Status, r.Body)
	}
	cs := w.stored(cv.ID)
	w.snap(item(s), wire.ShareItem{ID: cs.ID, Resource: trm, Grantee: wire.ShareGrantee{Kind: "user", Sub: cs.GranteeUserID},
		Role: "terminal.viewer", NotAfter: cs.NotAfter.UnixMilli()})
	conn := func() *cptest.Response { return w.bob.GuestConnection(s.ID, w.m.ID, trm, "auto") }
	r1, r2 := conn(), conn()
	if r1.Status != http.StatusCreated || r2.Status != http.StatusCreated {
		t.Fatalf("Bob's two: %d %d", r1.Status, r2.Status)
	}
	r3 := conn()
	if r3.Status != http.StatusTooManyRequests || limitOf(t, r3) != "guest_connections_per_person" {
		t.Fatalf("SECURE: Bob's third: %d %s", r3.Status, r3.Body)
	}
	if r := carol.GuestConnection(cv.ID, w.m.ID, trm, "auto"); r.Status != http.StatusCreated {
		t.Fatalf("SECURE: Carol is crowded out: %d %s", r.Status, r.Body)
	}
	time.Sleep(cptest.FastTiming.GuestOpenGrace + 100*time.Millisecond)
	r4 := conn()
	if r4.Status != http.StatusCreated {
		t.Fatalf("after the grace: %d %s", r4.Status, r4.Body)
	}
	sig := w.bob.Signal()
	for _, r := range []*cptest.Response{r1, r2} {
		c := cptest.Body[wire.ConnectionCreateResponse](t, r, "connection.create.response")
		sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: c.CID})
		if req := cptest.Expect[wire.ConnectionRequest](t, w.ctl, wait); req.CID != c.CID {
			t.Fatalf("connection.request %+v", req)
		}
	}
	c4 := cptest.Body[wire.ConnectionCreateResponse](t, r4, "connection.create.response")
	sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: c4.CID})
	if e := cptest.Expect[wire.BrowserConnectionError](t, sig, wait); e.CID != c4.CID {
		t.Fatalf("SECURE: Bob's third connection opened: %+v", e)
	}
}

// limit_reached names the limit, as the entitlements name it: each name
// the control plane sends is a key of entitlements.Keys (or the fixed
// per-person rule).
func TestLimitNamesAreEntitlementKeys(t *testing.T) {
	keys := map[string]bool{}
	for _, k := range entitlements.Keys {
		keys[k.Name] = true
	}
	for _, n := range []string{store.LimitInvitationsPerDay, store.LimitInvitationsPending, store.LimitPeoplePerResource,
		live.LimitActiveShares, live.LimitGuestConnections} {
		if !keys[n] {
			t.Errorf("limit %q is not an entitlements key", n)
		}
	}
}

// The dashboard learns from GET /v1/me whether sharing is on: sharing
// true with it on; with it off the member is absent (TestSharingOffIsNotFound).
func TestMeSaysSharing(t *testing.T) {
	w := sharingSetup(t, false)
	me := cptest.Body[wire.MeResponse](t, w.alice.Do(http.MethodGet, "/v1/me", nil), "me.response")
	if !me.Sharing {
		t.Fatalf("me with sharing on: %+v", me)
	}
}

// ---- reports on a link invitation ------------------------------------------------

// reportShare is b's POST /v1/reports naming share, with the invitation's
// link token when tok is not "".
func reportShare(b *cptest.Browser, share, tok, reason string) *cptest.Response {
	body := map[string]string{"share_id": share, "reason": reason, "text": "a link I did not ask for"}
	if tok != "" {
		body["token"] = tok
	}
	return b.Do(http.MethodPost, "/v1/reports", body)
}

func (w *sworld) storedReports() []store.Report {
	w.t.Helper()
	rs, err := w.h.Core.DB.Reports(w.t.Context())
	if err != nil {
		w.t.Fatal(err)
	}
	return rs
}

// A link invitation is what a scam sends, and the person who opened one
// is no party to it until they accept or decline. SECURE: signed in and
// holding the link, they report it with its token (without it, not_found
// as before): the report names them, the owner and the share, and
// nothing of the token; reporting does not spend the link, which still
// declines, and after the decline they report as its grantee.
func TestReportLinkInvitationWithToken(t *testing.T) {
	w := sharingSetup(t, false)
	link, tok := w.invite(trm, "terminal.viewer", "")
	carol, carolID := w.login("idp", cptest.Carol.Subject)
	if r := invitation(carol, "lookup", tok, ""); r.Status != http.StatusOK {
		t.Fatalf("lookup: %d %s", r.Status, r.Body)
	}
	if r := reportShare(carol, link.ID, "", "phishing"); r.Status != http.StatusNotFound {
		t.Fatalf("SECURE: without the link Carol is no party: %d %s", r.Status, r.Body)
	}
	r := reportShare(carol, link.ID, tok, "phishing")
	if r.Status != http.StatusCreated {
		t.Fatalf("SECURE: the link's holder reports it: %d %s", r.Status, r.Body)
	}
	id := cptest.Body[wire.ReportCreateResponse](t, r, "report.create.response").ID
	rs := w.storedReports()
	if len(rs) != 1 || rs[0].ID != id || rs[0].ReporterUserID != carolID || rs[0].SubjectUserID != w.aliceID ||
		rs[0].SubjectGrantID != link.ID || rs[0].Reason != "phishing" || rs[0].Text != "a link I did not ask for" {
		t.Fatalf("stored %+v", rs)
	}
	raw, err := protocol.DecodeBase64URL(tok)
	if err != nil {
		t.Fatal(err)
	}
	for _, v := range []string{rs[0].ID, rs[0].ReporterUserID, rs[0].SubjectUserID, rs[0].SubjectGrantID, rs[0].Reason, rs[0].Text} {
		if strings.Contains(v, tok) || strings.Contains(v, protocol.EncodeBase64URL(token.Hash(raw))) {
			t.Fatalf("SECURE: the report holds the token: %+v", rs[0])
		}
	}
	if s := w.stored(link.ID); s.State != store.ShareInvited {
		t.Fatalf("SECURE: the report spent the invitation: %+v", s)
	}
	if r := invitation(carol, "decline", tok, ""); r.Status != http.StatusNoContent {
		t.Fatalf("decline after the report: %d %s", r.Status, r.Body)
	}
	if r := reportShare(carol, link.ID, "", "phishing"); r.Status != http.StatusCreated {
		t.Fatalf("the decliner reports as grantee: %d %s", r.Status, r.Body)
	}
}

// SECURE: a token proves nothing it does not hold: a wrong token, another
// invitation's, a spent link (accepted), a cancelled one, one bound to
// another address, an expired one, or a token naming no share, each
// refused exactly as a share that does not exist, and nothing stored or
// spent. Signed out, the valid link and a guessed one get the same
// refusal.
func TestReportTokenRefusedUniformly(t *testing.T) {
	w := sharingSetup(t, false)
	link, tok := w.invite(trm, "terminal.viewer", "")
	_, tok2 := w.invite(trm2, "terminal.viewer", "")
	spent, tok3 := w.invite(trm3, "terminal.viewer", "")
	w.accept(w.bob, tok3)
	cancelled, tok4 := w.invite(trm2, "terminal.viewer", "")
	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+cancelled.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("cancel: %d %s", r.Status, r.Body)
	}
	bound, tokB := w.invite(trm3, "terminal.viewer", "someone@example.test")
	old, tokOld := w.invite(trm, "terminal.viewer", "")
	carol, _ := w.login("idp", cptest.Carol.Subject)
	base := reportShare(carol, noShare, "", "spam")
	if base.Status != http.StatusNotFound {
		t.Fatalf("no such share: %d %s", base.Status, base.Body)
	}
	guess := protocol.EncodeBase64URL(token.Random(32))
	for name, c := range map[string][2]string{
		"no token": {link.ID, ""}, "a guessed token": {link.ID, guess}, "another invitation's token": {link.ID, tok2},
		"a spent link": {spent.ID, tok3}, "a cancelled invitation": {cancelled.ID, tok4},
		"bound to another address": {bound.ID, tokB}, "no such share": {noShare, tok},
	} {
		if r := reportShare(carol, c[0], c[1], "spam"); !same(r, base) {
			t.Errorf("SECURE: %s: %d %s", name, r.Status, r.Body)
		}
	}
	anon := w.h.NewBrowser()
	if a, b := reportShare(anon, link.ID, tok, "spam"), reportShare(anon, link.ID, guess, "spam"); !same(a, b) ||
		a.Status == http.StatusCreated {
		t.Errorf("SECURE: signed out: %d %s, %d %s", a.Status, a.Body, b.Status, b.Body)
	}
	if rs := w.storedReports(); len(rs) != 0 {
		t.Fatalf("SECURE: a refused report was stored: %+v", rs)
	}
	if s := w.stored(link.ID); s.State != store.ShareInvited {
		t.Fatalf("a refusal changed the invitation: %+v", s)
	}
	// Past its 7 days the link is no proof either.
	w.h.Clock.Advance(4 * 24 * time.Hour)
	carol.Me()
	w.h.Clock.Advance(3*24*time.Hour + time.Minute)
	if r := reportShare(carol, old.ID, tokOld, "spam"); !same(r, base) {
		t.Errorf("SECURE: an expired link: %d %s", r.Status, r.Body)
	}
	if rs := w.storedReports(); len(rs) != 0 {
		t.Fatalf("SECURE: a refused report was stored: %+v", rs)
	}
}

// S-09 on the report route. SECURE: a report whose token proves nothing
// counts toward the user's invitation failures, so reports cannot probe
// links faster than lookup can: nine such reports and one failed lookup
// refuse the valid link to lookup, and a report with it is rate_limited
// (naming the abuse mailbox) and not stored. Another user is not limited.
func TestReportTokenMissesCount(t *testing.T) {
	w := sharingSetup(t, false)
	link, tok := w.invite(trm, "terminal.viewer", "")
	carol, _ := w.login("idp", cptest.Carol.Subject)
	for range 9 {
		if r := reportShare(carol, link.ID, protocol.EncodeBase64URL(token.Random(32)), "spam"); r.Status != http.StatusNotFound {
			t.Fatalf("a guessed token: %d %s", r.Status, r.Body)
		}
	}
	if r := invitation(carol, "lookup", protocol.EncodeBase64URL(token.Random(32)), ""); r.Status != http.StatusNotFound {
		t.Fatalf("a guessed link: %d %s", r.Status, r.Body)
	}
	if r := invitation(carol, "lookup", tok, ""); r.Status != http.StatusTooManyRequests || r.Error() != "rate_limited" {
		t.Fatalf("SECURE: the reports' misses did not count: lookup with the valid link: %d %s", r.Status, r.Body)
	}
	r := reportShare(carol, link.ID, tok, "spam")
	v, err := wire.Decode(wire.ChanHTTP, "problem", r.Body)
	if err != nil {
		t.Fatalf("%v %s", err, r.Body)
	}
	if p := v.(*wire.Problem); r.Status != http.StatusTooManyRequests || p.Code != "rate_limited" || p.Contact != "abuse@lem.test" {
		t.Fatalf("SECURE: a report with the link past the limit: %d %s", r.Status, r.Body)
	}
	if rs := w.storedReports(); len(rs) != 0 {
		t.Fatalf("SECURE: stored past the limit: %+v", rs)
	}
	if r := reportShare(w.bob, link.ID, tok, "spam"); r.Status != http.StatusCreated {
		t.Fatalf("Bob is not limited by Carol's failures: %d %s", r.Status, r.Body)
	}
}

// SECURE: the owner holding their own link reports as themself, naming
// no one (there is no grantee yet), never as the invitee or about
// themself. A csam report with the link keeps the csam rules: refused
// as any other without standing (charging none of the csam limits),
// stored whole with it, and held by its reporter's daily csam limit.
func TestReportTokenOwnerAndCSAM(t *testing.T) {
	w := sharingSetup(t, false)
	link, tok := w.invite(trm, "terminal.viewer", "")
	if r := reportShare(w.alice, link.ID, tok, "spam"); r.Status != http.StatusCreated {
		t.Fatalf("the owner's report: %d %s", r.Status, r.Body)
	}
	rs := w.storedReports()
	if len(rs) != 1 || rs[0].ReporterUserID != w.aliceID || rs[0].SubjectUserID != "" {
		t.Fatalf("SECURE: the owner's report with the link: %+v", rs)
	}
	carol, carolID := w.login("idp", cptest.Carol.Subject)
	for range 3 {
		if r := reportShare(carol, link.ID, protocol.EncodeBase64URL(token.Random(32)), "csam"); r.Status != http.StatusNotFound {
			t.Fatalf("SECURE: csam with a guessed token: %d %s", r.Status, r.Body)
		}
	}
	for i := range 4 {
		r := reportShare(carol, link.ID, tok, "csam")
		if i < 3 && r.Status != http.StatusCreated {
			t.Fatalf("SECURE: csam report %d with the link: %d %s", i, r.Status, r.Body)
		}
		if i == 3 && (r.Status != http.StatusTooManyRequests || r.Error() != "rate_limited") {
			t.Fatalf("SECURE: the fourth csam report in a day: %d %s", r.Status, r.Body)
		}
	}
	n := 0
	for _, r := range w.storedReports() {
		if r.ReporterUserID == carolID && r.Reason == "csam" && r.Text == "a link I did not ask for" && r.SubjectUserID == w.aliceID {
			n++
		}
	}
	if n != 3 {
		t.Fatalf("SECURE: %d of Carol's csam reports stored whole, want 3", n)
	}
}
