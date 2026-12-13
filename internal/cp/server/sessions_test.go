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
	"context"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const firefoxLinux = "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0"

// signInAs signs sub in at issuer with a User-Agent on the callback, as a
// browser sends it.
func signInAs(t *testing.T, h *cptest.Harness, issuer, sub, ua string) *cptest.Browser {
	t.Helper()
	b := h.NewBrowser()
	cb := b.Authorize(b.StartLogin(issuer, ""), sub)
	if resp := b.DoHeader(http.MethodGet, cb, nil, http.Header{"User-Agent": {ua}}); resp.Status != http.StatusFound {
		t.Fatalf("sign-in: %d %s", resp.Status, resp.Body)
	}
	return b
}

func sessionsOf(t *testing.T, b *cptest.Browser) (wire.SessionListResponse, []byte) {
	t.Helper()
	resp := b.Do(http.MethodGet, "/v1/sessions", nil)
	return cptest.Body[wire.SessionListResponse](t, resp, "session.list.response"), resp.Body
}

// The list of recent sign-ins: the user's live sessions
// only, by the public sd_ discriminator (never the sid permits carry), with
// "this session" marked, the sign-in's network and a browser summary.
func TestSessionList(t *testing.T) {
	h := cptest.New(t)
	a1 := signInAs(t, h, "idp", cptest.Alice.Subject, firefoxLinux)
	h.Clock.Advance(time.Minute)
	a2 := signInAs(t, h, "idp", cptest.Alice.Subject, "curl/8.0")
	bob := signInAs(t, h, "idp", cptest.Bob.Subject, firefoxLinux)
	gone := signInAs(t, h, "idp", cptest.Alice.Subject, firefoxLinux)
	if r := gone.Do(http.MethodPost, "/auth/logout", nil); r.Status != http.StatusNoContent {
		t.Fatalf("logout: %d", r.Status)
	}

	list, raw := sessionsOf(t, a1)
	if list.Provider != "IdP" || len(list.Sessions) != 2 {
		t.Fatalf("Alice's list %+v (want her two live sessions only)", list)
	}
	// Newest first; this session marked; its network and browser.
	newest, mine := list.Sessions[0], list.Sessions[1]
	if newest.Current || !mine.Current || newest.SessionID != meOf(t, a2).SessionID || mine.SessionID != meOf(t, a1).SessionID {
		t.Fatalf("list %+v", list.Sessions)
	}
	if mine.Agent != "Firefox on Linux" || mine.Network != "127.0.0.0/24" || newest.Agent != "" ||
		mine.SignedInAt != h.Clock.Now().Add(-time.Minute).UnixMilli() {
		t.Fatalf("details %+v", list.Sessions)
	}
	// No sid in the answer, nor any part of a cookie.
	for _, b := range []*cptest.Browser{a1, a2, bob} {
		sid := b.Principal().Session.SID
		if bytes.Contains(raw, []byte(sid)) {
			t.Fatal("the session list carries a sid")
		}
		if bytes.Contains(raw, []byte(b.Jar[auth.SessionCookie])) {
			t.Fatal("the session list carries a cookie")
		}
	}
	if l, _ := sessionsOf(t, bob); len(l.Sessions) != 1 || !l.Sessions[0].Current {
		t.Fatalf("Bob's list %+v", l)
	}
	if r := h.NewBrowser().Do(http.MethodGet, "/v1/sessions", nil); r.Error() != "unauthenticated" {
		t.Fatalf("signed out: %d", r.Status)
	}
	// Read-only: a POST is not routed.
	if r := a1.Do(http.MethodPost, "/v1/sessions", nil); r.Status != http.StatusNotFound && r.Status != http.StatusMethodNotAllowed {
		t.Fatalf("POST /v1/sessions: %d", r.Status)
	}
}

