// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/entitlements"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	trm3      = "trm_01JDX5Q0Z8K3M4N5P6R7S8T9T3"
	noShare   = "shr_01JDX5Q0Z8K3M4N5P6R7S8T9Z9"
	noMachine = "m_01NOSUCHMACHINE0000000000"
)

type sworld struct {
	t              *testing.T
	h              *cptest.Harness
	alice, bob     *cptest.Browser
	aliceID, bobID string
	m              *cptest.Machine
	ctl            *cptest.Socket
	seq            uint64
	// Sent in every snapshot after the terminals.
	apps     []wire.InventoryItem
	attached []wire.Attachment
}

// opts go first so cptest.WithPlans applies; v1 makes the engine one that
// predates sharing.
func sharingSetup(t *testing.T, v1 bool, opts ...func(*cptest.Setup)) *sworld {
	t.Helper()
	opts = append(append([]func(*cptest.Setup){cptest.WithFastTiming}, opts...), cptest.WithSharing)
	h := cptest.New(t, opts...)
	w := &sworld{t: t, h: h, alice: h.NewBrowser(), bob: h.NewBrowser()}
	w.alice.Login("idp", cptest.Alice.Subject)
	w.bob.Login("idp", cptest.Bob.Subject)
	_, _, w.aliceID = w.alice.Me()
	_, _, w.bobID = w.bob.Me()
	w.m = cptest.EnrollMachine(t, w.alice, h.NewEngine("192.0.2.10"))
	if v1 {
		w.m.First()
	}
	w.ctl = w.m.Connect(t, h)
	w.snap()
	return w
}

func (w *sworld) snap(grants ...wire.ShareItem) []string {
	w.t.Helper()
	w.seq++
	items := append([]wire.InventoryItem{cptest.Terminal(trm), cptest.Terminal(trm2), cptest.Terminal(trm3)}, w.apps...)
	if w.m.Negotiated < wire.VersionSharing {
		w.m.Snapshot(w.t, w.ctl, w.seq, items...)
		return nil
	}
	return w.m.SnapshotV2(w.t, w.ctl, w.seq, grants, w.attached, items...)
}

func item(s wire.ShareView) wire.ShareItem {
	var na int64
	if s.NotAfter != nil {
		na = *s.NotAfter
	}
	return wire.ShareItem{ID: s.ID, Resource: s.Resource, Grantee: wire.ShareGrantee{Kind: "user", Sub: s.GranteeID},
		Role: s.Role, NotAfter: na}
}

func (w *sworld) invite(resource, role, email string) (wire.ShareView, string) {
	w.t.Helper()
	r := w.tryInvite(resource, role, email)
	if r.Status != http.StatusCreated {
		w.t.Fatalf("invite: %d %s", r.Status, r.Body)
	}
	c := cptest.Body[wire.ShareCreateResponse](w.t, r, "share.create.response")
	return c.Share, c.Token
}

func (w *sworld) tryInvite(resource, role, email string) *cptest.Response {
	return w.tryInviteFor(resource, role, email, 0)
}

func (w *sworld) tryInviteFor(resource, role, email string, lifetime time.Duration) *cptest.Response {
	body := map[string]any{"machine_id": w.m.ID, "resource": resource, "role": role}
	if lifetime > 0 {
		body["lifetime"] = int64(lifetime / time.Second)
	}
	if email != "" {
		body["email"] = email
	}
	return w.alice.Do(http.MethodPost, "/v1/shares", body)
}

func invitation(b *cptest.Browser, what, tok, id string) *cptest.Response {
	body := map[string]string{}
	if tok != "" {
		body["token"] = tok
	}
	if id != "" {
		body["share_id"] = id
	}
	return b.Do(http.MethodPost, "/v1/invitations/"+what, body)
}

func (w *sworld) accept(b *cptest.Browser, tok string) wire.ShareView {
	w.t.Helper()
	r := invitation(b, "accept", tok, "")
	if r.Status != http.StatusOK {
		w.t.Fatalf("accept: %d %s", r.Status, r.Body)
	}
	return cptest.Body[wire.ShareResponse](w.t, r, "share.response").Share
}

func succeeded(doc *wire.ShareGrant) *wire.OperationResult {
	return &wire.OperationResult{Key: doc.Key, OpID: "op_01JDX5Q0Z8K3M4N5P6R7S8T9A0", State: "succeeded",
		Target: &doc.Target}
}

func failed(code string) func(doc *wire.ShareGrant) *wire.OperationResult {
	return func(doc *wire.ShareGrant) *wire.OperationResult {
		return &wire.OperationResult{Key: doc.Key, State: "failed",
			Error: &wire.OpError{Code: code, Message: "refused"}}
	}
}

func (w *sworld) terms(id string) map[string]any {
	w.t.Helper()
	s, err := w.h.Core.DB.ShareByID(w.t.Context(), id)
	if err != nil {
		return map[string]any{"grantee_id": w.bobID, "role": "terminal.viewer", "lifetime": 3600}
	}
	return map[string]any{"grantee_id": s.GranteeUserID, "role": string(s.Role), "lifetime": int64(s.Lifetime / time.Second)}
}

// reply nil: no share.grant is expected; reply returning nil: no answer.
func (w *sworld) confirm(b *cptest.Browser, id string, reply func(*wire.ShareGrant) *wire.OperationResult) (*cptest.Response, *wire.ShareGrant) {
	w.t.Helper()
	return w.confirmWith(b, id, w.terms(id), reply)
}

func (w *sworld) confirmWith(b *cptest.Browser, id string, body any, reply func(*wire.ShareGrant) *wire.OperationResult) (*cptest.Response, *wire.ShareGrant) {
	w.t.Helper()
	done := make(chan *cptest.Response, 1)
	go func() { done <- b.Do(http.MethodPost, "/v1/shares/"+id+"/confirm", body) }()
	var doc *wire.ShareGrant
	if reply != nil {
		req := cptest.Expect[wire.OperationRequestMsg](w.t, w.ctl, wait)
		raw, err := protocol.DecodeBase64URL(req.Request)
		if err != nil {
			w.t.Fatal(err)
		}
		v, err := wire.Decode(wire.ChanOperation, "", raw)
		if err != nil {
			w.t.Fatalf("the share.grant document: %v %s", err, raw)
		}
		var ok bool
		if doc, ok = v.(*wire.ShareGrant); !ok {
			w.t.Fatalf("the engine got %T, want share.grant", v)
		}
		if res := reply(doc); res != nil {
			res.Envelope, res.RequestID = cptest.Env(), req.ID
			w.ctl.Send(res)
		}
	}
	return <-done, doc
}

func (w *sworld) share(resource, role string) wire.ShareView {
	w.t.Helper()
	return w.shareFor(resource, role, 0)
}

