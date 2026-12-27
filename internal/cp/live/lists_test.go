// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/authz"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/cp/relay"
	"github.com/lem-app/lem/internal/cp/signing"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Its machine's engine takes the permit to list.
func listWorld(t *testing.T, opts ...func(*cptest.Setup)) *sworld {
	t.Helper()
	w := sharingSetup(t, false, opts...)
	w.connectAt(wire.VersionSessionsList)
	return w
}

func (w *sworld) connectAt(proto int) {
	w.t.Helper()
	w.ctl.Close()
	w.m.Proto = []int{wire.Version, wire.VersionSealed, proto}
	w.ctl = w.m.Connect(w.t, w.h)
	w.snap()
}

// with adds to the request, or replaces in it.
func listReq(b *cptest.Browser, userID, machineID, transport string, with map[string]any) *cptest.Response {
	body := map[string]any{"user_id": userID, "machine_id": machineID, "sessions": true,
		"fp_b": protocol.EncodeBase64URL(token.Random(32)), "transport": transport}
	for k, v := range with {
		body[k] = v
	}
	return b.Do(http.MethodPost, "/v1/connections", body)
}

func (w *sworld) list(machineID, transport string) *cptest.Response {
	return listReq(w.alice, w.aliceID, machineID, transport, nil)
}

func (w *sworld) machines(n int) []*cptest.Machine {
	w.t.Helper()
	ms := []*cptest.Machine{w.m}
	for i := 1; i < n; i++ {
		m := cptest.EnrollMachine(w.t, w.alice, w.h.NewEngine(fmt.Sprintf("192.0.2.%d", 20+i)))
		m.Proto = w.m.Proto
		m.Connect(w.t, w.h)
		ms = append(ms, m)
	}
	return ms
}

// Connections nobody opens stay, however slow the run is.
func unopenedStay(s *cptest.Setup) {
	tm := *s.Server.Timing
	tm.Handshake = time.Hour
	s.Server.Timing = &tm
}

func created(t *testing.T, what string, r *cptest.Response) wire.ConnectionCreateResponse {
	t.Helper()
	if r.Status != http.StatusCreated {
		t.Fatalf("%s: %d %s", what, r.Status, r.Body)
	}
	return cptest.Body[wire.ConnectionCreateResponse](t, r, "connection.create.response")
}

func waits(t *testing.T, what string, r *cptest.Response, atMost int) {
	t.Helper()
	after, err := strconv.Atoi(r.Header.Get("Retry-After"))
	if r.Status != http.StatusTooManyRequests || r.Error() != "rate_limited" || err != nil || after < 1 || after > atMost {
		t.Fatalf("%s: %d %s, Retry-After %q", what, r.Status, r.Body, r.Header.Get("Retry-After"))
	}
}