// A sign-in keeps only a summary of the browser's User-Agent ("Firefox on
// Linux"): the string itself, which can single a browser out, is stored
// nowhere.
func TestSignInStoresOnlyABrowserSummary(t *testing.T) {
	h := cptest.New(t)
	const marker = "lem-ua-marker/7.3"
	signInAs(t, h, "idp", cptest.Alice.Subject, firefoxLinux+" "+marker)
	var browser string
	if err := h.Core.DB.SQL().QueryRow(`SELECT created_agent FROM sessions`).Scan(&browser); err != nil {
		t.Fatal(err)
	}
	if browser != "Firefox on Linux" {
		t.Errorf("the session stores the browser as %q, want the summary %q", browser, "Firefox on Linux")
	}
	if where := h.StoredWhere(marker); len(where) != 0 {
		t.Errorf("the raw User-Agent is stored in %v, want nowhere", where)
	}
}

// The HTTP side of logout-all (internal/cp/live has the connections): it
// revokes every session of the user, needs the exact Origin and an empty
// body, sends no Set-Cookie, and leaves another user's sessions alone.
func TestLogoutAllChecks(t *testing.T) {
	h := cptest.New(t)
	a1, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	a2, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	ag, _, _ := signedIn(t, h, "gh", cptest.AliceGH.Login) // another account, same person
	bob, _, _ := signedIn(t, h, "idp", cptest.Bob.Subject)
	for name, hdr := range map[string]http.Header{
		"no Origin":    {},
		"app origin":   {"Origin": {cptest.AppOrigin}},
		"cross-site":   {"Origin": {cptest.Origin}, "Sec-Fetch-Site": {"cross-site"}},
		"foreign site": {"Origin": {"https://evil.test"}},
	} {
		if r := a1.DoHeader(http.MethodPost, "/auth/logout-all", nil, hdr); r.Status != http.StatusForbidden {
			t.Fatalf("%s: %d %s", name, r.Status, r.Body)
		}
	}
	if r := a1.Do(http.MethodPost, "/auth/logout-all", map[string]string{}); r.Status != http.StatusBadRequest {
		t.Fatalf("a body: %d %s", r.Status, r.Body)
	}
	if st, _, _ := a2.Me(); st != http.StatusOK {
		t.Fatal("a refused logout-all revoked a session")
	}
	r := a1.Do(http.MethodPost, "/auth/logout-all", nil)
	if r.Status != http.StatusNoContent || r.Header.Get("Set-Cookie") != "" {
		t.Fatalf("logout-all: %d %q", r.Status, r.Header.Get("Set-Cookie"))
	}
	for name, b := range map[string]*cptest.Browser{"this session": a1, "her other session": a2} {
		if st, _, _ := b.Me(); st != http.StatusUnauthorized {
			t.Fatalf("%s survived logout-all: %d", name, st)
		}
	}
	for name, b := range map[string]*cptest.Browser{"Bob": bob, "her GitHub account": ag} {
		if st, _, _ := b.Me(); st != http.StatusOK {
			t.Fatalf("logout-all ended %s's session: %d", name, st)
		}
	}
	evs, _ := h.Core.DB.AuditEvents(context.Background(), audit.SessionRevoked)
	if len(evs) != 2 || evs[0].Reason != "sign_out_everywhere" {
		t.Fatalf("audit %+v", evs)
	}
	// Signed out, it is unauthenticated (and a second one changes nothing).
	if r := a1.Do(http.MethodPost, "/auth/logout-all", nil); r.Error() != "unauthenticated" {
		t.Fatalf("again: %d %s", r.Status, r.Body)
	}
}