func (w *sworld) shareFor(resource, role string, lifetime time.Duration) wire.ShareView {
	w.t.Helper()
	r := w.tryInviteFor(resource, role, "", lifetime)
	if r.Status != http.StatusCreated {
		w.t.Fatalf("invite: %d %s", r.Status, r.Body)
	}
	c := cptest.Body[wire.ShareCreateResponse](w.t, r, "share.create.response")
	sv, tok := c.Share, c.Token
	w.accept(w.bob, tok)
	r, _ = w.confirm(w.alice, sv.ID, succeeded)
	if r.Status != http.StatusOK {
		w.t.Fatalf("confirm: %d %s", r.Status, r.Body)
	}
	act := cptest.Body[wire.ShareResponse](w.t, r, "share.response").Share
	if act.State != "active" {
		w.t.Fatalf("confirmed %+v", act)
	}
	w.snap(item(act))
	return act
}

func (w *sworld) guest(sig *cptest.Socket, s wire.ShareView) wire.ConnectionCreateResponse {
	w.t.Helper()
	r := w.bob.GuestConnection(s.ID, w.m.ID, s.Resource, "auto")
	if r.Status != http.StatusCreated {
		w.t.Fatalf("guest connection: %d %s", r.Status, r.Body)
	}
	cr := cptest.Body[wire.ConnectionCreateResponse](w.t, r, "connection.create.response")
	sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cr.CID})
	if req := cptest.Expect[wire.ConnectionRequest](w.t, w.ctl, wait); req.CID != cr.CID || req.Permit != cr.Permit {
		w.t.Fatalf("connection.request %+v", req)
	}
	w.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: cr.CID})
	cptest.Expect[wire.ConnectionEstablished](w.t, sig, wait)
	return cr
}

func revocations(s *cptest.Socket, d time.Duration) (grants, permits []string) {
	deadline := time.Now().Add(d)
	for {
		v := s.Recv(time.Until(deadline))
		if v == nil {
			return grants, permits
		}
		if pr, ok := v.(*wire.PolicyRevoke); ok {
			grants = append(grants, pr.Grants...)
			permits = append(permits, pr.PermitIDs...)
		}
	}
}

func (w *sworld) stored(id string) store.Share {
	w.t.Helper()
	s, err := w.h.Core.DB.ShareByID(w.t.Context(), id)
	if err != nil {
		w.t.Fatal(err)
	}
	return s
}

func claims(t *testing.T, permit string) map[string]any {
	t.Helper()
	parts := strings.Split(permit, ".")
	payload, err := protocol.DecodeBase64URL(parts[1])
	if err != nil {
		t.Fatal(err)
	}
	var c map[string]any
	if err := json.Unmarshal(payload, &c); err != nil {
		t.Fatal(err)
	}
	return c
}

func same(a, b *cptest.Response) bool { return a.Status == b.Status && bytes.Equal(a.Body, b.Body) }

func TestSharingOffIsNotFound(t *testing.T) {
	parallel(t)
	h := cptest.New(t, cptest.WithFastTiming)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	m := cptest.EnrollMachine(t, b, h.NewEngine("192.0.2.10")).Sharing()
	ctl := m.Connect(t, h)
	// The version is the engine's and the control plane's to agree, whatever the deployment has
	// switched on: what is off is every route of sharing.
	if m.Negotiated != wire.VersionSharing {
		t.Fatalf("negotiated control version %d", m.Negotiated)
	}
	m.Snapshot(t, ctl, 1, cptest.Terminal(trm))
	if me := b.Do(http.MethodGet, "/v1/me", nil); me.Status != http.StatusOK || bytes.Contains(me.Body, []byte(`"sharing"`)) {
		t.Fatalf("me with sharing off: %d %s", me.Status, me.Body)
	}
	unknown := b.Do(http.MethodGet, "/v1/no-such-endpoint", nil)
	if unknown.Status != http.StatusNotFound {
		t.Fatalf("an unknown path: %d %s", unknown.Status, unknown.Body)
	}
	for _, c := range []struct {
		method, path string
		body         any
	}{
		{http.MethodPost, "/v1/shares", map[string]any{"machine_id": m.ID, "resource": trm, "role": "terminal.viewer"}},
		{http.MethodGet, "/v1/shares", nil},
		{http.MethodPost, "/v1/shares/" + noShare + "/confirm", nil},
		{http.MethodPost, "/v1/shares/" + noShare + "/revoke", nil},
		{http.MethodPost, "/v1/shares/" + noShare + "/leave", nil},
		{http.MethodPost, "/v1/invitations/lookup", map[string]string{"share_id": noShare}},
		{http.MethodPost, "/v1/invitations/accept", map[string]string{"share_id": noShare}},
		{http.MethodPost, "/v1/invitations/decline", map[string]string{"share_id": noShare}},
		{http.MethodGet, "/v1/shared", nil},
		{http.MethodGet, "/v1/shared/" + noShare + "/presence", nil},
		{http.MethodGet, "/v1/machines/" + m.ID + "/presence", nil},
		{http.MethodPost, "/v1/reports", map[string]string{"share_id": noShare, "reason": "spam"}},
	} {
		if r := b.Do(c.method, c.path, c.body); !same(r, unknown) {
			t.Errorf("sharing off, %s %s: %d %s", c.method, c.path, r.Status, r.Body)
		}
	}
	_, _, alice := b.Me()
	fp := protocol.EncodeBase64URL(token.Random(32))
	guest := b.Do(http.MethodPost, "/v1/connections", map[string]string{"user_id": alice, "machine_id": m.ID,
		"resource": trm, "fp_b": fp, "transport": "auto", "share_id": noShare})
	ghost := b.ConnectionsFor(alice, noMachine, trm, "auto")
	if guest.Status != http.StatusNotFound || !same(guest, ghost) {
		t.Fatalf("sharing off, a guest connection: %d %s", guest.Status, guest.Body)
	}
}