func TestListPermitIsForTheMachineAndItsOwner(t *testing.T) {
	parallel(t)
	w := listWorld(t)
	s := w.share(trm, "terminal.typist")
	sig := w.alice.Signal()
	cr, jti := w.opened(sig, w.list(w.m.ID, "auto"), true)
	c := claims(t, cr.Permit)
	if c["act"] != "sessions.list" || c["res"] != w.m.ID || c["aud"] != protocol.AudiencePrefix+w.m.ID || c["sub"] != w.aliceID ||
		c["pv"] != 1.0 || c["grt"] != nil {
		t.Fatalf("claims %v", c)
	}

	none := w.list("m_01NOSUCHMACHINE0000000000", "auto")
	if none.Status != http.StatusNotFound {
		t.Fatalf("no such machine: %d %s", none.Status, none.Body)
	}
	if r := listReq(w.bob, w.bobID, w.m.ID, "auto", nil); !same(r, none) {
		t.Errorf("another account, which a terminal of the machine is shared with: %d %s", r.Status, r.Body)
	}
	if r := listReq(w.bob, w.aliceID, w.m.ID, "auto", nil); r.Error() != "user_mismatch" {
		t.Errorf("another account in the owner's name: %d %s", r.Status, r.Body)
	}
	if r := listReq(w.h.NewBrowser(), w.aliceID, w.m.ID, "auto", nil); r.Status != http.StatusUnauthorized {
		t.Errorf("signed out: %d %s", r.Status, r.Body)
	}
	if n := w.h.Core.Hub.Conns(); n != 1 {
		t.Errorf("%d connections, want the owner's one", n)
	}
	bob, now := w.bob.Principal(), w.h.Clock.Now()
	guest, err := authz.Grantee{DB: w.h.Core.DB}.Authorize(t.Context(), bob, s.ID, w.m.ID, trm, now)
	if err != nil {
		t.Fatal(err)
	}
	for _, res := range []string{trm, w.m.ID} {
		ask := signing.ConnectionRequest{Resource: res, Action: protocol.ActSessionsList}
		if _, err := w.h.Core.Signer.IssueGuestConnection(t.Context(), bob, guest, ask, now); !errors.Is(err, signing.ErrNotAllowed) {
			t.Errorf("a guest's permit to list %s: %v", res, err)
		}
		if _, err := w.h.Core.Signer.IssueConnection(t.Context(), bob, guest, ask, now); !errors.Is(err, signing.ErrNotAllowed) {
			t.Errorf("the owner's permit to list %s, for a guest: %v", res, err)
		}
	}

	var o once
	w.h.Core.Hub.OwnerMinted(o.fire(func() { w.alice.Do(http.MethodPost, "/auth/logout", nil) }))
	o.armed.Store(true)
	if r := w.list(w.m.ID, "auto"); r.Status != http.StatusUnauthorized || w.h.Core.Hub.Conns() != 0 {
		t.Errorf("signed out while it was minted: %d %s, %d connections", r.Status, r.Body, w.h.Core.Hub.Conns())
	}
	if _, permits := revocations(w.ctl, 300*time.Millisecond); len(permits) != 2 || !slices.Contains(permits, jti) {
		t.Errorf("revoked %v, want %s and the one just minted", permits, jti)
	}
}

// The machine is looked up before anything is counted.
func TestARemovedMachineIsNotListed(t *testing.T) {
	parallel(t)
	w := listWorld(t)
	gone := w.machines(2)[1]
	if r := w.alice.Do(http.MethodPost, "/v1/machines/"+gone.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("remove: %d %s", r.Status, r.Body)
	}
	for range live.ListsPerUserPerMin + 1 {
		if r := w.list(gone.ID, "auto"); r.Status != http.StatusNotFound {
			t.Fatalf("a removed machine: %d %s", r.Status, r.Body)
		}
	}
	created(t, "a machine that is there", w.list(w.m.ID, "auto"))
}

// Planted: a list asked with what only a terminal's or an app's connection has.
func TestAListNamesNothingButTheMachine(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	w.connectAt(wire.VersionSessionsList)
	s := w.share(trm3, "terminal.typist")
	for name, with := range map[string]map[string]any{
		"a resource":             {"resource": trm},
		"an empty resource":      {"resource": ""},
		"the machine as one":     {"resource": w.m.ID},
		"a share":                {"share_id": s.ID},
		"a share and a resource": {"share_id": s.ID, "resource": trm3},
		"sessions false":         {"sessions": false},
	} {
		for b, id := range map[*cptest.Browser]string{w.alice: w.aliceID, w.bob: w.bobID} {
			if r := listReq(b, id, w.m.ID, "auto", with); r.Status != http.StatusBadRequest {
				t.Errorf("%s: %d %s", name, r.Status, r.Body)
			}
		}
	}
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	n, fp := c.nonce(), protocol.EncodeBase64URL(token.Random(32))
	if r := c.do(http.MethodPost, "/__lem/tab/connections", map[string]any{"fp_b": fp, "transport": "auto", "nonce": n, "jkt": c.key.jkt,
		"sessions": true, "sig": c.key.sign(t, signed("connect", c.origin(), n, fp, "auto"))}, nil); r.Status != http.StatusBadRequest {
		t.Errorf("a tab: %d %s", r.Status, r.Body)
	}
	if n := w.h.Core.Hub.Conns(); n != 0 {
		t.Errorf("%d connections", n)
	}
}