// An approval and a replacement each raise the banner on another live
// session of the owner (me.response's notices), with the network the
// approval came from; another tenant sees nothing; after 14 days it is gone.
func TestMachineNotices(t *testing.T) {
	h := cptest.New(t)
	approver, tenant, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	other, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	bob, _, _ := signedIn(t, h, "idp", cptest.Bob.Subject)
	if n := meOf(t, other).Notices; len(n) != 0 {
		t.Fatalf("notices before anything: %+v", n)
	}
	// The approval comes from 198.51.100.7 (the harness trusts X-Real-IP).
	engine := h.NewEngine("192.0.2.80")
	s := engine.Start()
	eid := cptest.Body[wire.EnrollmentLookupResponse](t, approver.Lookup(s.UserCode), "enrollment.lookup.response").EnrollmentID
	resp := approver.DoHeader(http.MethodPost, "/v1/enrollments/approve", map[string]string{
		"user_code": s.UserCode, "tenant_id": tenant, "enrollment_id": eid, "alias": "laptop",
	}, http.Header{"Origin": {cptest.Origin}, "X-Real-IP": {"198.51.100.7"}})
	if resp.Status != http.StatusNoContent {
		t.Fatalf("approve: %d %s", resp.Status, resp.Body)
	}
	// Approved but not yet confirmed: no machine, no notice.
	if n := meOf(t, other).Notices; len(n) != 0 {
		t.Fatalf("a notice before the machine exists: %+v", n)
	}
	ex := engine.Approved(s.DeviceCode)
	sig := cptest.SignConfirm(t, engine.Priv, s, engine.Pub, protocol.DecisionAccept, ex.Tenant.ID, ex.OwnerUserID)
	m := cptest.Body[wire.EnrollmentConfirmResponse](t, engine.Confirm(s.DeviceCode, protocol.DecisionAccept, sig), "enrollment.confirm.response")
	n := meOf(t, other).Notices
	if len(n) != 1 || n[0].Kind != "added" || n[0].MachineID != m.MachineID || n[0].Alias != "laptop" ||
		n[0].Network != "198.51.100.0/24" || n[0].At != h.Clock.Now().UnixMilli() {
		t.Fatalf("no banner for the added machine on another session: %+v", n)
	}
	// A replacement of that machine.
	h.Clock.Advance(time.Hour)
	approver.StepUp(cptest.Alice.Subject)
	cptest.Enroll(t, approver, h.NewEngine("192.0.2.81"), map[string]string{"replaces_machine_id": m.MachineID})
	n = meOf(t, other).Notices
	if len(n) != 2 || n[0].Kind != "rekeyed" || n[0].MachineID != m.MachineID || n[0].Alias != "laptop" || n[1].Kind != "added" {
		t.Fatalf("no banner for the re-keyed machine on another session: %+v", n)
	}
	if n := meOf(t, bob).Notices; len(n) != 0 {
		t.Fatalf("another tenant sees the notices: %+v", n)
	}
	// Fourteen days after the replacement, both are gone (seen from a new
	// session: the old ones have expired by then).
	h.Clock.Advance(auth.NoticeWindow + time.Second)
	later, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	if n := meOf(t, later).Notices; len(n) != 0 {
		t.Fatalf("notices after 14 days: %+v", n)
	}
}

// ack dismisses the banner through the notice with the given seq, from b.
func ack(b *cptest.Browser, seq uint64) *cptest.Response {
	return b.Do(http.MethodPost, "/v1/notices/ack", map[string]uint64{"seq": seq})
}

// enrollAs enrolls a new machine for b's user (a fresh step-up first) and
// returns its id. The fake clock does not move.
func enrollAs(t *testing.T, h *cptest.Harness, b *cptest.Browser, sub string) string {
	t.Helper()
	b.StepUp(sub)
	return cptest.Enroll(t, b, h.NewEngine("192.0.2.90"), nil).MachineID
}

func noticeIDs(n []wire.MachineNotice) []string {
	out := []string{}
	for _, x := range n {
		out = append(out, x.MachineID)
	}
	return out
}