func TestShareFlow(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false)
	if w.m.Negotiated != wire.MaxVersion {
		t.Fatalf("negotiated %d", w.m.Negotiated)
	}
	sv, tok := w.invite(trm, "terminal.viewer", "")
	if sv.State != "invited" || sv.Resource != trm || sv.ResourceLabel != "shell" || sv.OwnerName != "Alice" ||
		sv.GranteeID != "" || sv.Lifetime != int64(7*24*time.Hour/time.Second) {
		t.Fatalf("invitation %+v", sv)
	}
	raw, _ := protocol.DecodeBase64URL(tok)
	var n int
	if err := w.h.Core.DB.SQL().QueryRow(`SELECT count(*) FROM shares WHERE token_hash = ?`, raw).Scan(&n); err != nil || n != 0 {
		t.Fatalf("the link token is stored as given: %d %v", n, err)
	}
	if err := w.h.Core.DB.SQL().QueryRow(`SELECT count(*) FROM shares WHERE token_hash = ?`, token.Hash(raw)).Scan(&n); err != nil || n != 1 {
		t.Fatalf("the token's hash is not stored: %d %v", n, err)
	}
	look := invitation(w.bob, "lookup", tok, "")
	if look.Status != http.StatusOK || cptest.Body[wire.ShareResponse](t, look, "share.response").Share.State != "invited" {
		t.Fatalf("lookup: %d %s", look.Status, look.Body)
	}
	acc := w.accept(w.bob, tok)
	if acc.State != "accepted" || acc.GranteeID != w.bobID {
		t.Fatalf("accepted %+v", acc)
	}
	w.ctl.Quiet(200 * time.Millisecond) // nothing granted before the owner confirms
	list := cptest.Body[wire.ShareListResponse](t, w.alice.Do(http.MethodGet, "/v1/shares", nil), "share.list.response")
	if len(list.Shares) != 1 || list.Shares[0].GranteeName != "Bob" || list.Shares[0].GranteeEmail != cptest.Bob.Email ||
		list.Shares[0].GranteeProvider != "IdP" || list.Shares[0].GranteeSince == nil {
		t.Fatalf("Alice's list %+v", list.Shares)
	}

	before := w.h.Clock.Now()
	r, doc := w.confirm(w.alice, sv.ID, succeeded)
	if r.Status != http.StatusOK {
		t.Fatalf("confirm: %d %s", r.Status, r.Body)
	}
	if doc.Kind != "share.grant" || doc.Target != (wire.Ref{Kind: "terminal", ID: trm}) || doc.Args.GrantID != sv.ID ||
		doc.Args.Grantee != (wire.ShareGrantee{Kind: "user", Sub: w.bobID}) || doc.Args.Role != "terminal.viewer" ||
		doc.Args.NotAfter != before.Add(7*24*time.Hour).Truncate(time.Second).UnixMilli() || doc.Args.Display != "Bob" {
		t.Fatalf("the share.grant document %+v", doc)
	}
	act := cptest.Body[wire.ShareResponse](t, r, "share.response").Share
	if act.State != "active" || act.NotAfter == nil || *act.NotAfter != doc.Args.NotAfter {
		t.Fatalf("active %+v", act)
	}
	if n := audits(t, &world{h: w.h}, audit.ShareGranted); n != 1 {
		t.Fatalf("%d share.granted", n)
	}
	w.snap(item(act))
	shared := cptest.Body[wire.SharedListResponse](t, w.bob.Do(http.MethodGet, "/v1/shared", nil), "shared.list.response")
	if len(shared.Shares) != 1 || shared.Shares[0].ID != sv.ID || shared.Shares[0].State != "active" ||
		shared.Shares[0].Email != "" || shared.Shares[0].OwnerEmail != cptest.Alice.Email {
		t.Fatalf("Bob's shared %+v", shared.Shares)
	}

	sig := w.bob.Signal()
	cr := w.guest(sig, act)
	if cr.Mode != "view" {
		t.Fatalf("a viewer's connection mode %q", cr.Mode)
	}
	c := claims(t, cr.Permit)
	if c["pv"] != float64(protocol.PermitVersionGuest) || c["sub"] != w.bobID || c["ten"] != w.alice.Principal().Tenant.ID ||
		c["grt"] != sv.ID || c["act"] != string(protocol.ActTerminalView) || c["res"] != trm ||
		c["aud"] != protocol.AudiencePrefix+w.m.ID {
		t.Fatalf("the guest permit's claims %v", c)
	}
	if n := audits(t, &world{h: w.h}, audit.ShareConnected); n != 1 {
		t.Fatalf("%d share.connected", n)
	}

	w.seq++
	w.m.SnapshotV2(t, w.ctl, w.seq, []wire.ShareItem{item(act)}, []wire.Attachment{
		{Resource: trm, Sub: w.aliceID, Mode: "control"}, {Resource: trm, Sub: w.bobID, Mode: "view"},
		{Resource: trm2, Sub: w.aliceID, Mode: "control"}},
		cptest.Terminal(trm), cptest.Terminal(trm2), cptest.Terminal(trm3))
	own := cptest.Body[wire.PresenceResponse](t, w.alice.Do(http.MethodGet, "/v1/machines/"+w.m.ID+"/presence", nil), "presence.response")
	if !own.Online || len(own.AttachedBy) != 3 || own.AttachedBy[1].Name != "Bob" || own.AttachedBy[1].Mode != "view" {
		t.Fatalf("Alice's presence %+v", own)
	}
	theirs := cptest.Body[wire.PresenceResponse](t, w.bob.Do(http.MethodGet, "/v1/shared/"+sv.ID+"/presence", nil), "presence.response")
	if !theirs.Online || len(theirs.AttachedBy) != 2 || theirs.AttachedBy[0].Name != "Alice" {
		t.Fatalf("Bob's presence %+v (the shared terminal only)", theirs)
	}

	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+sv.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("revoke: %d %s", r.Status, r.Body)
	}
	if cl := cptest.Expect[wire.ConnectionClosed](t, sig, wait); cl.CID != cr.CID || cl.Reason != "revoked" {
		t.Fatalf("Bob's connection %+v", cl)
	}
	grants, permits := revocations(w.ctl, 300*time.Millisecond)
	if !slices.Contains(grants, sv.ID) || !slices.Contains(permits, jti(t, cr.Permit)) {
		t.Fatalf("revoked grants %v permits %v", grants, permits)
	}
	if s := w.stored(sv.ID); s.State != store.ShareRevoked || !s.RevokePending {
		t.Fatalf("revoked %+v", s)
	}
	if r := w.bob.GuestConnection(sv.ID, w.m.ID, trm, "auto"); r.Status != http.StatusNotFound {
		t.Fatalf("a guest connection after Stop sharing: %d %s", r.Status, r.Body)
	}
	// The engine still lists it: revoked again; then it does not: done.
	if g := w.snap(item(act)); !slices.Contains(g, sv.ID) {
		t.Fatalf("a revoked grant the engine still lists is not revoked again: %v", g)
	}
	w.snap()
	if s := w.stored(sv.ID); s.RevokePending {
		t.Fatalf("revoke_pending after the engine dropped the grant %+v", s)
	}
	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+sv.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("second revoke: %d %s", r.Status, r.Body)
	}
}

// So that a connection closed within the test's wait was closed by the
// change itself, not a lease check.
func slowLeases(s *cptest.Setup) {
	t := *s.Server.Timing
	t.LeaseExtend, t.Lease = 30*time.Second, 2*time.Minute
	s.Server.Timing = &t
}