func TestListFromAnOlderEngine(t *testing.T) {
	parallel(t)
	w := listWorld(t)
	w.connectAt(wire.VersionTerminals)
	for range live.ListsPerMachinePerMin + 1 {
		if r := w.list(w.m.ID, "auto"); r.Status != http.StatusConflict || r.Error() != "engine_outdated" {
			t.Fatalf("%d %s", r.Status, r.Body)
		}
	}
	if n := w.h.Core.Hub.Conns(); n != 0 {
		t.Errorf("%d connections", n)
	}
}

// Planted: a list that names a terminal's attempt as the one it replaces, and the reverse.
func TestAListReplacesOnlyAList(t *testing.T) {
	parallel(t)
	w := listWorld(t, unopenedStay)
	sig := w.alice.Signal()
	pane, paneJTI := w.opened(sig, connReq(w.alice, w.aliceID, w.m.ID, trm, "", ""), false)
	list, listJTI := w.opened(sig, listReq(w.alice, w.aliceID, w.m.ID, "auto", map[string]any{"replaces": pane.CID}), false)
	w.kept(pane.CID, paneJTI)
	created(t, "a terminal", connReq(w.alice, w.aliceID, w.m.ID, trm, "", list.CID))
	w.kept(list.CID, listJTI)
	created(t, "a list", listReq(w.alice, w.aliceID, w.m.ID, "auto", map[string]any{"replaces": list.CID}))
	w.revokedFirst(listJTI)
	if w.h.Core.Hub.HoldsConn(list.CID) {
		t.Error("the list given up is still held")
	}
}

// Every list a user may ask for leaves their terminals the whole of their own allowance, and what
// one limit refuses costs nothing of the other.
func TestListsSpendAnAllowanceOfTheirOwn(t *testing.T) {
	parallel(t)
	w := listWorld(t, unopenedStay)
	ms := w.machines(5)
	for _, m := range ms[:4] {
		for i := range live.ListsPerMachinePerMin {
			created(t, fmt.Sprintf("list %d", i+1), w.list(m.ID, "auto"))
		}
		if m != ms[3] {
			waits(t, "one more of that machine", w.list(m.ID, "auto"), 60)
		}
	}
	w.h.Clock.Advance(59 * time.Second)
	for range live.ListsPerMachinePerMin {
		waits(t, "one more of the user", w.list(ms[4].ID, "auto"), 1)
	}
	for i := range 30 {
		created(t, fmt.Sprintf("terminal %d", i+1), w.alice.Connections(w.m.ID, []string{trm, trm2, trm3}[i%3], "auto"))
	}
	w.h.Clock.Advance(time.Second)
	for range live.ListsPerMachinePerMin {
		created(t, "a machine refused only for the user", w.list(ms[4].ID, "auto"))
	}
}

// Planted: a user whose terminals' allowance is used up tries to get one more by way of the lists.
func TestListsGiveNoTerminalPermit(t *testing.T) {
	parallel(t)
	w := listWorld(t, unopenedStay)
	for i := range 30 {
		created(t, fmt.Sprintf("terminal %d", i+1), w.alice.Connections(w.m.ID, []string{trm, trm2, trm3}[i%3], "auto"))
	}
	refused := func(what string, r *cptest.Response, status int) {
		t.Helper()
		if r.Status != status {
			t.Errorf("%s: %d %s", what, r.Status, r.Body)
		}
	}
	for range live.ListsPerMachinePerMin {
		list := created(t, "a list", w.list(w.m.ID, "auto"))
		if act := claims(t, list.Permit)["act"]; act != "sessions.list" {
			t.Fatalf("the permit of a list says %v", act)
		}
		refused("a terminal", w.alice.Connections(w.m.ID, trm, "auto"), http.StatusTooManyRequests)
		refused("a terminal in place of the list", connReq(w.alice, w.aliceID, w.m.ID, trm, "", list.CID), http.StatusTooManyRequests)
		refused("a terminal beside sessions", listReq(w.alice, w.aliceID, w.m.ID, "auto", map[string]any{"resource": trm}), http.StatusBadRequest)
		if !w.h.Core.Hub.HoldsConn(list.CID) {
			t.Fatal("a terminal's request ended the list")
		}
	}
}