// Dismissing the banner is per user, on the server:
// it holds on every session of the user, a new one included, and needs a
// live session, the exact Origin and a well-formed body. It acknowledges up
// to the seq of the newest notice shown: a machine confirmed after it shows
// again, in the same second too; a seq beyond the tenant's newest
// confirmation covers no more than that; another user's acknowledgement
// hides nothing of Alice's. The sign-ins page keeps the whole history.
func TestNoticeAck(t *testing.T) {
	h := cptest.New(t)
	approver, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	other, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	bob, _, _ := signedIn(t, h, "idp", cptest.Bob.Subject)
	first := enrollAs(t, h, approver, cptest.Alice.Subject)
	n := meOf(t, other).Notices
	if len(n) != 1 || n[0].MachineID != first || n[0].Seq == 0 {
		t.Fatalf("notices %+v", n)
	}
	firstSeq := n[0].Seq
	h.Clock.Advance(time.Minute)

	for name, hdr := range map[string]http.Header{
		"no Origin":    {},
		"app origin":   {"Origin": {cptest.AppOrigin}},
		"cross-site":   {"Origin": {cptest.Origin}, "Sec-Fetch-Site": {"cross-site"}},
		"foreign site": {"Origin": {"https://evil.test"}},
	} {
		if r := other.DoHeader(http.MethodPost, "/v1/notices/ack", map[string]uint64{"seq": firstSeq}, hdr); r.Status != http.StatusForbidden {
			t.Fatalf("%s: %d %s", name, r.Status, r.Body)
		}
	}
	for name, body := range map[string]any{"no body": nil, "empty": map[string]string{}, "a machine": map[string]any{"seq": firstSeq, "machine_id": first}} {
		if r := other.Do(http.MethodPost, "/v1/notices/ack", body); r.Status != http.StatusBadRequest {
			t.Fatalf("%s: %d %s", name, r.Status, r.Body)
		}
	}
	if r := ack(h.NewBrowser(), firstSeq); r.Error() != "unauthenticated" {
		t.Fatalf("signed out: %d %s", r.Status, r.Body)
	}
	if n := meOf(t, other).Notices; len(n) != 1 {
		t.Fatalf("a refused acknowledgement hid the notice: %+v", n)
	}

	// Dismissed from one session: gone from every session of Alice's, a
	// new one included; still in the history.
	if r := ack(other, firstSeq); r.Status != http.StatusNoContent {
		t.Fatalf("ack: %d %s", r.Status, r.Body)
	}
	later, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	for name, b := range map[string]*cptest.Browser{"this session": other, "the approver's": approver, "a new one": later} {
		if n := meOf(t, b).Notices; len(n) != 0 {
			t.Fatalf("%s still shows the notice: %+v", name, n)
		}
	}
	if l, _ := sessionsOf(t, later); len(l.MachineChanges) != 1 || l.MachineChanges[0].MachineID != first {
		t.Fatalf("history after dismissing: %+v", l.MachineChanges)
	}
	evs, _ := h.Core.DB.AuditEvents(context.Background(), audit.NoticesAcknowledged)
	if len(evs) != 1 || evs[0].ActorID != other.Principal().User.ID {
		t.Fatalf("audit %+v", evs)
	}

	// Two machines confirmed in one second are two notices; dismissing the
	// banner that showed only the first leaves the second.
	h.Clock.Advance(time.Minute)
	second := enrollAs(t, h, approver, cptest.Alice.Subject)
	n = meOf(t, later).Notices
	if len(n) != 1 || n[0].MachineID != second {
		t.Fatalf("a machine added after the banner was dismissed does not show: %+v", n)
	}
	shown := n[0]
	third := enrollAs(t, h, approver, cptest.Alice.Subject)
	// An enrollment moves the fake clock on a few seconds: the third
	// machine's confirmation is put in the second's second directly.
	if _, err := h.Core.DB.SQL().Exec(`UPDATE audit_events SET at = ? WHERE type = 'machine.enrolled' AND machine_id = ?`,
		shown.At/1000, third); err != nil {
		t.Fatal(err)
	}
	n = meOf(t, later).Notices
	if len(n) != 2 || n[0].MachineID != third || n[0].At != shown.At {
		t.Fatalf("not the same-second case: %+v", n)
	}
	if r := ack(later, shown.Seq); r.Status != http.StatusNoContent {
		t.Fatalf("ack: %d", r.Status)
	}
	if n := meOf(t, later).Notices; len(n) != 1 || n[0].MachineID != third {
		t.Fatalf("a machine confirmed in the same second as the one dismissed is hidden: %+v", n)
	}
	// An older acknowledgement (another tab's, late) changes nothing.
	if r := ack(other, firstSeq); r.Status != http.StatusNoContent {
		t.Fatalf("late ack: %d", r.Status)
	}
	if n := meOf(t, later).Notices; len(n) != 1 || n[0].MachineID != third {
		t.Fatalf("a late acknowledgement changed the notices: %+v", n)
	}
	if evs, _ := h.Core.DB.AuditEvents(context.Background(), audit.NoticesAcknowledged); len(evs) != 2 {
		t.Fatalf("a late acknowledgement was recorded: %+v", evs)
	}

	// A seq beyond the tenant's newest confirmation covers no more.
	if r := ack(other, 1<<53-1); r.Status != http.StatusNoContent {
		t.Fatalf("huge ack: %d", r.Status)
	}
	if n := meOf(t, later).Notices; len(n) != 0 {
		t.Fatalf("notices after acknowledging all: %+v", n)
	}
	h.Clock.Advance(time.Minute)
	fourth := enrollAs(t, h, approver, cptest.Alice.Subject)
	if n := meOf(t, later).Notices; len(n) != 1 || n[0].MachineID != fourth {
		t.Fatalf("an acknowledgement naming a future seq hid a later machine: %+v", n)
	}

	// Per user: Bob acknowledges his own machine, confirmed after Alice's
	// fourth, through its seq; Alice's notice stays.
	h.Clock.Advance(time.Minute)
	bobs := enrollAs(t, h, bob, cptest.Bob.Subject)
	bn := meOf(t, bob).Notices
	if len(bn) != 1 || bn[0].MachineID != bobs {
		t.Fatalf("bob's notices %+v", bn)
	}
	if r := ack(bob, bn[0].Seq); r.Status != http.StatusNoContent {
		t.Fatalf("bob ack: %d", r.Status)
	}
	if n := meOf(t, bob).Notices; len(n) != 0 {
		t.Fatalf("bob's dismissal did not hold: %+v", n)
	}
	if n := meOf(t, later).Notices; len(n) != 1 || n[0].MachineID != fourth {
		t.Fatalf("another user's acknowledgement hid Alice's notice: %+v", n)
	}
	if l, _ := sessionsOf(t, later); len(l.MachineChanges) != 4 || l.MachineChangesMore {
		t.Fatalf("history: %+v", l.MachineChanges)
	}
}

