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

//go:build e2e

package probe

// Sharing between Lem users (ADR-0010 phase 1) through the real stack:
// the control plane's shares, invitations and guest connections, the
// engine's grants and view attachments, real tmux, real WebRTC. Three
// accounts (and a fourth): alice owns the machines, bob is the grantee,
// dave a stranger, erin claims bob's address unverified.
//
// One world, one test, its steps in order (the grant made in one step is
// what the next ones use). A step whose prerequisite was filtered out with
// -test.run is skipped; one whose prerequisite failed fails. The expiry
// share is made first and checked last, so its five minutes (the shortest
// lifetime the API takes) run under the other steps.
//
// The unit S-tests (internal/cp/live/sharing_test.go,
// internal/engine/host/sharing_test.go) plant each attack against fakes;
// these check that the real pieces, together, hold. Every security
// assertion starts with SECURE:, and each was seen to fail with its
// control removed (the mutation table in the pull request that added this
// file).

import (
	"bytes"
	"crypto/rand"
	"errors"
	"fmt"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	dave = "dave"
	erin = "erin"
	// expiryLifetime is the shortest lifetime a share may have (the
	// schema's minimum).
	expiryLifetime = 300
	// presenceWithin is S-18's bound: the owner sees a viewer this soon
	// after the attachment.
	presenceWithin = 2 * time.Second
	// revokedWithin is S-07's: a revoked guest's streams close this soon.
	revokedWithin = 5 * time.Second
)

// shareWorld is the test's state, built step by step.
type shareWorld struct {
	owner, bob, dave, erin *Browser
	ownerAuth              time.Time // owner's last sign-in or step-up
	ownerSig, bobSig       *Signal
	daveSig, erinSig       *Signal
	a, b                   string // machine IDs
	t1, t2, tc, tt, te, tb string // terminals (see newShareWorld)
	tm                     string
	ghostMachine           string
	erinRefusals           int

	ran, done map[string]bool // steps started, and those that returned (not stopped by Fatal)

	view   wire.ShareView // T1, Can view, bob (accept-confirm)
	oc     *Conn          // the owner's connection to T1
	aT1    *Terminal      // the owner's attachment to T1
	aT2    *Terminal      // and to T2
	secret string         // what T2 shows, which no viewer of T1 may see
	bc     *Conn          // bob's guest connection to T1
	bT     *Terminal      // his view of T1
	guess  wire.ShareView // the share erin's guessing ends on (guessing)

	exp struct {
		share    wire.ShareView
		notAfter time.Time
		conn     *Conn
		died     chan time.Time
	}
}

// as is b reporting to t.
func as(t *testing.T, b *Browser) *Browser { c := *b; c.T = t; return &c }

func (w *shareWorld) run(t *testing.T, name string, f func(t *testing.T)) {
	t.Run(name, func(t *testing.T) {
		w.ran[name] = true
		f(t)
		w.done[name] = true
	})
}

// needs skips a step whose prerequisite did not run and fails one whose
// prerequisite stopped before building what the step uses (a
// prerequisite that only reported failures leaves it).
func (w *shareWorld) needs(t *testing.T, steps ...string) {
	t.Helper()
	for _, s := range steps {
		if !w.ran[s] {
			t.Skipf("needs the step %s, which -test.run left out", s)
		}
		if !w.done[s] {
			t.Fatalf("the step %s stopped", s)
		}
	}
}

func TestSharing(t *testing.T) {
	if os.Getenv("LEM_E2E_BUNDLE") != "" {
		t.Skip("the bundle's world runs with sharing off")
	}
	setup(t)
	w := newShareWorld(t)
	w.run(t, "expiry-start", w.expiryStart)
	w.run(t, "strangers", w.strangers)
	w.run(t, "accept-confirm", w.acceptConfirm)
	w.run(t, "email-access", w.emailAccess)
	w.run(t, "view", w.viewOnly)
	w.run(t, "viewer-alone", w.viewerAlone)
	w.run(t, "reach", w.reach)
	w.run(t, "typist", w.typist)
	w.run(t, "caps-revoke", w.capsRevoke)
	w.run(t, "offline-revoke", w.offlineRevoke)
	w.run(t, "link", w.link)
	w.run(t, "guessing", w.guessing)
	w.run(t, "expiry-end", w.expiryEnd)
	w.run(t, "reauth", w.reauth)
}

func newShareWorld(t *testing.T) *shareWorld {
	w := &shareWorld{ran: map[string]bool{}, done: map[string]bool{}}
	w.owner = NewBrowser(t, top)
	w.owner.Login(alice)
	w.ownerAuth = time.Now()
	for _, u := range []struct {
		b   **Browser
		sub string
	}{{&w.bob, bob}, {&w.dave, dave}, {&w.erin, erin}} {
		*u.b = NewBrowser(t, top)
		(*u.b).Login(u.sub)
	}
	if st, _ := w.owner.API(http.MethodGet, "/v1/shares", nil, "share.list.response", &wire.ShareListResponse{}); st != http.StatusOK {
		t.Fatalf("GET /v1/shares: %d: is sharing on in e2e/config/control.json?", st)
	}
	w.a, w.b = world.machines["a"], world.machines["b"]
	w.ghostMachine = otherID(t, w.a)
	w.ownerSig, w.bobSig = w.owner.Signal(), w.bob.Signal()
	w.daveSig, w.erinSig = w.dave.Signal(), w.erin.Signal()
	// T1 is shared with bob to view; T2, beside it, never; TC for the caps
	// and the owner's revocation; TT to type; TE expires; TB is on machine
	// b, whose engine is offline when its share is revoked; TM is shared by
	// email, given when bob accepts.
	for _, x := range []struct {
		id      *string
		machine string
		label   string
	}{{&w.t1, w.a, "shared"}, {&w.t2, w.a, "private"}, {&w.tc, w.a, "caps"}, {&w.tt, w.a, "typed"},
		{&w.te, w.a, "expires"}, {&w.tb, w.b, "offline"}, {&w.tm, w.a, "mailed"}} {
		*x.id = createTerminal(t, w.ownerSig, x.machine, "share-"+x.label)
	}
	return w
}

// stepUp re-authenticates the owner (confirm, "Can type", and an
// invitation by email need it).
func (w *shareWorld) stepUp(t *testing.T) {
	t.Helper()
	as(t, w.owner).StepUp()
	w.ownerAuth = time.Now()
}

func mark() string { return strconv.FormatInt(time.Now().UnixNano(), 36) }

// invite is the owner's invitation, which must be made.
func (w *shareWorld) invite(t *testing.T, machine, resource, role, email string, lifetime int64) (wire.ShareView, string) {
	t.Helper()
	st, code, c := as(t, w.owner).Invite(wire.ShareCreateRequest{MachineID: machine, Resource: resource, Role: role, Email: email, Lifetime: lifetime})
	if st != http.StatusCreated || c.Share.State != "invited" {
		t.Fatalf("POST /v1/shares: %d %s %+v", st, code, c.Share)
	}
	return c.Share, c.Token
}

// accept is b's acceptance of an invitation by link, which must succeed and
// wait for the owner's confirm.
func accept(t *testing.T, b *Browser, req wire.InvitationRequest) wire.ShareView {
	t.Helper()
	return acceptAs(t, b, req, "accepted")
}

// acceptGiven is b's acceptance of an invitation to b's email, which must
// give access at once (ADR-0010 §18).
func acceptGiven(t *testing.T, b *Browser, req wire.InvitationRequest) wire.ShareView {
	t.Helper()
	s := acceptAs(t, b, req, "active")
	if s.NotAfter == nil {
		t.Fatalf("accept: active with no not_after: %+v", s)
	}
	return s
}

func acceptAs(t *testing.T, b *Browser, req wire.InvitationRequest, want string) wire.ShareView {
	t.Helper()
	st, code, s := as(t, b).Invitation("accept", req)
	if st != http.StatusOK || s.State != want {
		t.Fatalf("accept: %d %s %+v, want %s", st, code, s, want)
	}
	return s
}

// shown is share id as the owner's sharing list shows it.
func (w *shareWorld) shown(t *testing.T, id string) wire.ShareView {
	t.Helper()
	s, ok := Find(as(t, w.owner).Shares(), id)
	if !ok {
		t.Fatalf("the owner's list lacks %s", id)
	}
	return s
}

// confirm steps the owner up and confirms the share as her list shows it;
// it must become active.
func (w *shareWorld) confirm(t *testing.T, id string) wire.ShareView {
	t.Helper()
	w.stepUp(t)
	st, code, s := as(t, w.owner).Confirm(id, Terms(w.shown(t, id)))
	if st != http.StatusOK || s.State != "active" || s.NotAfter == nil {
		t.Fatalf("confirm: %d %s %+v", st, code, s)
	}
	return s
}