// Planted: a browser signed in, but with no pass for the machine's Lock, opens every list it is
// given and never answers. The engine holds each until its handshake is over, and 16 at most.
func TestListsNobodyAnswersLeaveTheEngineRoom(t *testing.T) {
	parallel(t)
	const engineHolds = 16
	w := listWorld(t, unopenedStay)
	sig := w.alice.Signal()
	reached := 0
	open := func() {
		t.Helper()
		for {
			r := w.list(w.m.ID, "auto")
			if r.Status != http.StatusCreated {
				waits(t, "past the allowance", r, 60)
				return
			}
			w.opened(sig, r, false)
			reached++
		}
	}
	// The control plane holds a permit nobody opens for one deadline and a sweep's second at most,
	// the engine a connection nobody answers for another.
	pending := 2*protocol.HandshakeDeadline + time.Second
	for at := time.Duration(0); at < pending; at += time.Minute {
		open()
		w.h.Clock.Advance(time.Minute)
	}
	if reached == 0 || reached >= engineHolds {
		t.Fatalf("%d lists can be pending on the engine at once, which holds %d", reached, engineHolds)
	}
}

func TestAListWithADirectPathIsGivenNoRelay(t *testing.T) {
	parallel(t)
	w := listWorld(t, withTURN, noLeaseRounds)
	stunOnly := func(what string, ice []wire.ICEServer) {
		t.Helper()
		if n, creds := turnEntries(ice); n != 0 || creds || len(ice) != 1 {
			t.Errorf("%s: %+v", what, ice)
		}
	}
	sig := w.alice.Signal()
	cr := created(t, "a list", w.list(w.m.ID, "auto"))
	stunOnly("the browser", cr.ICEServers)
	if cr.Relay != "" {
		t.Errorf("relay %q where one may be asked for", cr.Relay)
	}
	sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cr.CID})
	stunOnly("the machine", cptest.Expect[wire.ConnectionRequest](t, w.ctl, wait).ICEServers)
	w.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: cr.CID})
	cptest.Expect[wire.ConnectionEstablished](t, sig, wait)
	askRestart(sig, cr.CID)
	rs, rq := w.restarted(sig, cr.CID)
	stunOnly("the browser, after a restart", rs.ICEServers)
	stunOnly("the machine, after a restart", rq.ICEServers)
	if n := w.h.Core.Hub.MintsOf(w.aliceID, turn.Own); n != 0 {
		t.Errorf("%d relay credentials were minted", n)
	}
}

// A page asks for the relay only when the answer does not say that it would be refused.
func TestAListSaysWhyThereIsNoRelay(t *testing.T) {
	parallel(t)
	w := listWorld(t)
	if cr := created(t, "no relay deployed", w.list(w.m.ID, "auto")); cr.Relay != "unavailable" {
		t.Errorf("no relay deployed: %q", cr.Relay)
	}
	for range live.ListsPerMachinePerMin {
		if r := w.list(w.m.ID, "relay"); r.Error() != "unavailable" {
			t.Fatalf("no relay deployed, asked for it: %d %s", r.Status, r.Body)
		}
	}
	created(t, "after what was refused", w.list(w.m.ID, "auto"))
	w = listWorld(t, withAllowance)
	created(t, "a relayed list", w.list(w.m.ID, "relay"))
	meter := &alive{t: t, h: w.h}
	meter.tick(relay.Interval, relay.Use{Handle: turn.Handle(turnSecret, w.aliceID), Bytes: allowance})
	if cr := created(t, "the allowance used up", w.list(w.m.ID, "auto")); cr.Relay != "exhausted" {
		t.Errorf("the allowance used up: %q", cr.Relay)
	}
	// The meter has not reported for longer than it may.
	w.h.Clock.Advance(time.Hour)
	if cr := created(t, "the meter silent", w.list(w.m.ID, "auto")); cr.Relay != "unavailable" {
		t.Errorf("the meter silent: %q", cr.Relay)
	}
}

