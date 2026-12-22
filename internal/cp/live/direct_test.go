// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

// Each security test here fails without its control.

import (
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/cp/relay"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func directReq(b *cptest.Browser, userID, machineID, resource, share, transport string) *cptest.Response {
	body := map[string]any{"user_id": userID, "machine_id": machineID, "resource": resource, "direct": true,
		"fp_b": protocol.EncodeBase64URL(token.Random(32)), "transport": transport}
	if share != "" {
		body["share_id"] = share
	}
	return b.Do(http.MethodPost, "/v1/connections", body)
}

func stunOnly(t *testing.T, what string, ice []wire.ICEServer) {
	t.Helper()
	if n, creds := turnEntries(ice); n != 0 || creds {
		t.Fatalf("%s got the relay: %+v", what, ice)
	}
	if len(ice) != 1 || len(ice[0].URLs) != 1 || ice[0].URLs[0] != "stun:turn.lem.test:3478" {
		t.Fatalf("%s got %+v, want the STUN server", what, ice)
	}
}

func TestDirectConnectionGetsNoRelayAtItsStartOrAnyRestart(t *testing.T) {
	parallel(t)
	w := restartSetup(t, withTURN, noLeaseRounds)
	sig := w.alice.Signal()
	r := directReq(w.alice, w.aliceID, w.m.ID, trm, "", "auto")
	if r.Status != http.StatusCreated {
		t.Fatalf("direct: %d %s", r.Status, r.Body)
	}
	cr := cptest.Body[wire.ConnectionCreateResponse](t, r, "connection.create.response")
	stunOnly(t, "the page", cr.ICEServers)
	if trn := claims(t, cr.Permit)["trn"]; trn != "auto" || cr.Relay != "" {
		t.Fatalf("the permit says %v, the note %q", trn, cr.Relay)
	}
	sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cr.CID})
	rq := cptest.Expect[wire.ConnectionRequest](t, w.ctl, wait)
	if rq.CID != cr.CID || rq.Transport != "auto" {
		t.Fatalf("connection.request %+v", rq)
	}
	stunOnly(t, "the engine", rq.ICEServers)
	for i := 0; i < live.RestartsPerConn; i++ {
		w.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: cr.CID})
		cptest.Expect[wire.ConnectionEstablished](t, sig, wait)
		w.h.Core.Hub.RestartedAgo(cr.CID, live.RestartEvery+time.Second)
		askRestart(sig, cr.CID)
		rs, rq := w.restarted(sig, cr.CID)
		stunOnly(t, fmt.Sprintf("the page at restart %d", i+1), rs.ICEServers)
		stunOnly(t, fmt.Sprintf("the engine at restart %d", i+1), rq.ICEServers)
	}
	if n := w.h.Core.Hub.MintsOf(w.aliceID, turn.Own); n != 0 {
		t.Fatalf("%d relay credentials were made for a connection that has none", n)
	}
	// A limit on credentials is none on a connection that takes none.
	w.h.Core.Hub.SpendMints(t, w.aliceID, turn.Own, turn.MintsPerUser)
	if r := directReq(w.alice, w.aliceID, w.m.ID, trm, "", "auto"); r.Status != http.StatusCreated {
		t.Fatalf("direct with the mint limit reached: %d %s", r.Status, r.Body)
	}
}

// Whatever the meter would say, a direct connection neither hears it nor leaves a handle with it.
func TestDirectConnectionDoesNotAskTheMeter(t *testing.T) {
	parallel(t)
	w := restartSetup(t, withAllowance, noLeaseRounds)
	sig := w.alice.Signal()
	m := &alive{t: t, h: w.h}
	m.tick(relay.Interval)
	cr, _ := w.opened(sig, directReq(w.alice, w.aliceID, w.m.ID, trm, "", "auto"), true)
	askRestart(sig, cr.CID)
	w.restarted(sig, cr.CID)
	m.tick(relay.Interval, relay.Use{Handle: turn.Handle(turnSecret, w.aliceID), Bytes: allowance})
	if u := usage(t, w.alice); u.Used != 0 {
		t.Fatalf("a direct connection left the user's handle with the meter: %d bytes", u.Used)
	}
	if n, _, _ := relayOf(t, &world{h: w.h, b: w.alice, m: w.m}, "auto"); n != 1 {
		t.Fatal("precondition: under the allowance an ordinary connection gets the relay")
	}
	m.tick(relay.Interval, relay.Use{Handle: turn.Handle(turnSecret, w.aliceID), Bytes: 2 * allowance})
	if _, note, _ := relayOf(t, &world{h: w.h, b: w.alice, m: w.m}, "auto"); note != "exhausted" {
		t.Fatalf("precondition: the allowance is used up, the note is %q", note)
	}
	r := directReq(w.alice, w.aliceID, w.m.ID, trm, "", "auto")
	if cr := cptest.Body[wire.ConnectionCreateResponse](t, r, "connection.create.response"); cr.Relay != "" {
		t.Fatalf("a direct connection was told of the relay: %q", cr.Relay)
	}
}