// share is a confirmed share of resource with bob, by link.
func (w *shareWorld) share(t *testing.T, machine, resource, role string, lifetime int64) wire.ShareView {
	t.Helper()
	return w.shareWith(t, w.bob, machine, resource, role, lifetime)
}

// shareWith is share with another grantee.
func (w *shareWorld) shareWith(t *testing.T, who *Browser, machine, resource, role string, lifetime int64) wire.ShareView {
	t.Helper()
	s, tok := w.invite(t, machine, resource, role, "", lifetime)
	accept(t, who, wire.InvitationRequest{Token: tok})
	return w.confirm(t, s.ID)
}

// guest is bob's guest connection under s, which must be made.
func (w *shareWorld) guest(t *testing.T, s wire.ShareView) *Conn {
	t.Helper()
	c, err := w.bobSig.Connect(s.MachineID, s.Resource, ConnOpts{ShareID: s.ID})
	if err != nil {
		t.Fatalf("bob's guest connection under %s: %v", s.ID, err)
	}
	return c
}

// raw is one call of b's, its status and exact body; body is a wire
// request or nil.
func raw(t *testing.T, b *Browser, method, path string, body any) (int, []byte) {
	t.Helper()
	b = as(t, b)
	var enc []byte
	if body != nil {
		var err error
		if enc, err = wire.Encode(wire.ChanHTTP, body); err != nil {
			t.Fatal(err)
		}
	}
	if method == http.MethodGet {
		resp, out := b.Raw(method, top.CP+path, nil, http.Header{"Sec-Fetch-Site": {"same-origin"}})
		return resp.StatusCode, out
	}
	return b.APIRaw(method, path, enc)
}

// endBody is the body of POST /v1/shares/{id}/{how} that the owner's
// screen would send about bob's Can view share: confirm names its terms,
// revoke and leave are empty. A refusal then has the share to blame, not
// the body.
func (w *shareWorld) endBody(how string) any {
	if how != "confirm" {
		return nil
	}
	return &wire.ShareConfirmRequest{GranteeID: w.bob.UserID, Role: RoleViewer, Lifetime: w.view.Lifetime}
}

// uniform asserts that a call about something real and the same call
// about something that does not exist get byte-identical 404s.
func uniform(t *testing.T, what string, call func(id string) (int, []byte), real, ghost string) {
	t.Helper()
	sr, br := call(real)
	sg, bg := call(ghost)
	if sr != http.StatusNotFound || sr != sg || !bytes.Equal(br, bg) {
		t.Errorf("SECURE: %s: %d %s, while for one that does not exist: %d %s", what, sr, br, sg, bg)
	}
}

// guestCall is POST /v1/connections under a share, raw.
func guestCall(t *testing.T, b *Browser, machine, resource, share string) (int, []byte) {
	t.Helper()
	_, der, _ := newCert()
	return raw(t, b, http.MethodPost, "/v1/connections", &wire.ConnectionCreateRequest{UserID: b.UserID, MachineID: machine,
		Resource: resource, FPB: protocol.CertificateFingerprint(der).X5tS256(), Transport: "auto", ShareID: share})
}

// refused asserts that a SYN on c is reset with the uniform not_found.
func refused(t *testing.T, c *Conn, what string, syn any) {
	t.Helper()
	if err := notFound(c, syn); err != nil {
		t.Errorf("SECURE: %s under bob's guest connection: %v, want the uniform not_found", what, err)
	}
}

// notFound is nil if a SYN on c is reset with the uniform not_found.
func notFound(c *Conn, syn any) error {
	st := c.Open(syn, true)
	_, err := st.Next(10 * time.Second)
	var re *ResetError
	if !errors.As(err, &re) || re.Code != "not_found" || re.Message != "not found" {
		return fmt.Errorf("%v", err)
	}
	return nil
}

// ---- the steps ------------------------------------------------------------------