func TestShareLeave(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false, slowLeases)
	s := w.share(trm, "terminal.viewer")
	sig := w.bob.Signal()
	cr := w.guest(sig, s)
	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+s.ID+"/leave", nil); r.Status != http.StatusNotFound {
		t.Fatalf("the owner leaves: %d %s", r.Status, r.Body)
	}
	if r := w.bob.Do(http.MethodPost, "/v1/shares/"+s.ID+"/revoke", nil); r.Status != http.StatusNotFound {
		t.Fatalf("the grantee revokes: %d %s", r.Status, r.Body)
	}
	if r := w.bob.Do(http.MethodPost, "/v1/shares/"+s.ID+"/leave", nil); r.Status != http.StatusNoContent {
		t.Fatalf("leave: %d %s", r.Status, r.Body)
	}
	if cl := cptest.Expect[wire.ConnectionClosed](t, sig, wait); cl.CID != cr.CID {
		t.Fatalf("closed %+v", cl)
	}
	if g, _ := revocations(w.ctl, 300*time.Millisecond); !slices.Contains(g, s.ID) {
		t.Fatalf("a left grant is not revoked: %v", g)
	}
	if st := w.stored(s.ID); st.State != store.ShareLeft {
		t.Fatalf("left %+v", st)
	}
}

func TestShareConfirmEngineAnswers(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false)
	sv, tok := w.invite(trm, "terminal.viewer", "")
	w.accept(w.bob, tok)
	r, _ := w.confirm(w.alice, sv.ID, func(*wire.ShareGrant) *wire.OperationResult { return nil })
	if r.Status != http.StatusServiceUnavailable || r.Error() != "unavailable" {
		t.Fatalf("no answer: %d %s", r.Status, r.Body)
	}
	if s := w.stored(sv.ID); s.State != store.ShareAccepted {
		t.Fatalf("after no answer %+v", s)
	}
	revocations(w.ctl, 100*time.Millisecond) // the unanswered permit's revocation
	if r, _ := w.confirm(w.alice, sv.ID, succeeded); r.Status != http.StatusOK {
		t.Fatalf("retry: %d %s", r.Status, r.Body)
	}

	sv2, tok2 := w.invite(trm2, "terminal.viewer", "")
	w.accept(w.bob, tok2)
	if r, _ := w.confirm(w.alice, sv2.ID, failed("not_found")); r.Status != http.StatusConflict {
		t.Fatalf("a refused grant: %d %s", r.Status, r.Body)
	}
	if s := w.stored(sv2.ID); s.State != store.ShareEnded || s.EndReason != store.EndResourceGone {
		t.Fatalf("after not_found %+v", s)
	}

	sv3, tok3 := w.invite(trm3, "terminal.viewer", "")
	w.accept(w.bob, tok3)
	w.ctl.Close()
	eventually(t, "the machine offline", func() bool {
		ml := cptest.Body[wire.MachineListResponse](t, w.alice.Do(http.MethodGet, "/v1/machines", nil), "machine.list.response")
		return !ml.Machines[0].Online
	})
	if r, _ := w.confirm(w.alice, sv3.ID, nil); r.Status != http.StatusServiceUnavailable || r.Error() != "unavailable" {
		t.Fatalf("offline: %d %s", r.Status, r.Body)
	}
}

// Only the control plane's own confirmation may mint a share.grant permit.
func TestShareGrantNotAPageOperation(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false)
	doc := `{"key":"op-1","kind":"share.grant","target":{"kind":"terminal","id":"` + trm + `"},"args":{"grant_id":"` +
		noShare + `","grantee":{"kind":"user","sub":"` + w.bobID + `"},"role":"terminal.typist","not_after":` +
		strconvMs(w.h.Clock.Now().Add(time.Hour)) + `}}`
	r := w.alice.Do(http.MethodPost, "/v1/operations", map[string]string{"machine_id": w.m.ID,
		"request": protocol.EncodeBase64URL([]byte(doc))})
	if r.Status != http.StatusNotFound && r.Status != http.StatusBadRequest {
		t.Fatalf("share.grant from a page: %d %s", r.Status, r.Body)
	}
	w.ctl.Quiet(200 * time.Millisecond)
}

func strconvMs(t time.Time) string {
	b, _ := json.Marshal(t.UnixMilli())
	return string(b)
}

func TestGuestConnectionRefusedUniformly(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false)
	carol := w.h.NewBrowser()
	carol.Login("idp", cptest.Carol.Subject)
	invited, _ := w.invite(trm, "terminal.viewer", "")
	acc, tok := w.invite(trm, "terminal.viewer", "")
	w.accept(w.bob, tok)
	other := w.share(trm2, "terminal.viewer")
	gone := w.share(trm3, "terminal.viewer")
	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+gone.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("revoke: %d %s", r.Status, r.Body)
	}
	revocations(w.ctl, 200*time.Millisecond)
	ghost := w.bob.ConnectionsFor(w.bobID, noMachine, trm, "auto")
	if ghost.Status != http.StatusNotFound {
		t.Fatalf("a nonexistent machine: %d %s", ghost.Status, ghost.Body)
	}
	hub := w.h.Core.Hub
	try := func(name string, b *cptest.Browser, share, resource string) {
		t.Helper()
		before := hub.Conns()
		if r := b.GuestConnection(share, w.m.ID, resource, "auto"); !same(r, ghost) {
			t.Errorf("%s: %d %s", name, r.Status, r.Body)
		}
		if hub.Conns() != before {
			t.Errorf("%s: a connection was made", name)
		}
	}
	try("no share", w.bob, noShare, trm)
	try("another terminal's share", w.bob, other.ID, trm)
	try("an invited share", w.bob, invited.ID, trm)
	try("an accepted share", w.bob, acc.ID, trm)
	try("a revoked share", w.bob, gone.ID, trm3)
	try("another user under Bob's share", carol, other.ID, trm2)
	try("the owner under her own share", w.alice, other.ID, trm2)
	if r := w.bob.Connections(w.m.ID, trm2, "auto"); !same(r, ghost) {
		t.Errorf("an owner connection by the grantee: %d %s", r.Status, r.Body)
	}
	w.h.Clock.Advance(4 * 24 * time.Hour)
	w.bob.Me()
	w.h.Clock.Advance(3*24*time.Hour + time.Minute)
	try("an expired share", w.bob, other.ID, trm2)
	if g, _ := revocations(w.ctl, 500*time.Millisecond); !slices.Contains(g, other.ID) {
		t.Fatalf("an expired grant is not revoked: %v", g)
	}
	if st := w.stored(other.ID); st.State != store.ShareExpired {
		t.Fatalf("expired %+v", st)
	}
}