func TestDirectAndRelayOnlyIsRefused(t *testing.T) {
	parallel(t)
	w := restartSetup(t, withTURN)
	if r := directReq(w.alice, w.aliceID, w.m.ID, trm, "", "relay"); r.Error() != "bad_request" {
		t.Fatalf("direct and relay only: %d %s", r.Status, r.Body)
	}
	if n := w.h.Core.Hub.MintsOf(w.aliceID, turn.Own); n != 0 {
		t.Fatalf("%d relay credentials were made for it", n)
	}
}

// The one thing direct does is take the relay away, whoever says it: a guest's own connection loses
// its fallback and nothing else, and a tab session's request has no such member.
func TestDirectTakesOnlyTheAskersOwnRelay(t *testing.T) {
	parallel(t)
	w := restartSetup(t, withTURN, noLeaseRounds, cptest.WithPlans(plan(map[string]string{"guest_connections": "8"})))
	s := w.share(trm, "terminal.viewer")
	sig := w.bob.Signal()
	cr, _ := w.opened(sig, directReq(w.bob, w.bobID, w.m.ID, trm, s.ID, "auto"), true)
	stunOnly(t, "the guest", cr.ICEServers)
	if c := claims(t, cr.Permit); cr.Mode != "view" || c["act"] != "terminal.view" || c["grt"] == nil {
		t.Fatalf("a guest's direct connection is not a guest's: mode %q, permit %v", cr.Mode, c)
	}
	askRestart(sig, cr.CID)
	rs, _ := w.restarted(sig, cr.CID)
	stunOnly(t, "the guest's restart", rs.ICEServers)
	if n := w.h.Core.Hub.MintsOf(w.bobID, turn.Shared) + w.h.Core.Hub.MintsOf(w.aliceID, turn.Own); n != 0 {
		t.Fatalf("%d relay credentials were made", n)
	}
	if r := directReq(w.bob, w.bobID, w.m.ID, trm, s.ID, "relay"); r.Error() != "bad_request" {
		t.Fatalf("a guest's direct and relay only: %d %s", r.Status, r.Body)
	}
	if r := directReq(w.bob, w.bobID, w.m.ID, trm, "", "auto"); r.Error() != "not_found" {
		t.Fatalf("direct opened a machine that is not theirs: %d %s", r.Status, r.Body)
	}
	// The others' connections beside it have the relay as before.
	if n, _ := turnEntries(w.guest(sig, s).ICEServers); n != 1 {
		t.Fatal("the guest's next connection has no relay")
	}
}

// The answer to a request that does not say direct, to the byte.
func TestWithoutDirectTheAnswerIsAsItWas(t *testing.T) {
	parallel(t)
	w := setup(t, withTURN)
	for _, transport := range []string{"auto", "relay"} {
		r := w.b.Connections(w.m.ID, trm, transport)
		cr := cptest.Body[wire.ConnectionCreateResponse](t, r, "connection.create.response")
		name := relayUsername(cr.ICEServers)
		want := fmt.Sprintf(`{"cid":%q,"permit":%q,"host_key":{"pub":%q,"key_version":1},"ice_servers":[{"urls":["stun:turn.lem.test:3478"]},`+
			`{"urls":["turn:turn.lem.test:3478?transport=udp"],"username":%q,"credential":%q}]}`,
			cr.CID, cr.Permit, cr.HostKey.Pub, name, turn.Credential("turn-secret", name))
		if r.Status != http.StatusCreated || name == "" || string(r.Body) != want {
			t.Fatalf("%s: %d\n%s\nwant\n%s", transport, r.Status, r.Body, want)
		}
	}
}