// expiry-start: a "Can view" share of TE that lives the shortest lifetime;
// bob views it. expiry-end checks that it ends then.
func (w *shareWorld) expiryStart(t *testing.T) {
	s := w.share(t, w.a, w.te, RoleViewer, expiryLifetime)
	w.exp.share = s
	w.exp.notAfter = time.UnixMilli(*s.NotAfter)
	if d := time.Until(w.exp.notAfter); d < (expiryLifetime-30)*time.Second || d > (expiryLifetime+5)*time.Second {
		t.Fatalf("not_after %s from now, lifetime %d s", d, expiryLifetime)
	}
	c := w.guest(t, s)
	trm, err := c.OpenTerminalMode(w.te, "view", 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	_ = trm
	w.exp.conn = c
	w.exp.died = make(chan time.Time, 1)
	go func() { <-c.Dead(); w.exp.died <- time.Now() }()
}

// strangers: an invitation bound to bob's address is refused to dave
// (verified, another address) and to erin (bob's address, unverified) at
// every step, and none of it changes the invitation: an invitation by email
// gives access when accepted (ADR-0010 §18), only ever to its address.
// (accept-confirm then checks that the engine was sent no grant of T1.)
func (w *shareWorld) strangers(t *testing.T) {
	w.stepUp(t) // an invitation by email needs a fresh sign-in
	s, tok := w.invite(t, w.a, w.t1, RoleViewer, "bob@lem.test", 0)
	ghost := otherID(t, s.ID)
	if got, ok := Find(as(t, w.owner).Shares(), s.ID); !ok || got.Email != "bob@lem.test" || !got.Addressed {
		t.Fatalf("the owner's list: %+v", got)
	}
	if got, ok := Find(as(t, w.bob).Shared(), s.ID); !ok || got.State != "invited" || got.Email != "" {
		t.Errorf("bob's Shared with me: %+v (want the invitation addressed to him, without the bound address)", got)
	}
	for _, b := range []*Browser{w.dave, w.erin} {
		if _, ok := Find(as(t, b).Shared(), s.ID); ok {
			t.Errorf("%s's Shared with me lists an invitation for bob@lem.test", b.Sub)
		}
	}
	type try struct {
		b    *Browser
		what string
	}
	for _, x := range []try{{w.dave, "lookup"}, {w.dave, "accept"}, {w.dave, "decline"}, {w.erin, "lookup"}, {w.erin, "accept"}} {
		st, code, _ := as(t, x.b).Invitation(x.what, wire.InvitationRequest{Token: tok})
		if st != http.StatusForbidden || code != "invitation_mismatch" {
			t.Errorf("SECURE: %s's %s of an invitation bound to bob@lem.test, with its link: %d %s", x.b.Sub, x.what, st, code)
		}
		if x.b == w.erin {
			w.erinRefusals++
		}
	}
	// By ID, an invitation is the uniform not_found to anyone it is not
	// addressed to.
	for _, b := range []*Browser{w.dave, w.erin} {
		uniform(t, b.Sub+"'s lookup by ID", func(id string) (int, []byte) {
			return raw(t, b, http.MethodPost, "/v1/invitations/lookup", &wire.InvitationRequest{ShareID: id})
		}, s.ID, ghost)
		if b == w.erin {
			w.erinRefusals += 2
		}
	}
	if got, _ := Find(as(t, w.owner).Shares(), s.ID); got.State != "invited" || got.GranteeID != "" {
		t.Errorf("SECURE: after the strangers' attempts the invitation is %+v", got)
	}
	if st, code := as(t, w.owner).EndShare(s.ID, "revoke"); st != http.StatusNoContent {
		t.Fatalf("cancel: %d %s", st, code)
	}
}

// accept-confirm: bob accepts an invitation by link; nothing is granted
// until the owner confirms, with a fresh step-up, from her own page; then
// the engine holds the grant.
func (w *shareWorld) acceptConfirm(t *testing.T) {
	s, tok := w.invite(t, w.a, w.t1, RoleViewer, "", 0)
	ghost := otherID(t, s.ID)
	st, code, look := as(t, w.bob).Invitation("lookup", wire.InvitationRequest{Token: tok})
	if st != http.StatusOK || look.OwnerName != "Alice" || look.OwnerEmail != "alice@lem.test" || look.Role != RoleViewer ||
		look.Resource != w.t1 || look.MachineAlias == "" || look.Email != "" || look.Addressed {
		t.Fatalf("bob's lookup: %d %s %+v", st, code, look)
	}
	// SECURE (ADR-0010 §18): a link never gives access by itself; the
	// acceptance waits for the owner.
	accept(t, w.bob, wire.InvitationRequest{Token: tok})
	if st, code, _ := as(t, w.dave).Invitation("accept", wire.InvitationRequest{Token: tok}); st != http.StatusNotFound {
		t.Errorf("SECURE: dave with the link bob already used: %d %s", st, code)
	}
	// Accepted grants nothing (S-01): bob's connection is what one under
	// no share gets.
	uniform(t, "bob's connection under an accepted, unconfirmed share", func(id string) (int, []byte) {
		return guestCall(t, w.bob, w.a, w.t1, id)
	}, s.ID, ghost)
	// What the owner checks before confirming: the account that accepted.
	got, _ := Find(as(t, w.owner).Shares(), s.ID)
	if got.State != "accepted" || got.GranteeID != w.bob.UserID || got.GranteeName != "Bob" || got.GranteeEmail != "bob@lem.test" ||
		got.GranteeProvider != "Test IdP" || got.GranteeSince == nil {
		t.Fatalf("the owner's view of the accepted share: %+v", got)
	}
	// The engine's grants of T1 (its log), as the owner's operation
	// permits asked. No step before this one shares T1.
	grant := regexp.MustCompile(`resources: share\.grant op_[0-9A-Z]+ ` + w.t1 + `: succeeded`)
	grants := func() int { return len(grant.FindAllString(top.Log("a-engine.log"), -1)) }
	if n := grants(); n != 0 {
		t.Fatalf("precondition: the engine granted T1 %d times before any confirm", n)
	}

	// The confirm names what the owner saw (ADR-0010 §5.2): a share that
	// is not that is conflict, and the engine is sent nothing (counted
	// below, after the one grant).
	w.stepUp(t)
	seen := Terms(got)
	for what, terms := range map[string]wire.ShareConfirmRequest{
		"another account":  {GranteeID: w.dave.UserID, Role: seen.Role, Lifetime: seen.Lifetime},
		"Can type":         {GranteeID: seen.GranteeID, Role: RoleTypist, Lifetime: seen.Lifetime},
		"another lifetime": {GranteeID: seen.GranteeID, Role: seen.Role, Lifetime: seen.Lifetime + 3600},
	} {
		if st, code, _ := as(t, w.owner).Confirm(s.ID, terms); st != http.StatusConflict || code != "conflict" {
			t.Errorf("SECURE: a confirm naming %s than the share's: %d %s, want 409 conflict", what, st, code)
		}
	}
	if now, _ := Find(as(t, w.owner).Shares(), s.ID); now.State != "accepted" {
		t.Fatalf("after the refused confirms: %+v", now)
	}

	// Two confirms at once (a double click, two tabs): one is the grant,
	// the other conflict.
	body, err := wire.Encode(wire.ChanHTTP, &seen)
	if err != nil {
		t.Fatal(err)
	}
	type answer struct {
		st   int
		body []byte
	}
	answers, start := make(chan answer, 2), make(chan struct{})
	for range 2 {
		go func() {
			<-start
			st, b := as(t, w.owner).APIRaw(http.MethodPost, "/v1/shares/"+s.ID+"/confirm", body)
			answers <- answer{st, b}
		}()
	}
	close(start)
	var act wire.ShareView
	var sts []int
	oks := 0
	for range 2 {
		select {
		case a := <-answers:
			sts = append(sts, a.st)
			if a.st == http.StatusOK {
				oks++
				v, err := wire.Decode(wire.ChanHTTP, "share.response", a.body)
				if err != nil {
					t.Fatalf("a confirm's answer: %v %s", err, a.body)
				}
				act = v.(*wire.ShareResponse).Share
			} else if p, err := wire.Decode(wire.ChanHTTP, "problem", a.body); a.st != http.StatusConflict || err != nil ||
				p.(*wire.Problem).Code != "conflict" {
				t.Errorf("SECURE: the second of two confirms at once: %d %s, want 409 conflict", a.st, a.body)
			}
		case <-time.After(30 * time.Second):
			t.Fatalf("two confirms at once: no answer in 30 s (%v so far)", sts)
		}
	}
	if oks != 1 {
		t.Errorf("SECURE: two confirms at once: %v, want one 200 and one 409 conflict", sts)
	}
	if act.State != "active" || act.NotAfter == nil {
		t.Fatalf("two confirms at once: none made the share active: %v %+v", sts, act)
	}
	if d := time.Until(time.UnixMilli(*act.NotAfter)); d < 7*24*time.Hour-time.Minute || d > 7*24*time.Hour+time.Minute {
		t.Errorf("a Can view share's default lifetime: not_after in %s", d)
	}
	w.view = act
	Eventually(t, 10*time.Second, "the engine's share.grant for T1", func() bool { return grants() >= 1 })
	if n := grants(); n != 1 {
		t.Errorf("SECURE: the engine granted T1 %d times for one share confirmed once (the refused confirms, or both of two at once, reached it)", n)
	}
	if now, _ := Find(as(t, w.owner).Shares(), s.ID); now.State != "active" || now.GranteeID != w.bob.UserID || now.Role != RoleViewer {
		t.Errorf("after the confirms: %+v", now)
	}
}

// email-access (ADR-0010 §18): an invitation to bob's email gives access
// when he accepts it, with no confirm: one grant on the engine for two
// acceptances at once, the owner told who it was, bob connected at once;
// erin, with bob's address unverified, is refused and gives no access; and
// Stop sharing ends it at once.
func (w *shareWorld) emailAccess(t *testing.T) {
	grant := regexp.MustCompile(`resources: share\.grant op_[0-9A-Z]+ ` + w.tm + `: succeeded`)
	grants := func() int { return len(grant.FindAllString(top.Log("a-engine.log"), -1)) }
	w.stepUp(t)
	s, tok := w.invite(t, w.a, w.tm, RoleViewer, "bob@lem.test", 0)
	ghost := otherID(t, s.ID)
	if !s.Addressed || s.Email != "bob@lem.test" {
		t.Fatalf("the invitation as made: %+v", s)
	}
	if st, code, look := as(t, w.bob).Invitation("lookup", wire.InvitationRequest{ShareID: s.ID}); st != http.StatusOK || !look.Addressed || look.Email != "" {
		t.Fatalf("bob's lookup: %d %s %+v", st, code, look)
	}
	if st, code, _ := as(t, w.erin).Invitation("accept", wire.InvitationRequest{Token: tok}); st != http.StatusForbidden || code != "invitation_mismatch" {
		t.Errorf("SECURE: erin (bob's address, unverified) accepting an invitation to bob's email: %d %s", st, code)
	}
	w.erinRefusals++
	if got, _ := Find(as(t, w.owner).Shares(), s.ID); got.State != "invited" || got.GranteeID != "" {
		t.Errorf("SECURE: after erin's acceptance the invitation is %+v", got)
	}

	// Two acceptances at once (the link and Shared with me, two tabs): one
	// is the acceptance, and access; the other the not_found of a spent
	// invitation.
	type answer struct {
		st   int
		body []byte
	}
	answers, start := make(chan answer, 2), make(chan struct{})
	for _, req := range []wire.InvitationRequest{{Token: tok}, {ShareID: s.ID}} {
		body, err := wire.Encode(wire.ChanHTTP, &req)
		if err != nil {
			t.Fatal(err)
		}
		go func() {
			<-start
			st, b := as(t, w.bob).APIRaw(http.MethodPost, "/v1/invitations/accept", body)
			answers <- answer{st, b}
		}()
	}
	close(start)
	var act wire.ShareView
	var sts []int
	for range 2 {
		select {
		case a := <-answers:
			sts = append(sts, a.st)
			if a.st != http.StatusOK {
				continue
			}
			v, err := wire.Decode(wire.ChanHTTP, "share.response", a.body)
			if err != nil {
				t.Fatalf("an acceptance's answer: %v %s", err, a.body)
			}
			act = v.(*wire.ShareResponse).Share
		case <-time.After(30 * time.Second):
			t.Fatalf("two acceptances at once: no answer in 30 s (%v so far)", sts)
		}
	}
	if len(sts) != 2 || sts[0]+sts[1] != http.StatusOK+http.StatusNotFound {
		t.Errorf("SECURE: two acceptances at once: %v, want one 200 and one 404", sts)
	}
	if act.State != "active" || act.NotAfter == nil {
		t.Fatalf("the acceptance gave no access: %v %+v", sts, act)
	}
	if d := time.Until(time.UnixMilli(*act.NotAfter)); d < 7*24*time.Hour-time.Minute || d > 7*24*time.Hour+time.Minute {
		t.Errorf("a Can view share's default lifetime from the acceptance: not_after in %s", d)
	}
	Eventually(t, 10*time.Second, "the engine's share.grant for TM", func() bool { return grants() >= 1 })
	// The owner is told, not asked: who accepted, that it is active, and a
	// notice kept until dismissed (the inviting session is forgotten, so
	// addressed no longer promises anything).
	got, _ := Find(as(t, w.owner).Shares(), s.ID)
	if got.State != "active" || got.GranteeID != w.bob.UserID || got.GranteeName != "Bob" || got.GranteeEmail != "bob@lem.test" ||
		got.GranteeProvider != "Test IdP" || got.Email != "bob@lem.test" || !got.JoinedNotice || got.Addressed {
		t.Errorf("the owner's view of the share given on acceptance: %+v", got)
	}
	if st, code := as(t, w.bob).EndShare(s.ID, "dismiss"); st != http.StatusNotFound {
		t.Errorf("SECURE: the grantee dismissed the owner's notice: %d %s", st, code)
	}
	if st, code := as(t, w.owner).EndShare(s.ID, "dismiss"); st != http.StatusNoContent {
		t.Errorf("the owner's dismiss: %d %s", st, code)
	}
	if got, _ := Find(as(t, w.owner).Shares(), s.ID); got.JoinedNotice || got.State != "active" {
		t.Errorf("after the owner's dismiss: %+v", got)
	}
	c := w.guest(t, act)
	if _, err := c.OpenTerminalMode(w.tm, "view", 80, 24); err != nil {
		t.Fatalf("bob's view of TM: %v", err)
	}
	if n := grants(); n != 1 {
		t.Errorf("SECURE: the engine granted TM %d times for one invitation accepted twice at once", n)
	}

	begin := time.Now()
	if st, code := as(t, w.owner).EndShare(s.ID, "revoke"); st != http.StatusNoContent {
		t.Fatalf("stop sharing: %d %s", st, code)
	}
	select {
	case <-c.Dead():
		t.Logf("MEASURE: bob's connection closed %s after Stop sharing", time.Since(begin).Round(10*time.Millisecond))
	case <-time.After(revokedWithin):
		t.Errorf("SECURE: bob's connection under a share given on acceptance outlived Stop sharing by %s", revokedWithin)
	}
	uniform(t, "bob's connection after Stop sharing", func(id string) (int, []byte) { return guestCall(t, w.bob, w.a, w.tm, id) }, s.ID, ghost)
}

// view: "Can view" sees the owner's terminal live and nothing else, and
// changes nothing in it.
func (w *shareWorld) viewOnly(t *testing.T) {
	w.needs(t, "accept-confirm")
	m := mark()
	var err error
	if w.oc, err = w.ownerSig.Connect(w.a, w.t1, ConnOpts{}); err != nil {
		t.Fatal(err)
	}
	if w.aT1, err = w.oc.OpenTerminal(w.t1, 80, 24); err != nil {
		t.Fatal(err)
	}
	c2, err := w.ownerSig.Connect(w.a, w.t2, ConnOpts{})
	if err != nil {
		t.Fatal(err)
	}
	if w.aT2, err = c2.OpenTerminal(w.t2, 80, 24); err != nil {
		t.Fatal(err)
	}
	w.secret = "secret-" + m
	_ = w.aT2.Type("echo " + w.secret + "\r")
	if _, err := w.aT2.Expect(w.secret, 20*time.Second); err != nil {
		t.Fatal(err)
	}
	_ = w.aT1.Type("clear; echo before-" + m + "\r")
	if _, err := w.aT1.Expect("before-"+m, 20*time.Second); err != nil {
		t.Fatal(err)
	}

	w.bc = w.guest(t, w.view)
	if w.bc.Created.Mode != "view" {
		t.Fatalf("a Can view connection's mode %q", w.bc.Created.Mode)
	}
	// The SYN's mode must be the permit's: control under Can view is the
	// uniform refusal.
	refused(t, w.bc, "a control attachment under Can view", map[string]any{"type": "terminal", "resource": w.t1, "mode": "control", "cols": 80, "rows": 24})
	w.bT, err = w.bc.OpenTerminalSYN(map[string]any{"type": "terminal", "resource": w.t1, "mode": "view", "cols": 200, "rows": 60, "copy": true})
	if err != nil {
		t.Fatalf("bob's view of T1: %v", err)
	}
	attached := time.Now()
	// It opens at the window's size, never the SYN's (status off: no line
	// added), and takes no scroll and no program copies.
	if w.bT.SYN.Cols != 80 || w.bT.SYN.Rows != 24 {
		t.Errorf("SECURE: the view opened at %dx%d, not at the owner's window (80x24)", w.bT.SYN.Cols, w.bT.SYN.Rows)
	}
	if w.bT.SYN.Scroll || !w.bT.SYN.History {
		t.Errorf("the view's SYN reply: %+v (want history, no scroll)", w.bT.SYN)
	}
	if w.bT.SYN.Copy {
		// A guest's attachment carries no program copies (checked below,
		// on the stream itself), and its SYN reply says so.
		t.Errorf("the view's SYN reply says copy true for a guest, whose attachment never carries them")
	}

	// Presence: the owner sees bob viewing (S-18), and bob sees who is on
	// the terminal he holds, and only that terminal.
	seen := func(p wire.PresenceResponse, user, mode, name, resource string) bool {
		for _, x := range p.AttachedBy {
			if x.Resource == resource && x.UserID == user && x.Mode == mode && x.Name == name {
				return true
			}
		}
		return false
	}
	var p wire.PresenceResponse
	for {
		_, p = as(t, w.owner).Presence(w.a, "")
		if seen(p, w.bob.UserID, "view", "Bob", w.t1) {
			t.Logf("MEASURE: the owner saw bob's attachment %s after it", time.Since(attached).Round(10*time.Millisecond))
			break
		}
		if time.Since(attached) > presenceWithin {
			t.Errorf("SECURE: %s after bob attached, the owner's presence does not list him: %+v", presenceWithin, p)
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if !p.Online || !seen(p, w.owner.UserID, "control", "Alice", w.t1) {
		t.Errorf("the owner's presence: %+v", p)
	}
	if st, bp := as(t, w.bob).Presence("", w.view.ID); st != http.StatusOK || !seen(bp, w.owner.UserID, "control", "Alice", w.t1) ||
		!seen(bp, w.bob.UserID, "view", "Bob", w.t1) {
		t.Errorf("bob's presence: %d %+v", st, bp)
	} else {
		for _, x := range bp.AttachedBy {
			if x.Resource != w.t1 {
				t.Errorf("SECURE: bob's presence shows another terminal: %+v", x)
			}
		}
	}
	// The join line, inside the terminal, for anyone at it.
	// (Coalesced: one line may name several events after "Lem: ".)
	if out, err := w.aT1.Until(`"\"Bob\" joined (viewing)"`, 10*time.Second, func(s string) bool {
		return strings.Contains(Plain(s), "Lem: ") && strings.Contains(Plain(s), `"Bob" joined (viewing)`)
	}); err != nil {
		t.Errorf("SECURE: the owner's terminal never showed bob joining: %v\n%q", err, Plain(out)[max(0, len(Plain(out))-400):])
	}

	// Live: the owner's output reaches the viewer.
	_ = w.aT1.Type("echo live-" + m + "\r")
	if _, err := w.bT.Expect("live-"+m, 20*time.Second); err != nil {
		t.Fatalf("bob does not see the owner's output: %v", err)
	}

	// Cannot type: the owner's shell waits for a line; bob sends a line,
	// signals, end of input, a resize, a scroll, unknown tags, and tmux's
	// prefix with the keys that switch sessions, choose a tree or a
	// client, and enter copy mode. A history request after them proves the
	// engine handled each (it answers a stream's frames in order); then the
	// owner types her line, and the shell must read hers.
	from := len(w.aT1.Output())
	_ = w.aT1.Type("echo rd-" + m + "; read -r x; echo \"got-[$x]\"\r")
	// Her read is waiting (its echo printed, in bob's view too) before he
	// sends anything: his frames come on another connection.
	if _, err := w.bT.Until("rd-"+m, 20*time.Second, func(s string) bool { return strings.Contains(Plain(s), "\nrd-"+m) }); err != nil {
		t.Fatalf("bob never saw the owner's read start: %v", err)
	}
	inject := "INJECT-" + m
	for _, p := range [][]byte{
		append([]byte{0}, "touch /tmp/"+inject+"; "+inject+"\r"...),
		{0, 0x03}, {0, 0x04}, {0, 0x1a},
		{4, 150, 0, 50, 0},
		{5, 10, 0},
		{3, 'x'}, {7, 'x'}, {9},
	} {
		if err := w.bT.Send(swsp.FlagDAT, p); err != nil {
			t.Fatalf("bob's frame %v: %v", p, err)
		}
	}
	// tmux's prefix (C-b) and a key, typed: keys that arrive faster than
	// assume-paste-time are a paste, for which tmux runs no binding. Next
	// session first (T2, made right after T1), previous, last; the trees
	// of sessions, windows and clients (each left with q); copy mode.
	time.Sleep(500 * time.Millisecond) // apart from the burst above, or the first key is a paste too
	for _, k := range []byte{')', '(', 'L', 's', 'q', 'w', 'q', 'D', 'q', '[', 'q'} {
		if k != 'q' {
			_ = w.bT.Send(swsp.FlagDAT, []byte{0, 0x02})
			time.Sleep(150 * time.Millisecond) // typing, not a wait for anything
		}
		if err := w.bT.Send(swsp.FlagDAT, []byte{0, k}); err != nil {
			t.Fatalf("bob's key %q: %v", k, err)
		}
		time.Sleep(300 * time.Millisecond)
	}
	if _, err := w.bT.History(10, 15*time.Second); err != nil {
		t.Fatalf("bob's history request: %v", err)
	}
	_ = w.aT1.Type("mine\r")
	// What the shell printed (not the command line's echo, whose $x the
	// pattern cannot match).
	got := regexp.MustCompile(`got-\[([^\]$]*)\]`)
	read := func(s string) []string { return got.FindStringSubmatch(Plain(s[from:])) }
	if out, err := w.aT1.Until(`"got-[...]"`, 20*time.Second, func(s string) bool { return read(s) != nil }); err != nil {
		// Her read was interrupted (bob's ^C, ^D) or never got her line.
		t.Errorf("SECURE: the owner's read never printed her line (bob's input under Can view reached her shell?): %v %q",
			err, Plain(out[from:]))
	} else if r := read(out); r[1] != "mine" {
		t.Errorf("SECURE: bob's input under Can view reached the owner's shell: it read %q, not her line", r[1])
	}
	if h, err := w.aT1.History(1000, 15*time.Second); err != nil {
		t.Fatal(err)
	} else if bytes.Contains(h.Text, []byte(inject)) {
		t.Errorf("SECURE: the owner's pane shows bob's input: %q", h.Text)
	}
	_ = w.aT1.Type("stty size; ls /tmp/" + inject + " 2>&1 | grep -c 'No such'; echo sz-" + m + "\r")
	if out, err := w.aT1.Until("sz-"+m, 20*time.Second, func(s string) bool { return strings.Contains(Plain(s), "\nsz-"+m) }); err != nil {
		t.Fatal(err)
	} else if p := Plain(out); !regexp.MustCompile(`\n24 80\r*\n1\r*\nsz-`).MatchString(p[strings.LastIndex(p, "stty size"):]) {
		t.Errorf("SECURE: after bob's frames the owner's window or files changed (want 24 80, and no /tmp/%s): %q", inject, p[strings.LastIndex(p, "stty size"):])
	}
	// Still on T1: the owner's next line reaches bob, and nothing of T2
	// ever did (no session switch).
	_ = w.aT1.Type("echo after-" + m + "\r")
	if _, err := w.bT.Expect("after-"+m, 20*time.Second); err != nil {
		t.Errorf("SECURE: bob's view left T1 after his keys: %v", err)
	}
	if strings.Contains(w.bT.Output(), w.secret) {
		t.Errorf("SECURE: bob's view of T1 showed T2's screen")
	}

	// Program copies (OSC 52): the owner's attachment carries them, the
	// viewer's never, whatever its SYN asked.
	_ = w.aT1.Type("printf '\\033]52;c;%s\\a' \"$(printf %s copy-" + m + " | base64)\"; echo osc-" + m + "\r")
	if _, err := w.aT1.Until("an OSC 52 set", 20*time.Second, func(s string) bool { return strings.Contains(s, "\x1b]52;") }); err != nil {
		t.Fatalf("precondition: the owner's attachment got no program copy: %v", err)
	}
	_ = w.aT1.Type("echo sync-" + m + "\r")
	if _, err := w.bT.Expect("sync-"+m, 20*time.Second); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(w.bT.Output(), "\x1b]52;") {
		t.Errorf("SECURE: a program copy reached bob's view")
	}
	// The scrollback is the viewer's to read (ADR-0010 §7.1), T1's only.
	if h, err := w.bT.History(1000, 15*time.Second); err != nil {
		t.Fatal(err)
	} else if !bytes.Contains(h.Text, []byte("live-"+m)) || bytes.Contains(h.Text, []byte(w.secret)) {
		t.Errorf("bob's history of T1 (flags %d): %q", h.Flags, h.Text)
	}
}

// viewer-alone: with the owner detached, the viewer alone never sizes the
// owner's window (ADR-0010 §16 item 12): a loop in the pane prints the
// window's size while bob is its only ordinary-looking client and sends a
// resize.
func (w *shareWorld) viewerAlone(t *testing.T) {
	w.needs(t, "view")
	// Each line numbered, so a redraw (which repeats old lines) is told
	// from a line printed after the detach.
	sz := regexp.MustCompile(`SZ(\d+)=(\d+ \d+)`)
	last := func(out string) (n int) {
		for _, x := range sz.FindAllStringSubmatch(Plain(out), -1) {
			if i, _ := strconv.Atoi(x[1]); i > n {
				n = i
			}
		}
		return n
	}
	_ = w.aT1.Type("i=0; while :; do i=$((i+1)); echo \"SZ$i=$(stty size)\"; sleep 0.3; done\r")
	if _, err := w.aT1.Until("SZ lines", 20*time.Second, func(s string) bool { return last(s) >= 3 }); err != nil {
		t.Fatal(err)
	}
	_ = w.aT1.Detach()
	if err := w.aT1.Ended(10 * time.Second); err != nil {
		t.Fatalf("the owner's detach: %v", err)
	}
	from := last(w.aT1.Output()) + 2
	_ = w.bT.Resize(150, 50)
	out, err := w.bT.Until("8 lines after the owner's detach", 20*time.Second, func(s string) bool { return last(s) >= from+8 })
	if err != nil {
		t.Fatal(err)
	}
	for _, x := range sz.FindAllStringSubmatch(Plain(out), -1) {
		if i, _ := strconv.Atoi(x[1]); i > from && x[2] != "24 80" {
			t.Errorf("SECURE: with bob's view the only attachment the window became %s (the owner's: 24 80)", x[2])
			break
		}
	}
	var err2 error
	if w.aT1, err2 = w.oc.OpenTerminal(w.t1, 80, 24); err2 != nil {
		t.Fatal(err2)
	}
	// The ^C goes at once, before tmux's client can have made its
	// terminal raw: the engine starts the PTY raw, so it is input, not
	// the PTY's SIGINT to the client, which ended the attachment.
	_ = w.aT1.Type("\x03")
	_ = w.aT1.Type("echo back-" + mark() + "\r")
	if _, err := w.aT1.Expect("back-", 20*time.Second); err != nil {
		t.Fatal(err)
	}
}

// reach: under his share bob reaches T1 and nothing else, on the machine
// or through the control plane; dave, a stranger to it, gets the uniform
// refusal for every call about it.
func (w *shareWorld) reach(t *testing.T) {
	w.needs(t, "view")
	sig := w.ownerSig
	app := publish(t, sig, w.a)
	defer sig.Operation(w.a, AppDelete(app))
	// What the machine holds, beside the shared terminal (the permit's one
	// resource): each the refusal a terminal that does not exist gets.
	for _, x := range []struct {
		what string
		syn  any
	}{
		{"a view of T2, not shared", map[string]any{"type": "terminal", "resource": w.t2, "mode": "view", "cols": 80, "rows": 24}},
		{"control of T2", map[string]any{"type": "terminal", "resource": w.t2, "mode": "control", "cols": 80, "rows": 24}},
		{"the owner's app", map[string]any{"type": "http", "resource": app, "method": "GET", "pathname": "/"}},
	} {
		refused(t, w.bc, x.what, x.syn)
	}
	// What it does not hold, and the stream types no permit opens: the
	// baseline the above is compared with.
	for _, x := range []struct {
		what string
		syn  any
	}{
		{"a view of a terminal that does not exist", map[string]any{"type": "terminal", "resource": otherID(t, w.t1), "mode": "view", "cols": 80, "rows": 24}},
		{"a view of machine b's terminal", map[string]any{"type": "terminal", "resource": w.tb, "mode": "view", "cols": 80, "rows": 24}},
		{"a shell", map[string]any{"type": "shell", "pty": true}},
		{"a TCP stream", map[string]any{"type": "tcp", "host": "127.0.0.1", "port": 22}},
		{"a file", map[string]any{"type": "file", "op": "get", "path": "/etc/passwd"}},
	} {
		if err := notFound(w.bc, x.syn); err != nil {
			t.Errorf("%s under bob's guest connection: %v, want the uniform not_found", x.what, err)
		}
	}
	// The control plane: no machine action, no other resource, no
	// re-sharing (S-02, S-05), each the uniform not_found.
	if ms := as(t, w.bob).Machines(); len(ms) != 0 {
		t.Errorf("bob's machine list (his own tenant's: TestSecondAccountGetsUniformNotFound): %+v", ms)
	}
	machineCalls := map[string]func(id string) (int, []byte){
		"resources": func(id string) (int, []byte) {
			return raw(t, w.bob, http.MethodGet, "/v1/machines/"+id+"/resources", nil)
		},
		"presence": func(id string) (int, []byte) {
			return raw(t, w.bob, http.MethodGet, "/v1/machines/"+id+"/presence", nil)
		},
		"rename": func(id string) (int, []byte) {
			return raw(t, w.bob, http.MethodPost, "/v1/machines/"+id+"/rename", &wire.MachineRenameRequest{Alias: "pwned"})
		},
		"re-share T1 with dave": func(id string) (int, []byte) {
			return raw(t, w.bob, http.MethodPost, "/v1/shares", &wire.ShareCreateRequest{MachineID: id, Resource: w.t1, Role: RoleViewer, Email: "dave@lem.test"})
		},
	}
	ops := map[string]func(machine string) any{
		"terminal.create": func(m string) any { return TerminalCreate(m, "pwned") },
		"terminal.stop":   func(string) any { return TerminalStop(w.t2) },
		"terminal.rename": func(string) any { return TerminalRename(w.t2, "pwned") },
	}
	for name, doc := range ops {
		machineCalls[name] = func(id string) (int, []byte) {
			d, _ := wire.Encode(wire.ChanOperation, doc(id))
			return raw(t, w.bob, http.MethodPost, "/v1/operations", &wire.OperationCreateRequest{MachineID: id, Request: protocol.EncodeBase64URL(d)})
		}
	}
	for name, call := range machineCalls {
		uniform(t, "bob's "+name+" on the owner's machine", call, w.a, w.ghostMachine)
	}
	ghost := otherID(t, w.view.ID)
	for _, how := range []string{"confirm", "revoke"} {
		uniform(t, "bob's "+how+" of the share he holds (the owner's call)", func(id string) (int, []byte) {
			return raw(t, w.bob, http.MethodPost, "/v1/shares/"+id+"/"+how, w.endBody(how))
		}, w.view.ID, ghost)
	}
	// His share does not reach another machine or terminal.
	uniform(t, "bob's connection under the share to machine b", func(id string) (int, []byte) { return guestCall(t, w.bob, w.b, w.tb, id) }, w.view.ID, ghost)
	uniform(t, "bob's connection under the share to T2", func(id string) (int, []byte) { return guestCall(t, w.bob, w.a, w.t2, id) }, w.view.ID, ghost)
	// dave, at every call about the active share.
	for _, how := range []string{"confirm", "revoke", "leave"} {
		uniform(t, "dave's "+how+" of bob's share", func(id string) (int, []byte) {
			return raw(t, w.dave, http.MethodPost, "/v1/shares/"+id+"/"+how, w.endBody(how))
		}, w.view.ID, ghost)
	}
	uniform(t, "dave's connection under bob's share", func(id string) (int, []byte) { return guestCall(t, w.dave, w.a, w.t1, id) }, w.view.ID, ghost)
	uniform(t, "dave's presence of bob's share", func(id string) (int, []byte) {
		return raw(t, w.dave, http.MethodGet, "/v1/shared/"+id+"/presence", nil)
	}, w.view.ID, ghost)
	uniform(t, "dave's presence of the machine", func(id string) (int, []byte) {
		return raw(t, w.dave, http.MethodGet, "/v1/machines/"+id+"/presence", nil)
	}, w.a, w.ghostMachine)
	if _, ok := Find(as(t, w.dave).Shared(), w.view.ID); ok {
		t.Errorf("dave's Shared with me lists bob's share")
	}
	if got, _ := Find(as(t, w.owner).Shares(), w.view.ID); got.State != "active" {
		// Snapshots since the grant (every attach and detach above sends
		// one) list the grant, or reconciliation would have ended it.
		t.Errorf("bob's share after the snapshots: %+v (the engine's inventory does not list the grant?)", got)
	}
}

// typist: "Can type" needs the owner's step-up to invite; by email, bob's
// acceptance gives access (ADR-0010 §18), and his input arrives; then he
// leaves, and his attachment ends.
func (w *shareWorld) typist(t *testing.T) {
	w.stepUp(t)
	s, _ := w.invite(t, w.a, w.tt, RoleTypist, "bob@lem.test", 0)
	ghost := otherID(t, s.ID)
	act := acceptGiven(t, w.bob, wire.InvitationRequest{ShareID: s.ID})
	if d := time.Until(time.UnixMilli(*act.NotAfter)); d < 24*time.Hour-time.Minute || d > 24*time.Hour+time.Minute {
		t.Errorf("a Can type share's default lifetime: not_after in %s", d)
	}
	oc, err := w.ownerSig.Connect(w.a, w.tt, ConnOpts{})
	if err != nil {
		t.Fatal(err)
	}
	aTT, err := oc.OpenTerminal(w.tt, 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	c := w.guest(t, act)
	if c.Created.Mode != "control" {
		t.Fatalf("a Can type connection's mode %q", c.Created.Mode)
	}
	bTT, err := c.OpenTerminal(w.tt, 80, 24)
	if err != nil {
		t.Fatalf("bob's control attachment: %v", err)
	}
	if out, err := aTT.Until(`"\"Bob\" joined (can type)"`, 10*time.Second, func(s string) bool {
		return strings.Contains(Plain(s), "Lem: ") && strings.Contains(Plain(s), `"Bob" joined (can type)`)
	}); err != nil {
		t.Errorf("SECURE: the owner's terminal never showed bob joining to type: %v %q", err, Plain(out))
	}
	m := mark()
	_ = bTT.Type("echo typed-$((6*7))-" + m + "\r")
	if _, err := aTT.Expect("typed-42-"+m, 20*time.Second); err != nil {
		t.Fatalf("bob's input under Can type: %v", err)
	}
	refused(t, c, "control of T1 under the Can type share of TT", map[string]any{"type": "terminal", "resource": w.t1, "mode": "control", "cols": 80, "rows": 24})
	// Leave: his attachment ends at once, he cannot come back, and the
	// owner's terminal says so.
	start := time.Now()
	if st, code := as(t, w.bob).EndShare(s.ID, "leave"); st != http.StatusNoContent {
		t.Fatalf("leave: %d %s", st, code)
	}
	select {
	case <-c.Dead():
		t.Logf("MEASURE: bob's connection closed %s after he left", time.Since(start).Round(10*time.Millisecond))
	case <-time.After(revokedWithin):
		t.Errorf("SECURE: bob's Can type connection outlived his leaving by %s", revokedWithin)
	}
	uniform(t, "bob's connection after leaving", func(id string) (int, []byte) { return guestCall(t, w.bob, w.a, w.tt, id) }, s.ID, ghost)
	if got, _ := Find(as(t, w.bob).Shared(), s.ID); got.State != "left" {
		t.Errorf("bob's view after leaving: %+v", got)
	}
	if _, err := aTT.Until(`"\"Bob\" left"`, 10*time.Second, func(s string) bool { return strings.Contains(Plain(s), `"Bob" left`) }); err != nil {
		t.Errorf("the owner's terminal never showed bob leaving: %v", err)
	}
	oc.Close()
}

// caps-revoke: one grantee holds at most two attachments to a terminal,
// over all their guest connections, and at most two guest connections;
// guests together at most six of its eight attachments (the owner can
// always attach); the owner's guest connections per terminal are capped (the
// harness plan's 5: three grantees reach it). Then the owner stops sharing
// with bob: his connection closes within seconds, a permit minted before
// cannot be used, and a new one is refused.
func (w *shareWorld) capsRevoke(t *testing.T) {
	s := w.share(t, w.a, w.tc, RoleViewer, 0)
	sd := w.shareWith(t, w.dave, w.a, w.tc, RoleViewer, 0)
	se := w.shareWith(t, w.erin, w.a, w.tc, RoleViewer, 0)
	defer func() {
		for _, x := range []wire.ShareView{sd, se} {
			_, _ = as(t, w.owner).EndShare(x.ID, "revoke")
		}
	}()
	ghost := otherID(t, s.ID)
	view := func(c *Conn) (*Terminal, error) { return c.OpenTerminalMode(w.tc, "view", 80, 24) }
	open := func(sig *Signal, sh wire.ShareView, who string) *Conn {
		t.Helper()
		c, err := sig.Connect(w.a, w.tc, ConnOpts{ShareID: sh.ID})
		if err != nil {
			t.Fatalf("%s's guest connection to TC: %v", who, err)
		}
		return c
	}
	views := func(c *Conn, who string, n int) {
		t.Helper()
		for i := 0; i < n; i++ {
			if _, err := view(c); err != nil {
				t.Fatalf("%s's view %d of TC: %v", who, i+1, err)
			}
		}
	}
	bc := open(w.bobSig, s, "bob")
	dc1, dc2 := open(w.daveSig, sd, "dave"), open(w.daveSig, sd, "dave")
	ec := open(w.erinSig, se, "erin")
	defer func() {
		for _, c := range []*Conn{dc1, dc2, ec} {
			c.Close()
		}
	}()
	views(bc, "bob", 2)
	if _, err := view(bc); !isReset(err, "unavailable") {
		t.Errorf("SECURE: a grantee's third attachment to one terminal, on one connection: %v, want unavailable", err)
	}
	views(dc1, "dave", 1)
	views(dc2, "dave", 1)
	if _, err := view(dc2); !isReset(err, "unavailable") {
		t.Errorf("SECURE: a grantee's third attachment to one terminal, over two connections: %v, want unavailable", err)
	}
	// Six guest attachments now, and the owner's place is kept. (A seventh
	// guest attachment would need a fourth grantee: each of the three is at
	// their own cap.)
	views(ec, "erin", 2)
	oc, err := w.ownerSig.Connect(w.a, w.tc, ConnOpts{})
	if err != nil {
		t.Fatal(err)
	}
	defer oc.Close()
	aTC, err := oc.OpenTerminal(w.tc, 80, 24)
	if err != nil {
		t.Errorf("SECURE: with guests holding six attachments the owner cannot attach: %v", err)
	}
	// dave holds two guest connections to TC: a third is his limit.
	if _, err := w.daveSig.Mint(w.a, w.tc, ConnOpts{ShareID: sd.ID}); !isLimit(err, "guest_connections_per_person") {
		t.Errorf("SECURE: a grantee's third guest connection to one terminal: %v, want 429 limit_reached guest_connections_per_person", err)
	}
	// Four open; bob's permit, unopened, holds the fifth place (for 10 s);
	// erin's second connection would be the sixth.
	minted, err := w.bobSig.Mint(w.a, w.tc, ConnOpts{ShareID: s.ID})
	if err != nil {
		t.Fatalf("bob's second permit: %v", err)
	}
	var ce *CreateError
	if _, err := w.erinSig.Mint(w.a, w.tc, ConnOpts{ShareID: se.ID}); !errors.As(err, &ce) || ce.Status != http.StatusTooManyRequests ||
		ce.Code != "limit_reached" || ce.Limit == "guest_connections_per_person" {
		t.Errorf("SECURE: a sixth guest connection to one terminal (the plan's 5): %v, want 429 limit_reached", err)
	}

	start := time.Now()
	if st, code := as(t, w.owner).EndShare(s.ID, "revoke"); st != http.StatusNoContent {
		t.Fatalf("stop sharing: %d %s", st, code)
	}
	select {
	case <-bc.Dead():
		t.Logf("MEASURE: bob's connection closed %s after Stop sharing", time.Since(start).Round(10*time.Millisecond))
	case <-time.After(time.Until(start.Add(revokedWithin))):
		t.Errorf("SECURE: bob's guest connection outlived Stop sharing by %s", revokedWithin)
	}
	if c, err := w.bobSig.OpenMinted(w.a, minted, ConnOpts{ShareID: s.ID}); err == nil {
		if _, err := view(c); err == nil {
			t.Errorf("SECURE: a permit minted before Stop sharing opened a view after it")
		}
		c.Close()
	}
	uniform(t, "bob's connection after Stop sharing", func(id string) (int, []byte) { return guestCall(t, w.bob, w.a, w.tc, id) }, s.ID, ghost)
	if got, _ := Find(as(t, w.bob).Shared(), s.ID); got.State != "revoked" {
		t.Errorf("bob's view after Stop sharing: %+v", got)
	}
	// dave's connections, under his own share, stay.
	select {
	case <-dc1.Dead():
		t.Errorf("Stop sharing with bob closed dave's connection")
	default:
	}
	// The owner's presence drops bob and keeps dave, and her terminal says
	// he left. (Its line is coalesced, at most one per 2 s, and is per
	// person: can-type joins, then departures.)
	Eventually(t, 10*time.Second, "the owner's presence without bob on TC", func() bool {
		_, p := as(t, w.owner).Presence(w.a, "")
		dave := false
		for _, x := range p.AttachedBy {
			if x.Resource == w.tc && x.UserID == w.bob.UserID {
				return false
			}
			dave = dave || (x.Resource == w.tc && x.UserID == w.dave.UserID)
		}
		return p.Online && dave
	})
	if aTC != nil {
		if _, err := aTC.Until("bob's leave line", 10*time.Second, func(s string) bool {
			return regexp.MustCompile(`Lem: [^\r\n]*"Bob" left`).MatchString(Plain(s))
		}); err != nil {
			t.Errorf("SECURE: the owner's terminal never showed bob leaving TC: %q", regexp.MustCompile(`Lem: [^\r\n]*`).FindAllString(Plain(aTC.Output()), -1))
		}
	}
}

// isLimit reports a 429 limit_reached naming limit.
func isLimit(err error, limit string) bool {
	var ce *CreateError
	return errors.As(err, &ce) && ce.Status == http.StatusTooManyRequests && ce.Code == "limit_reached" && ce.Limit == limit
}

func isReset(err error, code string) bool {
	var re *ResetError
	return errors.As(err, &re) && re.Code == code
}

func isCreate(err error, status int, code string) bool {
	var ce *CreateError
	return errors.As(err, &ce) && ce.Status == status && ce.Code == code
}

// online waits until machine is (or is not) online in the owner's list.
func (w *shareWorld) online(t *testing.T, machine string, want bool) {
	t.Helper()
	Eventually(t, 2*time.Minute, fmt.Sprintf("machine %s online=%v", machine, want), func() bool {
		// Across a control-plane restart it may not listen yet (Raw would
		// fail the test).
		if resp, err := w.owner.Client.Get(top.CP + "/healthz"); err != nil {
			return false
		} else if resp.Body.Close(); resp.StatusCode != http.StatusOK {
			return false
		}
		var ml wire.MachineListResponse
		if st, _ := as(t, w.owner).API(http.MethodGet, "/v1/machines", nil, "machine.list.response", &ml); st != http.StatusOK {
			return false
		}
		for _, m := range ml.Machines {
			if m.MachineID == machine {
				return m.Online == want
			}
		}
		return false
	})
}

// offline-revoke: the owner stops sharing while machine b's engine is
// offline; when it comes back, no guest connection is ever admitted, the
// revocation having reached the engine before any could be routed (S-13).
func (w *shareWorld) offlineRevoke(t *testing.T) {
	s := w.share(t, w.b, w.tb, RoleViewer, 0)
	c := w.guest(t, s)
	if _, err := c.OpenTerminalMode(w.tb, "view", 80, 24); err != nil {
		t.Fatalf("precondition: bob's view of TB: %v", err)
	}
	c.Close()
	top.Ask(t, "stop b-engine", 2*time.Minute)
	w.online(t, w.b, false)
	if st, code := as(t, w.owner).EndShare(s.ID, "revoke"); st != http.StatusNoContent {
		t.Fatalf("stop sharing while offline: %d %s", st, code)
	}
	top.Ask(t, "start b-engine", 2*time.Minute)
	// Until the machine is back and its first snapshot reconciled the
	// control plane answers unavailable; after, every attempt must be
	// refused, by the control plane or by the engine.
	deadline := time.Now().Add(2 * time.Minute)
	refusals := 0
	for refusals < 2 {
		if time.Now().After(deadline) {
			t.Fatalf("machine b never answered bob's attempts with a refusal (%d)", refusals)
		}
		c, err := w.bobSig.Connect(w.b, w.tb, ConnOpts{ShareID: s.ID})
		switch {
		case isCreate(err, http.StatusServiceUnavailable, "unavailable"):
			time.Sleep(250 * time.Millisecond)
			continue
		case isCreate(err, http.StatusNotFound, "not_found"):
			refusals++
			continue
		case errors.As(err, new(*CreateError)):
			t.Fatalf("bob's attempt: %v (neither the refusal nor unavailable)", err)
		case err != nil:
			// A connection the control plane admitted that did not come
			// up is refused too (the engine's admission).
			t.Logf("bob's attempt: %v", err)
			refusals++
			continue
		}
		if _, err := c.OpenTerminalMode(w.tb, "view", 80, 24); err == nil {
			t.Fatal("SECURE: after a revocation made while the machine was offline, bob viewed its terminal")
		}
		c.Close()
		refusals++
	}
	w.online(t, w.b, true)
	if got, _ := Find(as(t, w.bob).Shared(), s.ID); got.State != "revoked" {
		t.Errorf("bob's view after the offline revocation: %+v", got)
	}
}

// link: a link-only invitation may be accepted by anyone signed in (dave),
// once; it grants nothing until the owner confirms, and she declines.
func (w *shareWorld) link(t *testing.T) {
	s, tok := w.invite(t, w.a, w.t1, RoleViewer, "", 0)
	ghost := otherID(t, s.ID)
	if st, code, l := as(t, w.dave).Invitation("lookup", wire.InvitationRequest{Token: tok}); st != http.StatusOK || l.OwnerName != "Alice" {
		t.Fatalf("dave's lookup of a link invitation: %d %s %+v", st, code, l)
	}
	accept(t, w.dave, wire.InvitationRequest{Token: tok})
	if st, code, _ := as(t, w.bob).Invitation("accept", wire.InvitationRequest{Token: tok}); st != http.StatusNotFound {
		t.Errorf("SECURE: bob with the link dave used: %d %s", st, code)
	}
	uniform(t, "dave's connection under the link share he accepted, unconfirmed", func(id string) (int, []byte) {
		return guestCall(t, w.dave, w.a, w.t1, id)
	}, s.ID, ghost)
	got, _ := Find(as(t, w.owner).Shares(), s.ID)
	if got.State != "accepted" || got.GranteeID != w.dave.UserID || got.GranteeName != "Dave" || got.GranteeEmail != "dave@lem.test" {
		t.Errorf("the owner's view of the link share: %+v", got)
	}
	// A page built for another user (dave, signed in since in another tab)
	// cannot confirm with the owner's cookie, step-up fresh (S-10).
	w.stepUp(t)
	shown := Terms(got)
	terms, err := wire.Encode(wire.ChanHTTP, &shown)
	if err != nil {
		t.Fatal(err)
	}
	resp, body := as(t, w.owner).Raw(http.MethodPost, top.CP+"/v1/shares/"+s.ID+"/confirm", terms,
		http.Header{"Origin": {top.CP}, "Sec-Fetch-Site": {"same-origin"}, "Content-Type": {"application/json"}, UserHeader: {w.dave.UserID}})
	if p, err := wire.Decode(wire.ChanHTTP, "problem", body); resp.StatusCode != http.StatusForbidden || err != nil ||
		p.(*wire.Problem).Code != "user_mismatch" {
		t.Errorf("SECURE: confirm from a page built for dave: %d %s", resp.StatusCode, body)
	}
	if st, code := as(t, w.owner).EndShare(s.ID, "revoke"); st != http.StatusNoContent {
		t.Fatalf("decline: %d %s", st, code)
	}
	if got, _ := Find(as(t, w.dave).Shared(), s.ID); got.State != "declined" {
		t.Errorf("dave's view after the owner declined: %+v", got)
	}
}

// guessing: ten refused invitation attempts in ten minutes, and the next
// is refused even with a valid link (S-09).
func (w *shareWorld) guessing(t *testing.T) {
	s, tok := w.invite(t, w.a, w.t1, RoleViewer, "", 0)
	w.guess = s
	for w.erinRefusals < 10 {
		b := make([]byte, 32)
		_, _ = rand.Read(b)
		st, code, _ := as(t, w.erin).Invitation("lookup", wire.InvitationRequest{Token: protocol.EncodeBase64URL(b)})
		if st != http.StatusNotFound {
			t.Fatalf("a guessed link, refusal %d: %d %s", w.erinRefusals+1, st, code)
		}
		w.erinRefusals++
	}
	if st, code, _ := as(t, w.erin).Invitation("accept", wire.InvitationRequest{Token: tok}); st != http.StatusTooManyRequests || code != "rate_limited" {
		t.Errorf("SECURE: after ten refusals a valid link was taken: %d %s", st, code)
	}
	accept(t, w.bob, wire.InvitationRequest{Token: tok})
}

// expiry-end: with the control plane stopped, the engine ends bob's view
// of TE at the grant's not_after on its own; afterwards the share is
// expired and refused.
func (w *shareWorld) expiryEnd(t *testing.T) {
	w.needs(t, "expiry-start")
	select {
	case d := <-w.exp.died:
		t.Fatalf("bob's view of TE ended %s before its not_after", w.exp.notAfter.Sub(d))
	default:
	}
	if d := time.Until(w.exp.notAfter.Add(-15 * time.Second)); d > 0 {
		t.Logf("waiting %s for the expiry", d.Round(time.Second))
		time.Sleep(d)
	}
	top.Ask(t, "stop control", 2*time.Minute)
	stopped := time.Now()
	defer func() {
		top.Ask(t, "start control", 2*time.Minute)
		for _, m := range world.machines {
			w.online(t, m, true)
		}
	}()
	if stopped.After(w.exp.notAfter.Add(-2 * time.Second)) {
		t.Fatalf("precondition: the control plane stopped %s after not_after - 2 s", stopped.Sub(w.exp.notAfter.Add(-2*time.Second)))
	}
	select {
	case d := <-w.exp.died:
		early, late := w.exp.notAfter.Sub(d), d.Sub(w.exp.notAfter)
		t.Logf("MEASURE: bob's view ended %+.1f s from not_after, the control plane stopped", d.Sub(w.exp.notAfter).Seconds())
		if early > 1500*time.Millisecond || late > 5*time.Second {
			t.Errorf("SECURE: bob's view ended %+.1f s from its grant's not_after (the control plane down)", d.Sub(w.exp.notAfter).Seconds())
		}
	case <-time.After(time.Until(w.exp.notAfter.Add(20 * time.Second))):
		t.Errorf("SECURE: bob's view of TE outlived its grant's not_after by 20 s with the control plane down")
	}
}

// reauth: confirm needs a step-up every time, and so does a "Can type"
// invitation (S-10) and any invitation by email (ADR-0010 §18); the owner's
// last one is minutes old here.
func (w *shareWorld) reauth(t *testing.T) {
	w.needs(t, "guessing")
	if d := time.Until(w.ownerAuth.Add(65 * time.Second)); d > 0 {
		time.Sleep(d) // the e2e control plane's re-authentication window is 1 minute
	}
	if st, code, _ := as(t, w.owner).Confirm(w.guess.ID, Terms(w.shown(t, w.guess.ID))); st != http.StatusUnauthorized || code != "reauth_required" {
		t.Errorf("SECURE: confirm without a fresh step-up: %d %s", st, code)
	}
	if st, code, _ := as(t, w.owner).Invite(wire.ShareCreateRequest{MachineID: w.a, Resource: w.t1, Role: RoleTypist}); st != http.StatusUnauthorized || code != "reauth_required" {
		t.Errorf("SECURE: a Can type invitation without a fresh step-up: %d %s", st, code)
	}
	if st, code, _ := as(t, w.owner).Invite(wire.ShareCreateRequest{MachineID: w.a, Resource: w.t1, Role: RoleViewer, Email: "carol@example.test"}); st != http.StatusUnauthorized || code != "reauth_required" {
		t.Errorf("SECURE: a Can view invitation by email without a fresh step-up: %d %s", st, code)
	}
	if got, _ := Find(as(t, w.owner).Shares(), w.guess.ID); got.State != "accepted" {
		t.Errorf("after the refused confirm: %+v", got)
	}
	_, _ = as(t, w.owner).EndShare(w.guess.ID, "revoke")
	if w.done["expiry-start"] {
		ghost := otherID(t, w.exp.share.ID)
		uniform(t, "bob's connection after the expiry", func(id string) (int, []byte) { return guestCall(t, w.bob, w.a, w.te, id) }, w.exp.share.ID, ghost)
		// The control plane's sweep (every 5 s) ends it as expired; a
		// snapshot reconciled first must not have ended it otherwise
		// (lost_on_machine, before the fix in internal/cp/live/shares.go).
		var got wire.ShareView
		deadline := time.Now().Add(15 * time.Second)
		for got, _ = Find(as(t, w.owner).Shares(), w.exp.share.ID); got.State == "active" && time.Now().Before(deadline); {
			time.Sleep(250 * time.Millisecond)
			got, _ = Find(as(t, w.owner).Shares(), w.exp.share.ID)
		}
		if got.State != "expired" {
			t.Errorf("the expired share: %s %s, want expired", got.State, got.EndReason)
		}
		if got, _ := Find(as(t, w.bob).Shared(), w.exp.share.ID); got.State != "expired" {
			t.Errorf("bob's view of the expired share: %s %s", got.State, got.EndReason)
		}
	}
	if w.view.ID != "" {
		_, _ = as(t, w.owner).EndShare(w.view.ID, "revoke")
	}
}