func TestGranteeHasNoMachineActions(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false)
	s := w.share(trm, "terminal.typist")
	stop := protocol.EncodeBase64URL([]byte(`{"key":"op-1","kind":"terminal.stop","target":{"kind":"terminal","id":"` + trm + `"},"args":{}}`))
	fp := protocol.EncodeBase64URL(token.Random(32))
	for _, c := range []struct {
		name, method, path string
		body               func(machine string) any
	}{
		{"resources", http.MethodGet, "/v1/machines/%s/resources", nil},
		{"presence", http.MethodGet, "/v1/machines/%s/presence", nil},
		{"rename", http.MethodPost, "/v1/machines/%s/rename", func(string) any { return map[string]string{"alias": "mine"} }},
		{"remove", http.MethodPost, "/v1/machines/%s/revoke", nil},
		{"operate", http.MethodPost, "/v1/operations", func(m string) any {
			return map[string]string{"machine_id": m, "request": stop}
		}},
		// The owner's connection path: no share_id, so no share decides it.
		{"connect as owner", http.MethodPost, "/v1/connections", func(m string) any {
			return map[string]string{"user_id": w.bobID, "machine_id": m, "resource": trm, "fp_b": fp, "transport": "auto"}
		}},
	} {
		do := func(machine string) *cptest.Response {
			var body any
			if c.body != nil {
				body = c.body(machine)
			}
			return w.bob.Do(c.method, strings.Replace(c.path, "%s", machine, 1), body)
		}
		if theirs, none := do(w.m.ID), do(noMachine); theirs.Status != http.StatusNotFound || !same(theirs, none) {
			t.Errorf("%s: %d %s; nonexistent: %d %s", c.name, theirs.Status, theirs.Body, none.Status, none.Body)
		}
	}
	if r := w.bob.Do(http.MethodPost, "/v1/shares/"+s.ID+"/confirm", w.terms(s.ID)); r.Status != http.StatusNotFound {
		t.Errorf("the grantee confirms: %d %s", r.Status, r.Body)
	}
	if m, _ := w.h.Core.DB.MachineByID(t.Context(), w.m.ID); m.Status != "active" || m.Alias == "mine" {
		t.Fatalf("the grantee changed the machine %+v", m)
	}
	w.ctl.Quiet(200 * time.Millisecond) // nothing reached the engine
}

func TestInvitationEmailBinding(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false)
	bound, tok := w.invite(trm, "terminal.viewer", "BOB@example.test")
	if bound.Email != cptest.Bob.Email {
		t.Fatalf("bound to %q", bound.Email)
	}
	bobOther := w.h.NewBrowser()
	bobOther.Login("other", cptest.Bob.Subject)
	carol := w.h.NewBrowser()
	carol.Login("idp", cptest.Carol.Subject)
	for name, b := range map[string]*cptest.Browser{"the owner": w.alice, "Bob at a provider not trusted for email": bobOther,
		"Carol, unverified": carol} {
		if r := invitation(b, "accept", tok, ""); r.Status != http.StatusForbidden || r.Error() != "invitation_mismatch" {
			t.Errorf("%s: %d %s", name, r.Status, r.Body)
		}
		if r := invitation(b, "accept", "", bound.ID); r.Status != http.StatusForbidden && r.Status != http.StatusNotFound {
			t.Errorf("%s by ID: %d %s", name, r.Status, r.Body)
		}
	}
	other, otok := w.invite(trm, "terminal.viewer", "someone@example.test")
	if r := invitation(w.bob, "accept", otok, ""); r.Status != http.StatusForbidden || r.Error() != "invitation_mismatch" {
		t.Errorf("a verified other address: %d %s", r.Status, r.Body)
	}
	if s := w.stored(bound.ID); s.State != store.ShareInvited {
		t.Fatalf("a refused acceptance changed it %+v", s)
	}
	shared := cptest.Body[wire.SharedListResponse](t, w.bob.Do(http.MethodGet, "/v1/shared", nil), "shared.list.response")
	if len(shared.Shares) != 1 || shared.Shares[0].ID != bound.ID {
		t.Fatalf("Bob's invitations %+v", shared.Shares)
	}
	if r, _, _ := w.acceptWith(w.bob, "", bound.ID, succeeded); r.Status != http.StatusOK {
		t.Fatalf("accept by ID: %d %s", r.Status, r.Body)
	}
	_ = other
	// A link invitation: by ID it needs the link.
	link, ltok := w.invite(trm2, "terminal.viewer", "")
	if r := invitation(carol, "accept", "", link.ID); r.Status != http.StatusNotFound && r.Status != http.StatusForbidden {
		t.Fatalf("a link invitation by ID: %d %s", r.Status, r.Body)
	}
	w.accept(carol, ltok)
	w.ctl.Quiet(200 * time.Millisecond)
	if r := carol.GuestConnection(link.ID, w.m.ID, trm2, "auto"); r.Status != http.StatusNotFound {
		t.Fatalf("Carol connects before Alice confirms: %d %s", r.Status, r.Body)
	}
	if s := w.stored(link.ID); s.State != store.ShareAccepted || s.GrantedAt != nil {
		t.Fatalf("granted before the owner confirmed %+v", s)
	}
}

func TestInvitationTokenLimits(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false)
	_, tok := w.invite(trm, "terminal.viewer", "")
	w.accept(w.bob, tok)
	carol := w.h.NewBrowser()
	carol.Login("idp", cptest.Carol.Subject)
	if r := invitation(carol, "accept", tok, ""); r.Status != http.StatusNotFound {
		t.Fatalf("a spent link: %d %s", r.Status, r.Body)
	}
	_, old := w.invite(trm2, "terminal.viewer", "")
	w.h.Clock.Advance(4 * 24 * time.Hour)
	carol.Me()
	w.h.Clock.Advance(3*24*time.Hour + time.Minute)
	if r := invitation(carol, "lookup", old, ""); r.Status != http.StatusNotFound {
		t.Fatalf("a link past 7 days: %d %s", r.Status, r.Body)
	}
	w.alice.Login("idp", cptest.Alice.Subject)
	w.bob.Login("idp", cptest.Bob.Subject)
	_, good := w.invite(trm3, "terminal.viewer", "")
	for range 8 { // and the two above: ten failures
		if r := invitation(carol, "accept", protocol.EncodeBase64URL(token.Random(32)), ""); r.Status != http.StatusNotFound {
			t.Fatalf("a guessed link: %d %s", r.Status, r.Body)
		}
	}
	if r := invitation(carol, "accept", good, ""); r.Status != http.StatusTooManyRequests || r.Error() != "rate_limited" {
		t.Fatalf("the 11th attempt, with a valid link: %d %s", r.Status, r.Body)
	}
	if r := invitation(w.bob, "lookup", good, ""); r.Status != http.StatusOK {
		t.Fatalf("another user is not limited by Carol's failures: %d %s", r.Status, r.Body)
	}
}