func TestRelayedListsAtOnce(t *testing.T) {
	parallel(t)
	w := listWorld(t, withTURN, unopenedStay)
	ms := w.machines(live.RelayedLists)
	var last wire.ConnectionCreateResponse
	for _, m := range ms[1:] {
		last = created(t, "a relayed list", w.list(m.ID, "relay"))
		if n, creds := turnEntries(last.ICEServers); n == 0 || !creds {
			t.Fatalf("a relayed list: %+v", last.ICEServers)
		}
	}

	// Two ask for the last place, and neither is recorded before both are minted.
	var both sync.WaitGroup
	both.Add(2)
	w.h.Core.Hub.OwnerMinted(func() { both.Done(); both.Wait() })
	got := make(chan *cptest.Response, 2)
	for range 2 {
		go func() { got <- w.list(w.m.ID, "relay") }()
	}
	a, b := <-got, <-got
	w.h.Core.Hub.OwnerMinted(func() {})
	if a.Status != http.StatusCreated {
		a, b = b, a
	}
	created(t, "the last place", a)
	waits(t, "a fifth at the same moment", b, 60)

	waits(t, "a fifth", w.list(ms[1].ID, "relay"), 60)
	created(t, "a list with a direct path", w.list(ms[1].ID, "auto"))
	created(t, "a relayed terminal", w.alice.Connections(w.m.ID, trm, "relay"))
	created(t, "the same list again", listReq(w.alice, w.aliceID, ms[len(ms)-1].ID, "relay", map[string]any{"replaces": last.CID}))
	waits(t, "a fifth after that", w.list(ms[1].ID, "relay"), 60)

	bobs := cptest.EnrollMachine(t, w.bob, w.h.NewEngine("192.0.2.40"))
	bobs.Proto = w.m.Proto
	bobs.Connect(t, w.h)
	created(t, "another account's", listReq(w.bob, w.bobID, bobs.ID, "relay", nil))
}

// A fifth relayed list costs neither the allowance of lists nor one of the user's relay credentials.
func TestARefusedRelayedListCostsNothing(t *testing.T) {
	parallel(t)
	w := listWorld(t, withTURN, unopenedStay)
	ms := w.machines(live.RelayedLists + 1)
	for _, m := range ms[1:] {
		created(t, "a relayed list", w.list(m.ID, "relay"))
	}
	minted := w.h.Core.Hub.MintsOf(w.aliceID, turn.Own)
	for range live.ListsPerUserPerMin {
		waits(t, "a fifth", w.list(w.m.ID, "relay"), 60)
	}
	if n := w.h.Core.Hub.MintsOf(w.aliceID, turn.Own); n != minted {
		t.Errorf("%d credentials for what was refused", n-minted)
	}
	for range live.ListsPerMachinePerMin {
		created(t, "a list with a direct path", w.list(w.m.ID, "auto"))
	}
}

// Planted: many more at the same moment than may be given, all past the first look at the limits.
func TestListsAskedAtOnceStayInTheAllowance(t *testing.T) {
	parallel(t)
	w := listWorld(t, unopenedStay)
	const asked = 10 * live.ListsPerMachinePerMin
	for range 3 {
		var all sync.WaitGroup
		all.Add(asked)
		w.h.Core.Hub.OwnerMinted(func() { all.Done(); all.Wait() })
		got := make(chan int, asked)
		for range asked {
			go func() { got <- w.list(w.m.ID, "auto").Status }()
		}
		given := 0
		for range asked {
			if s := <-got; s == http.StatusCreated {
				given++
			} else if s != http.StatusTooManyRequests {
				t.Errorf("status %d", s)
			}
		}
		if given != live.ListsPerMachinePerMin {
			t.Fatalf("%d were given, want %d", given, live.ListsPerMachinePerMin)
		}
		w.h.Clock.Advance(time.Minute)
	}
}