// More notices than the banner carries: the newest MaxNotices, notices_more
// set; dismissing through the newest clears them all (the banner said
// "20+"), and the history keeps every one.
func TestNoticesTruncated(t *testing.T) {
	h := cptest.New(t)
	alice, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	var ids []string
	for i := 0; i <= auth.MaxNotices; i++ {
		alice.StepUp(cptest.Alice.Subject)
		ids = append(ids, cptest.Enroll(t, alice, h.NewEngine(fmt.Sprintf("192.0.2.%d", 100+i)), nil).MachineID)
		h.Clock.Advance(time.Second)
	}
	me := meOf(t, alice)
	if len(me.Notices) != auth.MaxNotices || !me.NoticesMore || me.Notices[0].MachineID != ids[len(ids)-1] ||
		me.Notices[auth.MaxNotices-1].MachineID != ids[1] {
		t.Fatalf("truncated notices: more=%v %v", me.NoticesMore, noticeIDs(me.Notices))
	}
	if r := ack(alice, me.Notices[0].Seq); r.Status != http.StatusNoContent {
		t.Fatalf("ack: %d", r.Status)
	}
	if me := meOf(t, alice); len(me.Notices) != 0 || me.NoticesMore {
		t.Fatalf("after dismissing: more=%v %v", me.NoticesMore, noticeIDs(me.Notices))
	}
	if l, _ := sessionsOf(t, alice); len(l.MachineChanges) != auth.MaxNotices+1 || l.MachineChangesMore {
		t.Fatalf("history: %v", noticeIDs(l.MachineChanges))
	}
}