func TestShareStepUp(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false)
	sv, tok := w.invite(trm, "terminal.viewer", "")
	w.accept(w.bob, tok)
	w.h.Clock.Advance(11 * time.Minute) // past the re-authentication window
	if r := w.tryInvite(trm2, "terminal.typist", ""); r.Status != http.StatusUnauthorized || r.Error() != "reauth_required" {
		t.Fatalf("a Can type invitation without a step-up: %d %s", r.Status, r.Body)
	}
	if r := w.tryInvite(trm2, "terminal.viewer", ""); r.Status != http.StatusCreated {
		t.Fatalf("a Can view invitation: %d %s", r.Status, r.Body)
	}
	if r, _ := w.confirm(w.alice, sv.ID, nil); r.Status != http.StatusUnauthorized || r.Error() != "reauth_required" {
		t.Fatalf("confirm without a step-up: %d %s", r.Status, r.Body)
	}
	w.alice.StepUp(cptest.Alice.Subject)
	w.alice.As = w.bobID
	if r, _ := w.confirm(w.alice, sv.ID, nil); r.Status != http.StatusForbidden || r.Error() != "user_mismatch" {
		t.Fatalf("confirm from a page built for another user: %d %s", r.Status, r.Body)
	}
	w.alice.As = ""
	w.ctl.Quiet(100 * time.Millisecond)
	if s := w.stored(sv.ID); s.State != store.ShareAccepted {
		t.Fatalf("a refused confirmation changed it %+v", s)
	}
	if r, _ := w.confirm(w.alice, sv.ID, succeeded); r.Status != http.StatusOK {
		t.Fatalf("after the step-up: %d %s", r.Status, r.Body)
	}
}

func TestTypistNeedsRecentAuth(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false)
	s := w.shareFor(trm, "terminal.typist", 7*24*time.Hour)
	w.h.Clock.Advance(6 * time.Hour)
	w.bob.Me()
	w.h.Clock.Advance(7 * time.Hour)
	if r := w.bob.GuestConnection(s.ID, w.m.ID, trm, "auto"); r.Status != http.StatusUnauthorized || r.Error() != "reauth_required" {
		t.Fatalf("Can type, 13 h after sign-in: %d %s", r.Status, r.Body)
	}
	w.bob.StepUp(cptest.Bob.Subject)
	sig := w.bob.Signal()
	cr := w.guest(sig, s)
	if c := claims(t, cr.Permit); cr.Mode != "control" || c["act"] != string(protocol.ActTerminalAttach) {
		t.Fatalf("Can type: mode %q act %v", cr.Mode, c["act"])
	}
	w.ctl.Quiet(300 * time.Millisecond) // leases extended while it is recent
	w.h.Clock.Advance(12*time.Hour + time.Minute)
	if cl := cptest.Expect[wire.ConnectionClosed](t, sig, wait); cl.CID != cr.CID || cl.Reason != "revoked" {
		t.Fatalf("Can type past 12 h: %+v", cl)
	}
	if st := w.stored(s.ID); st.State != store.ShareActive {
		t.Fatalf("the share itself ended %+v", st)
	}
}

// On reconnect policy.revoke must come before any lease extension or
// routed connection.
func TestRevokeWhileOfflineSentFirst(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false)
	s := w.share(trm, "terminal.viewer")
	other := w.share(trm2, "terminal.viewer")
	// Alice's own connection, which attach extends.
	asig := w.alice.Signal()
	r := w.alice.Connections(w.m.ID, trm3, "auto")
	cr := cptest.Body[wire.ConnectionCreateResponse](t, r, "connection.create.response")
	asig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cr.CID})
	cptest.Expect[wire.ConnectionRequest](t, w.ctl, wait)
	w.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: cr.CID})
	cptest.Expect[wire.ConnectionEstablished](t, asig, wait)

	w.ctl.Close()
	eventually(t, "the machine offline", func() bool {
		ml := cptest.Body[wire.MachineListResponse](t, w.alice.Do(http.MethodGet, "/v1/machines", nil), "machine.list.response")
		return !ml.Machines[0].Online
	})
	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+s.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("revoke: %d %s", r.Status, r.Body)
	}
	if st := w.stored(s.ID); !st.RevokePending {
		t.Fatalf("not pending revocation %+v", st)
	}
	w.ctl = w.m.Connect(t, w.h)
	first := w.ctl.Recv(wait)
	pr, ok := first.(*wire.PolicyRevoke)
	if !ok || !slices.Equal(pr.Grants, []string{s.ID}) {
		t.Fatalf("the first message after hello_ack is %T %+v, want policy.revoke of the grant", first, first)
	}
	if le := cptest.Expect[wire.LeaseExtend](t, w.ctl, wait); le.CID != cr.CID {
		t.Fatalf("lease.extend %+v", le)
	}
	// Until the first snapshot is reconciled, no guest connection.
	if r := w.bob.GuestConnection(other.ID, w.m.ID, trm2, "auto"); r.Status != http.StatusServiceUnavailable {
		t.Fatalf("a guest connection before reconciliation: %d %s", r.Status, r.Body)
	}
	w.snap(item(other))
	if r := w.bob.GuestConnection(other.ID, w.m.ID, trm2, "auto"); r.Status != http.StatusCreated {
		t.Fatalf("after reconciliation: %d %s", r.Status, r.Body)
	}
	if st := w.stored(s.ID); st.RevokePending {
		t.Fatalf("still pending after the engine dropped it %+v", st)
	}
}

func TestDisabledAccountsEndShares(t *testing.T) {
	parallel(t)
	t.Run("owner", func(t *testing.T) {
		w := sharingSetup(t, false)
		s := w.share(trm, "terminal.viewer")
		sig := w.bob.Signal()
		cr := w.guest(sig, s)
		if _, err := w.h.Core.DB.SQL().Exec(`UPDATE users SET status = 'disabled' WHERE id = ?`, w.aliceID); err != nil {
			t.Fatal(err)
		}
		if cl := cptest.Expect[wire.ConnectionClosed](t, sig, wait); cl.CID != cr.CID {
			t.Fatalf("closed %+v", cl)
		}
		eventually(t, "the share ended", func() bool { return w.stored(s.ID).State == store.ShareEnded })
		if st := w.stored(s.ID); st.EndReason != store.EndOwnerDisabled {
			t.Fatalf("ended %+v", st)
		}
		if g, _ := revocations(w.ctl, 500*time.Millisecond); !slices.Contains(g, s.ID) {
			t.Fatalf("the disabled owner's grant is not revoked: %v", g)
		}
		if r := w.bob.GuestConnection(s.ID, w.m.ID, trm, "auto"); r.Status != http.StatusNotFound {
			t.Fatalf("a guest permit under a disabled owner: %d %s", r.Status, r.Body)
		}
	})
	t.Run("grantee", func(t *testing.T) {
		w := sharingSetup(t, false)
		s := w.share(trm, "terminal.viewer")
		sig := w.bob.Signal()
		w.guest(sig, s)
		if _, err := w.h.Core.DB.SQL().Exec(`UPDATE users SET status = 'disabled' WHERE id = ?`, w.bobID); err != nil {
			t.Fatal(err)
		}
		eventually(t, "the share revoked", func() bool { return w.stored(s.ID).State == store.ShareRevoked })
		if g, _ := revocations(w.ctl, 500*time.Millisecond); !slices.Contains(g, s.ID) {
			t.Fatalf("the disabled grantee's grant is not revoked: %v", g)
		}
	})
}

// A database restored to where a revoked share is active again: the
// engine's list is the authority.
func TestReconcileWithEngine(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false)
	s := w.share(trm, "terminal.viewer")
	w.snap() // within the grace: the snapshot may predate the grant
	if st := w.stored(s.ID); st.State != store.ShareActive {
		t.Fatalf("marked lost within the grace %+v", st)
	}
	w.snap(item(s))
	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+s.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("revoke: %d %s", r.Status, r.Body)
	}
	w.snap()
	revocations(w.ctl, 100*time.Millisecond)
	if _, err := w.h.Core.DB.SQL().Exec(`UPDATE shares SET state = 'active', ended_at = NULL, revoke_pending = 0
		WHERE id = ?`, s.ID); err != nil {
		t.Fatal(err)
	}
	if st := w.stored(s.ID); st.State != store.ShareActive {
		t.Fatalf("the restore %+v", st)
	}
	w.h.Clock.Advance(time.Minute)
	w.snap()
	if st := w.stored(s.ID); st.State != store.ShareEnded || st.EndReason != store.EndLostOnMachine || st.RevokePending {
		t.Fatalf("a share the engine lacks %+v", st)
	}
	if r := w.bob.GuestConnection(s.ID, w.m.ID, trm, "auto"); r.Status != http.StatusNotFound {
		t.Fatalf("Bob under a lost share: %d %s", r.Status, r.Body)
	}
	planted := wire.ShareItem{ID: noShare, Resource: trm2, Grantee: wire.ShareGrantee{Kind: "user", Sub: w.bobID},
		Role: "terminal.typist", NotAfter: w.h.Clock.Now().Add(time.Hour).UnixMilli()}
	g := w.snap(planted, item(s))
	if !slices.Contains(g, noShare) || !slices.Contains(g, s.ID) {
		t.Fatalf("grants the control plane does not hold active are not revoked: %v", g)
	}
}

// The engine drops expired grants itself, so a snapshot reconciled before
// the sweep must not end the share as lost_on_machine.
func TestReconcileLeavesExpiryToTheSweep(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false, func(s *cptest.Setup) {
		tm := *s.Server.Timing
		tm.ShareSweep = time.Hour // the snapshot comes first
		s.Server.Timing = &tm
	})
	s := w.shareFor(trm, "terminal.viewer", 5*time.Minute)
	w.snap(item(s))
	w.h.Clock.Advance(6 * time.Minute)
	w.snap()
	if st := w.stored(s.ID); st.State != store.ShareActive {
		t.Fatalf("an expired share the engine no longer lists, before the sweep: %s %s, want it left to the sweep", st.State, st.EndReason)
	}
	if r := w.bob.GuestConnection(s.ID, w.m.ID, trm, "auto"); r.Status != http.StatusNotFound {
		t.Fatalf("Bob under an expired share: %d %s", r.Status, r.Body)
	}
}

func plan(over map[string]string) map[string]string {
	p := entitlements.FreePlan(0).PlanValues()
	for k, v := range over {
		p[k] = v
	}
	return p
}

func TestInvitationLimits(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false, cptest.WithPlans(entitlements.FreePlan(0).PlanValues()))
	var first wire.ShareView
	for i := range 10 {
		s, _ := w.invite(trm, "terminal.viewer", "")
		if i == 0 {
			first = s
		}
	}
	if r := w.tryInvite(trm, "terminal.viewer", ""); r.Status != http.StatusTooManyRequests || r.Error() != "limit_reached" ||
		limitOf(t, r) != "people_per_resource" {
		t.Fatalf("the 11th person on a terminal: %d %s", r.Status, r.Body)
	}
	for range 10 {
		w.invite(trm2, "terminal.viewer", "")
	}
	if r := w.tryInvite(trm3, "terminal.viewer", ""); r.Status != http.StatusTooManyRequests || r.Error() != "limit_reached" ||
		limitOf(t, r) != "invitations_pending" {
		t.Fatalf("the 21st pending invitation: %d %s", r.Status, r.Body)
	}
	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+first.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("cancel: %d %s", r.Status, r.Body)
	}
	if r := w.tryInvite(trm3, "terminal.viewer", ""); r.Status != http.StatusTooManyRequests || r.Error() != "limit_reached" ||
		limitOf(t, r) != "invitations_per_day" {
		t.Fatalf("the 21st invitation in a day: %d %s", r.Status, r.Body)
	}
}

func TestShareAndGuestLimits(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false, cptest.WithPlans(plan(map[string]string{"shares": "1", "guest_connections": "1"})))
	s := w.share(trm, "terminal.viewer")
	sv, tok := w.invite(trm2, "terminal.viewer", "")
	w.accept(w.bob, tok)
	if r, _ := w.confirm(w.alice, sv.ID, nil); r.Status != http.StatusTooManyRequests || r.Error() != "limit_reached" ||
		limitOf(t, r) != "shares" {
		t.Fatalf("past the active-shares limit: %d %s", r.Status, r.Body)
	}
	if r := w.bob.GuestConnection(s.ID, w.m.ID, trm, "auto"); r.Status != http.StatusCreated {
		t.Fatalf("the first guest connection: %d %s", r.Status, r.Body)
	}
	if r := w.bob.GuestConnection(s.ID, w.m.ID, trm, "auto"); r.Status != http.StatusTooManyRequests || r.Error() != "limit_reached" ||
		limitOf(t, r) != "guest_connections" {
		t.Fatalf("past the guest-connections limit: %d %s", r.Status, r.Body)
	}
}

func TestOldEngine(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, true)
	if w.m.Negotiated != wire.Version {
		t.Fatalf("negotiated %d", w.m.Negotiated)
	}
	sv, tok := w.invite(trm, "terminal.viewer", "")
	w.accept(w.bob, tok)
	if r, _ := w.confirm(w.alice, sv.ID, nil); r.Status != http.StatusConflict || r.Error() != "engine_outdated" {
		t.Fatalf("confirm on an old engine: %d %s", r.Status, r.Body)
	}
	now := w.h.Clock.Now()
	if _, err := w.h.Core.DB.SQL().Exec(`UPDATE shares SET state = 'active', granted_at = ?, not_after = ? WHERE id = ?`,
		now.UnixMilli(), now.Add(time.Hour).UnixMilli(), sv.ID); err != nil {
		t.Fatal(err)
	}
	if st := w.stored(sv.ID); st.State != store.ShareActive {
		t.Fatalf("planted %+v", st)
	}
	if r := w.bob.GuestConnection(sv.ID, w.m.ID, trm, "auto"); r.Status != http.StatusNotFound {
		t.Fatalf("a guest connection to an old engine: %d %s", r.Status, r.Body)
	}
	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+sv.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("revoke: %d %s", r.Status, r.Body)
	}
	w.ctl.Quiet(300 * time.Millisecond) // a v1 engine is sent no grants (the socket refuses what v1 lacks)
}

func TestShareReports(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false)
	s := w.share(trm, "terminal.viewer")
	r := w.bob.Do(http.MethodPost, "/v1/reports", map[string]string{"share_id": s.ID, "reason": "spam", "text": "x"})
	if r.Status != http.StatusCreated {
		t.Fatalf("Bob's report: %d %s", r.Status, r.Body)
	}
	rs, err := w.h.Core.DB.Reports(t.Context())
	if err != nil || len(rs) != 1 || rs[0].SubjectUserID != w.aliceID || rs[0].ReporterUserID != w.bobID {
		t.Fatalf("stored %+v %v", rs, err)
	}
	carol := w.h.NewBrowser()
	carol.Login("idp", cptest.Carol.Subject)
	if r := carol.Do(http.MethodPost, "/v1/reports", map[string]string{"share_id": s.ID, "reason": "spam"}); r.Status != http.StatusNotFound {
		t.Fatalf("a report by no party: %d %s", r.Status, r.Body)
	}
	if r := w.alice.Do(http.MethodPost, "/v1/reports", map[string]string{"share_id": s.ID, "reason": "nonsense"}); r.Status != http.StatusBadRequest {
		t.Fatalf("a bad reason: %d %s", r.Status, r.Body)
	}
	for i := range 40 {
		r := w.bob.Do(http.MethodPost, "/v1/reports", map[string]string{"share_id": s.ID, "reason": "spam"})
		if r.Status == http.StatusCreated {
			continue
		}
		v, err := wire.Decode(wire.ChanHTTP, "problem", r.Body)
		if err != nil {
			t.Fatalf("the refusal is not a problem the contract takes: %v %s", err, r.Body)
		}
		if p := v.(*wire.Problem); r.Status != http.StatusTooManyRequests || p.Code != "rate_limited" || p.Contact != "abuse@lem.test" {
			t.Fatalf("report %d refused: %d %s", i, r.Status, r.Body)
		}
		return
	}
	t.Fatal("no report was refused")
}

// The owner's list says, of each terminal share, whether a guest connected under it while it let
// them type: from the control plane's record of the connection, a viewer's never counting, and
// still after the share ended. Only the owner is told.
func TestTypistConnectedInOwnersList(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false)
	typist := w.share(trm, "terminal.typist")
	viewer := w.share(trm2, "terminal.viewer")
	w.snap(item(typist), item(viewer))
	told := func() map[string]*bool {
		t.Helper()
		out := map[string]*bool{}
		for _, s := range cptest.Body[wire.ShareListResponse](t, w.alice.Do(http.MethodGet, "/v1/shares", nil), "share.list.response").Shares {
			out[s.ID] = s.TypistConnected
		}
		return out
	}
	is := func(when string, id string, want bool) {
		t.Helper()
		if got := told()[id]; got == nil || *got != want {
			t.Fatalf("%s: typist_connected of %s is %v, want %v", when, id, got, want)
		}
	}
	is("nobody connected", typist.ID, false)
	is("nobody connected", viewer.ID, false)
	sig := w.bob.Signal()
	w.guest(sig, viewer)
	is("a viewer connected", viewer.ID, false)
	is("a viewer connected", typist.ID, false)
	w.guest(sig, typist)
	is("the typist connected", typist.ID, true)
	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+typist.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("revoke: %d %s", r.Status, r.Body)
	}
	is("the share revoked", typist.ID, true)
	// The guest's Shared with me, which has the share they connected under, says nothing of it.
	shared := cptest.Body[wire.SharedListResponse](t, w.bob.Do(http.MethodGet, "/v1/shared", nil), "shared.list.response").Shares
	found := false
	for _, s := range shared {
		found = found || s.ID == typist.ID
		if s.TypistConnected != nil {
			t.Fatalf("the guest is told typist_connected of %s", s.ID)
		}
	}
	if !found {
		t.Fatalf("the guest's list lacks the share they connected under: %+v", shared)
	}
	// The guest's own list, of a terminal of their own that nobody connected to, says only that.
	m := cptest.EnrollMachine(t, w.bob, w.h.NewEngine("192.0.2.11")).Sharing()
	m.SnapshotV2(t, m.Connect(t, w.h), 1, nil, nil, cptest.Terminal(trm))
	r := w.bob.Do(http.MethodPost, "/v1/shares", map[string]any{"machine_id": m.ID, "resource": trm, "role": "terminal.typist"})
	if r.Status != http.StatusCreated {
		t.Fatalf("the guest's own invite: %d %s", r.Status, r.Body)
	}
	own := cptest.Body[wire.ShareListResponse](t, w.bob.Do(http.MethodGet, "/v1/shares", nil), "share.list.response").Shares
	if len(own) != 1 || own[0].MachineID != m.ID || own[0].TypistConnected == nil || *own[0].TypistConnected {
		t.Fatalf("the guest's own list %+v", own)
	}
}

// A guest who may type connects only once the record the owner's Agent view reads is written; a
// viewer's connection is not held to it.
func TestTypistConnectionNeedsItsRecord(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false)
	typist := w.share(trm, "terminal.typist")
	viewer := w.share(trm2, "terminal.viewer")
	w.snap(item(typist), item(viewer))
	ddl, err := w.h.Core.DB.SQL().Conn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ddl.Close() })
	if _, err := ddl.ExecContext(t.Context(), `CREATE TRIGGER planted_fail BEFORE INSERT ON audit_events
		WHEN NEW.type = 'share.connected' BEGIN SELECT RAISE(ABORT, 'planted'); END`); err != nil {
		t.Fatal(err)
	}
	r := w.bob.GuestConnection(typist.ID, w.m.ID, trm, "auto")
	if r.Status != http.StatusInternalServerError || strings.Contains(string(r.Body), "permit") {
		t.Fatalf("a typist's connection with no record: %d %s", r.Status, r.Body)
	}
	if r := w.bob.GuestConnection(viewer.ID, w.m.ID, trm2, "auto"); r.Status != http.StatusCreated {
		t.Fatalf("a viewer's connection with no record: %d %s", r.Status, r.Body)
	}
}
