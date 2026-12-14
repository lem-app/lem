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
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	trm  = "trm_01JDX5Q0Z8K3M4N5P6R7S8T9T1"
	trm2 = "trm_01JDX5Q0Z8K3M4N5P6R7S8T9T2"
	wait = 2 * time.Second
)

// world is a signed-in owner with an enrolled, connected machine that has
// reported one terminal.
type world struct {
	h   *cptest.Harness
	b   *cptest.Browser
	m   *cptest.Machine
	ctl *cptest.Socket
}

// harnesses bounds how many of this package's tests run at once. Each
// runs a whole control plane, and every control plane's SQLite allocates
// under one process-wide lock (modernc.org/libc), so past a few at once
// they add little throughput and wait on each other: at 128 at once the
// package took as long as at 16, and each test seven times as long, past
// the harness's 2 s waits for an answer. Under the race detector each
// allocation is slower still: 16 at once missed those waits, and so, once
// on a busy machine, did 4.
var harnesses = make(chan struct{}, harnessBound())

func harnessBound() int {
	if raceDetector {
		return 2
	}
	return max(4, runtime.NumCPU()/8)
}

// parallel is t.Parallel within the bound of harnesses.
func parallel(t *testing.T) {
	t.Helper()
	t.Parallel()
	harnesses <- struct{}{}
	t.Cleanup(func() { <-harnesses })
}

func withTURN(s *cptest.Setup) {
	s.Config.TURN = config.TURN{URLs: []string{"stun:turn.lem.test:3478", "turn:turn.lem.test:3478?transport=udp"},
		Secret: "turn-secret", TTL: 10 * time.Minute}
}

func setup(t *testing.T, opts ...func(*cptest.Setup)) *world {
	t.Helper()
	opts = append([]func(*cptest.Setup){cptest.WithFastTiming}, opts...)
	h := cptest.New(t, opts...)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	m := cptest.EnrollMachine(t, b, h.NewEngine("192.0.2.10"))
	ctl := m.Connect(t, h)
	m.Snapshot(t, ctl, 1, cptest.Terminal(trm))
	return &world{h: h, b: b, m: m, ctl: ctl}
}

func eventually(t *testing.T, what string, f func() bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if f() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func audits(t *testing.T, w *world, typ audit.Type) int {
	evs, err := w.h.Core.DB.AuditEvents(context.Background(), typ)
	if err != nil {
		t.Fatal(err)
	}
	return len(evs)
}

// connect runs POST /v1/connections and connection.open, and returns the
// cid and the connection.request the engine got.
func connect(t *testing.T, w *world, sig *cptest.Socket) (wire.ConnectionCreateResponse, *wire.ConnectionRequest) {
	t.Helper()
	resp := w.b.Connections(w.m.ID, trm, "auto")
	if resp.Status != http.StatusCreated {
		t.Fatalf("connections: %d %s", resp.Status, resp.Body)
	}
	cr := cptest.Body[wire.ConnectionCreateResponse](t, resp, "connection.create.response")
	sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cr.CID})
	req := cptest.Expect[wire.ConnectionRequest](t, w.ctl, wait)
	if req.CID != cr.CID || req.Permit != cr.Permit {
		t.Fatalf("connection.request %+v for %+v", req, cr)
	}
	return cr, req
}

func TestEndToEnd(t *testing.T) {
	parallel(t)
	w := setup(t, withTURN)
	// The machine is listed online, with its resources.
	ml := cptest.Body[wire.MachineListResponse](t, w.b.Do(http.MethodGet, "/v1/machines", nil), "machine.list.response")
	if len(ml.Machines) != 1 || !ml.Machines[0].Online || ml.Machines[0].LastSeen == nil {
		t.Fatalf("machines %+v", ml)
	}
	rl := cptest.Body[wire.ResourceListResponse](t, w.b.Do(http.MethodGet, "/v1/machines/"+w.m.ID+"/resources", nil), "resource.list.response")
	if len(rl.Resources) != 1 || rl.Resources[0].Ref.ID != trm || rl.StateID != w.m.StateID {
		t.Fatalf("resources %+v", rl)
	}

	sig := w.b.Signal()
	cr, req := connect(t, w, sig)
	// The permit is the one the engine's verifier accepts: one resource,
	// bound to the frame's certificate, for this machine and owner.
	parts := strings.Split(req.Permit, ".")
	payload, _ := protocol.DecodeBase64URL(parts[1])
	var claims map[string]any
	_ = json.Unmarshal(payload, &claims)
	if claims["aud"] != protocol.AudiencePrefix+w.m.ID || claims["res"] != trm || claims["act"] != "terminal.attach" ||
		claims["cid"] != cr.CID || claims["trn"] != "auto" {
		t.Fatalf("permit claims %v", claims)
	}
	// TURN credentials: minted with this connection for its user's relay
	// handle, coturn REST form, expiring at the configured
	// lifetime. This connection is auto: the host gets the STUN entries
	// only (TestHostGetsRelayOnlyForRelayConnections).
	var cred *wire.ICEServer
	for i, s := range cr.ICEServers {
		if s.Username != "" {
			cred = &cr.ICEServers[i]
		}
	}
	if cred == nil || len(req.ICEServers) != 1 || req.ICEServers[0].Username != "" {
		t.Fatalf("ice servers %+v / %+v", cr.ICEServers, req.ICEServers)
	}
	_, _, aliceID := w.b.Me()
	if !strings.HasSuffix(cred.Username, ":"+turn.Handle("turn-secret", aliceID)) || cred.Credential != turn.Credential("turn-secret", cred.Username) {
		t.Fatalf("credential %+v", cred)
	}
	var exp int64
	for _, c := range strings.Split(cred.Username, ":")[0] {
		exp = exp*10 + int64(c-'0')
	}
	if ttl := time.Unix(exp, 0).Sub(w.h.Clock.Now()); ttl > 10*time.Minute+time.Second || ttl < 9*time.Minute {
		t.Fatalf("TURN credential lives %s", ttl)
	}

	// Relay both ways.
	w.ctl.Send(&wire.ConnectionOffer{Envelope: cptest.Env(), CID: cr.CID, SDP: "v=0\r\n", HP: protocol.EncodeBase64URL(make([]byte, 64))})
	if o := cptest.Expect[wire.ConnectionOffer](t, sig, wait); o.CID != cr.CID || o.SDP != "v=0\r\n" {
		t.Fatalf("offer %+v", o)
	}
	sig.Send(&wire.ConnectionAnswer{Envelope: cptest.Env(), CID: cr.CID, SDP: "v=0\r\n"})
	cptest.Expect[wire.ConnectionAnswer](t, w.ctl, wait)
	w.ctl.Send(&wire.ConnectionICE{Envelope: cptest.Env(), CID: cr.CID, Candidate: "candidate:1 1 udp 1 192.0.2.10 5000 typ host"})
	cptest.Expect[wire.ConnectionICE](t, sig, wait)
	sig.Send(&wire.ConnectionICE{Envelope: cptest.Env(), CID: cr.CID, Candidate: ""})
	cptest.Expect[wire.ConnectionICE](t, w.ctl, wait)
	w.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: cr.CID})
	cptest.Expect[wire.ConnectionEstablished](t, sig, wait)

	// The lease is extended while the session and the socket live.
	if le := cptest.Expect[wire.LeaseExtend](t, w.ctl, wait); le.CID != cr.CID {
		t.Fatalf("lease.extend %+v", le)
	}

	// Sign-out revokes the permit on the host and closes the socket.
	if r := w.b.Do(http.MethodPost, "/auth/logout", nil); r.Status != http.StatusNoContent {
		t.Fatalf("logout %d", r.Status)
	}
	jti, _ := claims["jti"].(string)
	for {
		v := w.ctl.Recv(wait)
		if v == nil {
			t.Fatal("no policy.revoke after sign-out")
		}
		if pr, ok := v.(*wire.PolicyRevoke); ok {
			if len(pr.PermitIDs) != 1 || pr.PermitIDs[0] != jti {
				t.Fatalf("revoke %+v, want %s", pr, jti)
			}
			break
		}
	}
	if code := sig.CloseCode(wait); code != wire.SignalingSessionEnded {
		t.Fatalf("signaling close %d", code)
	}
	// And the host closes; the CP relays nothing more for that cid.
	w.ctl.Drain()
	time.Sleep(3 * cptest.FastTiming.LeaseExtend)
	for v := w.ctl.Recv(100 * time.Millisecond); v != nil; v = w.ctl.Recv(100 * time.Millisecond) {
		if le, ok := v.(*wire.LeaseExtend); ok {
			t.Fatalf("lease extended after sign-out: %+v", le)
		}
	}
}

func TestOperationRelay(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	doc := []byte(`{"key":"op-1","kind":"terminal.create","target":{"kind":"machine","id":"` + w.m.ID + `"},"args":{"label":"build","cols":80,"rows":24}}`)
	resp := w.b.Do(http.MethodPost, "/v1/operations", map[string]string{"machine_id": w.m.ID, "request": protocol.EncodeBase64URL(doc)})
	if resp.Status != http.StatusAccepted {
		t.Fatalf("operations: %d %s", resp.Status, resp.Body)
	}
	if k := cptest.Body[wire.OperationCreateResponse](t, resp, "operation.create.response"); k.Key != "op-1" {
		t.Fatalf("key %q", k.Key)
	}
	req := cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait)
	raw, _ := protocol.DecodeBase64URL(req.Request)
	if !bytes.Equal(raw, doc) {
		t.Fatalf("request bytes changed: %q", raw)
	}
	parts := strings.Split(req.Permit, ".")
	payload, _ := protocol.DecodeBase64URL(parts[1])
	rqh := protocol.RequestHash(doc)
	if !bytes.Contains(payload, []byte(protocol.EncodeBase64URL(rqh[:]))) {
		t.Fatal("permit does not bind the request hash")
	}
	// Results are relayed to the session's socket, without the reason.
	w.ctl.Send(&wire.OperationResult{Envelope: cptest.Env(), RequestID: req.ID, Key: "op-1", OpID: "op_01JDX5Q0Z8K3M4N5P6R7S8T9A0", State: "running"})
	if r := cptest.Expect[wire.BrowserOperationResult](t, sig, wait); r.Key != "op-1" || r.MachineID != w.m.ID || r.State != "running" {
		t.Fatalf("result %+v", r)
	}
	w.ctl.Send(&wire.OperationResult{Envelope: cptest.Env(), RequestID: req.ID, State: "failed",
		Error: &wire.OpError{Code: "not_found", Message: "not found", Retryable: false}, Reason: "principal"})
	r := cptest.Expect[wire.BrowserOperationResult](t, sig, wait)
	if r.Key != "op-1" || r.Error == nil || r.Error.Message != "not found" {
		t.Fatalf("refusal relayed as %+v", r)
	}
	if audits(t, w, audit.PermitRejectedByHost) != 1 {
		t.Fatal("reason not audited")
	}
	// A result for an unknown request, or from another machine, goes nowhere.
	w.ctl.Send(&wire.OperationResult{Envelope: cptest.Env(), RequestID: cptest.Env().ID, Key: "op-1", State: "running"})
	sig.Quiet(300 * time.Millisecond)
}

// Cross-tenant connect and operate, and a resource not on the machine,
// answer exactly like an unknown machine.
func TestCrossTenantLive(t *testing.T) {
	parallel(t)
	w := setup(t)
	bob := w.h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	theirs := bob.Connections(w.m.ID, trm, "auto")
	missing := bob.Connections("m_01NOSUCHMACHINE0000000000", trm, "auto")
	notThere := w.b.Connections(w.m.ID, trm2, "auto")
	for name, r := range map[string]*cptest.Response{"another tenant's": theirs, "not on the machine": notThere} {
		if r.Status != http.StatusNotFound || !bytes.Equal(r.Body, missing.Body) {
			t.Errorf("connect, %s: %d %s", name, r.Status, r.Body)
		}
	}
	doc := protocol.EncodeBase64URL([]byte(`{"key":"k","kind":"terminal.stop","target":{"kind":"terminal","id":"` + trm + `"},"args":{}}`))
	op := bob.Do(http.MethodPost, "/v1/operations", map[string]string{"machine_id": w.m.ID, "request": doc})
	if op.Status != http.StatusNotFound || !bytes.Equal(op.Body, missing.Body) {
		t.Errorf("operate on another tenant's machine: %d %s", op.Status, op.Body)
	}
	w.ctl.Quiet(300 * time.Millisecond) // nothing reached the host
}

// Routing: another session cannot open a cid; another machine
// cannot answer for one.
func TestRoutingIsPerSessionAndMachine(t *testing.T) {
	parallel(t)
	w := setup(t)
	resp := w.b.Connections(w.m.ID, trm, "auto")
	cr := cptest.Body[wire.ConnectionCreateResponse](t, resp, "connection.create.response")
	// Bob's socket tries to open Alice's cid.
	bob := w.h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	bsig := bob.Signal()
	bsig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cr.CID})
	if e := cptest.Expect[wire.BrowserConnectionError](t, bsig, wait); e.CID != cr.CID || e.Code != "rejected" {
		t.Fatalf("error %+v", e)
	}
	w.ctl.Quiet(300 * time.Millisecond)
	// Alice opens it; another machine's engine sends an offer for it.
	sig := w.b.Signal()
	sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cr.CID})
	cptest.Expect[wire.ConnectionRequest](t, w.ctl, wait)
	other := cptest.EnrollMachine(t, w.b, w.h.NewEngine("192.0.2.11"))
	octl := other.Connect(t, w.h)
	octl.Send(&wire.ConnectionOffer{Envelope: cptest.Env(), CID: cr.CID, SDP: "v=0\r\n", HP: protocol.EncodeBase64URL(make([]byte, 64))})
	octl.Send(&wire.EngineConnectionError{Envelope: cptest.Env(), CID: cr.CID, Code: "rejected", Reason: "binding"})
	sig.Quiet(300 * time.Millisecond)
	// The cid opens once.
	sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cr.CID})
	cptest.Expect[wire.BrowserConnectionError](t, sig, wait)
	w.ctl.Quiet(200 * time.Millisecond)
}

// A browser socket closing ends its connections: no more lease.extend.
func TestSocketCloseEndsLeases(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	cr, _ := connect(t, w, sig)
	cptest.Expect[wire.LeaseExtend](t, w.ctl, wait)
	sig.Close()
	time.Sleep(2 * cptest.FastTiming.LeaseExtend)
	w.ctl.Drain()
	for v := w.ctl.Recv(4 * cptest.FastTiming.LeaseExtend); v != nil; v = w.ctl.Recv(2 * cptest.FastTiming.LeaseExtend) {
		if le, ok := v.(*wire.LeaseExtend); ok && le.CID == cr.CID {
			t.Fatal("lease extended after its socket closed")
		}
	}
}

// Session expiry revokes like sign-out.
func TestSessionExpiryRevokes(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	connect(t, w, sig)
	w.h.Clock.Advance(w.h.Core.Config.SessionIdle + time.Second)
	if _, err := w.h.Core.Auth.SweepSessions(context.Background()); err != nil {
		t.Fatal(err)
	}
	eventually(t, "policy.revoke", func() bool {
		_, ok := w.ctl.Recv(100 * time.Millisecond).(*wire.PolicyRevoke)
		return ok
	})
	if code := sig.CloseCode(wait); code != wire.SignalingSessionEnded {
		t.Fatalf("signaling close %d", code)
	}
}

// The control plane's ceiling per resource (12 per 5 minutes): above the
// dashboard's reconnect cap (3 automatic reconnects), so that a few
// page reloads do not lock a user out of a terminal.
func TestReconnectCap(t *testing.T) {
	parallel(t)
	w := setup(t)
	if live.ConnectsPerResource <= 1+3 {
		t.Fatalf("the ceiling %d leaves no room above the dashboard's reconnect cap", live.ConnectsPerResource)
	}
	for i := 0; i < live.ConnectsPerResource; i++ {
		if r := w.b.Connections(w.m.ID, trm, "auto"); r.Status != http.StatusCreated {
			t.Fatalf("connect %d: %d", i+1, r.Status)
		}
	}
	if r := w.b.Connections(w.m.ID, trm, "auto"); r.Error() != "rate_limited" {
		t.Fatalf("connect %d: %d %s", live.ConnectsPerResource+1, r.Status, r.Body)
	}
}

// Relay-only needs a relay; without one the connection is refused rather
// than silently going direct.
func TestRelayOnlyNeedsTURN(t *testing.T) {
	parallel(t)
	w := setup(t)
	if r := w.b.Connections(w.m.ID, trm, "relay"); r.Error() != "unavailable" {
		t.Fatalf("relay without TURN: %d %s", r.Status, r.Body)
	}
	w2 := setup(t, withTURN)
	r := w2.b.Connections(w2.m.ID, trm, "relay")
	cr := cptest.Body[wire.ConnectionCreateResponse](t, r, "connection.create.response")
	parts := strings.Split(cr.Permit, ".")
	payload, _ := protocol.DecodeBase64URL(parts[1])
	if !bytes.Contains(payload, []byte(`"trn":"relay"`)) {
		t.Fatalf("permit %s", payload)
	}
}

// The ICE cap: at most 100 candidates per cid each way.
func TestICECap(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	cr, _ := connect(t, w, sig)
	for i := 0; i < 101; i++ {
		w.ctl.Send(&wire.ConnectionICE{Envelope: cptest.Env(), CID: cr.CID, Candidate: "candidate:1 1 udp 1 192.0.2.10 5000 typ host"})
	}
	n := 0
	for {
		v := sig.Recv(300 * time.Millisecond)
		if v == nil {
			break
		}
		if _, ok := v.(*wire.ConnectionICE); ok {
			n++
		}
	}
	if n != 100 {
		t.Fatalf("relayed %d candidates", n)
	}
}

// TURN credentials are minted only inside an authorised connection: a
// refused connection gets none, and no other route hands them out.
func TestTURNOnlyInsideAuthorisedConnections(t *testing.T) {
	parallel(t)
	w := setup(t, withTURN)
	bob := w.h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	if r := bob.Connections(w.m.ID, trm, "auto"); bytes.Contains(r.Body, []byte("turn:")) || r.Status != http.StatusNotFound {
		t.Fatalf("refused connection: %d %s", r.Status, r.Body)
	}
	anon := w.h.NewBrowser()
	if r := anon.Connections(w.m.ID, trm, "auto"); r.Status != http.StatusUnauthorized {
		t.Fatalf("signed out: %d", r.Status)
	}
	for _, p := range []string{"/ws/client/AAAAAAAAAAAAAAAAAAAAAA", "/ws/device/AAAAAAAAAAAAAAAAAAAAAA", "/v1/turn", "/turn"} {
		if r := anon.Do(http.MethodGet, p, nil); bytes.Contains(r.Body, []byte("turn:")) || r.Status == http.StatusOK && bytes.Contains(r.Body, []byte("credential")) {
			t.Errorf("%s handed out credentials: %s", p, r.Body)
		}
	}
	// Limits: a user cannot mint beyond its window.
	m := turn.New(turn.Config{URLs: []string{"turn:t:3478"}, Secret: "s", TTL: time.Minute}, nil)
	for i := 0; i < turn.MintsPerUser; i++ {
		if _, err := m.ICEServers("u", "m", turn.Own); err != nil {
			t.Fatalf("mint %d: %v", i, err)
		}
	}
	if _, err := m.ICEServers("u", "m2", turn.Own); err != turn.ErrLimited {
		t.Fatalf("over the per-user limit: %v", err)
	}
	// ... nor can many users together beyond one machine's window.
	m = turn.New(turn.Config{URLs: []string{"turn:t:3478"}, Secret: "s", TTL: time.Minute}, nil)
	for i := 0; i < turn.MintsPerMachine; i++ {
		if _, err := m.ICEServers(fmt.Sprintf("u%d", i%3), "m", turn.Own); err != nil {
			t.Fatalf("mint %d: %v", i, err)
		}
	}
	if _, err := m.ICEServers("u9", "m", turn.Own); err != turn.ErrLimited {
		t.Fatalf("over the per-machine limit: %v", err)
	}
	if _, err := m.ICEServers("u9", "m2", turn.Own); err != nil {
		t.Fatalf("another machine: %v", err)
	}
}

// Coturn's user-quota counts every allocation, so the host
// gets TURN entries only for a relay-only connection. An auto connection
// gives it the STUN entries alone (the browser's relay still reaches it);
// a relay one, the browser's credential too.
func TestHostGetsRelayOnlyForRelayConnections(t *testing.T) {
	parallel(t)
	w := setup(t, withTURN)
	sig := w.b.Signal()
	for _, tc := range []struct {
		transport string
		turn      bool
	}{{"auto", false}, {"relay", true}} {
		resp := w.b.Connections(w.m.ID, trm, tc.transport)
		if resp.Status != http.StatusCreated {
			t.Fatalf("%s: %d %s", tc.transport, resp.Status, resp.Body)
		}
		cr := cptest.Body[wire.ConnectionCreateResponse](t, resp, "connection.create.response")
		sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cr.CID})
		req := cptest.Expect[wire.ConnectionRequest](t, w.ctl, wait)
		var stun, relay int
		for _, s := range req.ICEServers {
			for _, u := range s.URLs {
				if strings.HasPrefix(u, "stun:") {
					stun++
				} else {
					relay++
				}
			}
			if s.Username != "" && (s.Username != cr.ICEServers[len(cr.ICEServers)-1].Username ||
				s.Credential != cr.ICEServers[len(cr.ICEServers)-1].Credential) {
				t.Fatalf("%s: the host's credential is not the browser's: %+v", tc.transport, s)
			}
		}
		if stun != 1 || (relay > 0) != tc.turn {
			t.Fatalf("%s: the host got %+v (browser %+v)", tc.transport, req.ICEServers, cr.ICEServers)
		}
	}
}

// A STUN-only deployment (docs/operations/self-host.md, "Relay and STUN"):
// both ends get the stun: URL, with no credential and nothing minted; the
// browser is told nothing of a relay to fall back to, and relay only is
// refused as unavailable, as with no TURN at all.
func TestSTUNOnlyReachesBothEnds(t *testing.T) {
	parallel(t)
	w := setup(t, func(s *cptest.Setup) {
		s.Config.TURN = config.TURN{URLs: []string{"stun:stun.example.net:3478"}, TTL: 10 * time.Minute}
	})
	sig := w.b.Signal()
	cr, req := connect(t, w, sig)
	want := []wire.ICEServer{{URLs: []string{"stun:stun.example.net:3478"}}}
	if !reflect.DeepEqual(cr.ICEServers, want) || !reflect.DeepEqual(req.ICEServers, want) {
		t.Fatalf("browser %+v, engine %+v; want %+v at both", cr.ICEServers, req.ICEServers, want)
	}
	if cr.Relay != "" {
		t.Fatalf("relay note %q without a relay", cr.Relay)
	}
	if r := w.b.Connections(w.m.ID, trm, "relay"); r.Status == http.StatusCreated || !strings.Contains(string(r.Body), `"unavailable"`) {
		t.Fatalf("relay only without a relay: %d %s", r.Status, r.Body)
	}
}

// The uniform refusal toward the browser: whatever reason the
// engine gives for refusing a connection, the browser gets the same
// connection.error, {code: "rejected"} and its cid, and the reason goes to
// the audit only. The dashboard's "no network path" words are made from
// what the browser itself saw (its candidates), never from this.
func TestEngineRefusalIsUniformToTheBrowser(t *testing.T) {
	parallel(t)
	w := setup(t, withTURN)
	sig := w.b.Signal()
	var seen []string
	for _, reason := range []protocol.Reason{protocol.ReasonSignature, protocol.ReasonPrincipal, protocol.ReasonRevoked, protocol.ReasonLease} {
		cr, _ := connect(t, w, sig)
		w.ctl.Send(&wire.EngineConnectionError{Envelope: cptest.Env(), CID: cr.CID, Code: "rejected", Reason: string(reason)})
		// The contract's decoder refuses any member it does not list.
		e := cptest.Expect[wire.BrowserConnectionError](t, sig, wait)
		if e.CID != cr.CID || e.Code != "rejected" {
			t.Fatalf("%s: %+v", reason, e)
		}
		e.Envelope, e.CID = wire.Envelope{}, ""
		b, _ := json.Marshal(e)
		seen = append(seen, string(b))
	}
	for _, s := range seen[1:] {
		if s != seen[0] {
			t.Fatalf("the browser can tell refusals apart: %q", seen)
		}
	}
	if n := audits(t, w, audit.PermitRejectedByHost); n != len(seen) {
		t.Fatalf("%d refusals audited, want %d", n, len(seen))
	}
}

// through POST /v1/connections, every
// connection of one user, on any of the user's machines, carries the same
// relay handle, so coturn's user-quota counts the user; another user's
// connections carry another handle, so one user's full quota leaves the
// other's relay alone. The handle is not the user ID.
func TestTURNHandlePerUser(t *testing.T) {
	parallel(t)
	w := setup(t, withTURN)
	_, _, aliceID := w.b.Me()
	m2 := cptest.EnrollMachine(t, w.b, w.h.NewEngine("192.0.2.12"))
	m2.Snapshot(t, m2.Connect(t, w.h), 1, cptest.Terminal(trm))
	bob := w.h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	_, _, bobID := bob.Me()
	bm := cptest.EnrollMachine(t, bob, w.h.NewEngine("192.0.2.11"))
	bm.Snapshot(t, bm.Connect(t, w.h), 1, cptest.Terminal(trm))
	if aliceID == "" || bobID == "" || aliceID == bobID {
		t.Fatalf("precondition: users %q and %q", aliceID, bobID)
	}
	handle := func(b *cptest.Browser, machine string) string {
		t.Helper()
		resp := b.Connections(machine, trm, "auto")
		if resp.Status != http.StatusCreated {
			t.Fatalf("connections: %d %s", resp.Status, resp.Body)
		}
		for _, s := range cptest.Body[wire.ConnectionCreateResponse](t, resp, "connection.create.response").ICEServers {
			if s.Username != "" {
				exp, h, ok := strings.Cut(s.Username, ":")
				if _, err := strconv.ParseInt(exp, 10, 64); !ok || err != nil {
					t.Fatalf("username %q", s.Username)
				}
				return h
			}
		}
		t.Fatal("no TURN credential")
		return ""
	}
	a1, a2, a3 := handle(w.b, w.m.ID), handle(w.b, w.m.ID), handle(w.b, m2.ID)
	b1 := handle(bob, bm.ID)
	if a1 != a2 || a1 != a3 {
		t.Fatalf("alice's connections carry the handles %q, %q, %q: coturn would count each apart", a1, a2, a3)
	}
	if a1 == b1 {
		t.Fatalf("alice and bob share the handle %q: one could use up the other's relay", a1)
	}
	for _, h := range []string{a1, b1} {
		if len(h) != turn.HandleLen || strings.Contains(strings.ToLower(aliceID+bobID), h) || strings.Contains(h, strings.ToLower(aliceID[2:8])) ||
			strings.Contains(h, strings.ToLower(bobID[2:8])) {
			t.Fatalf("handle %q reveals a user ID (%s, %s)", h, aliceID, bobID)
		}
	}
}

// Nothing is routed to a session before hello_ack: a connection to a
// machine whose engine has not finished the handshake is refused.
func TestNothingBeforeHelloAck(t *testing.T) {
	parallel(t)
	w := setup(t)
	w.ctl.Close()
	eventually(t, "offline", func() bool { return !w.h.Core.Hub.Online(w.m.ID) })
	s := w.h.DialControl(w.m.A.IP, true)
	ch := cptest.Expect[wire.AuthChallenge](t, s, wait)
	s.Send(w.m.AuthResponse(t, ch, w.m.A.Priv))
	ok := cptest.Expect[wire.AuthOK](t, s, wait)
	w.m.ContinuityToken = ok.ContinuityNext
	if r := w.b.Connections(w.m.ID, trm, "auto"); r.Error() != "unavailable" {
		t.Fatalf("connect before hello_ack: %d %s", r.Status, r.Body)
	}
	s.Quiet(200 * time.Millisecond)
}

// Machine replacement ends the session holding the old key.
func TestReplacementEndsOldSession(t *testing.T) {
	parallel(t)
	w := setup(t)
	cptest.Enroll(t, w.b, w.h.NewEngine("192.0.2.12"), map[string]string{"replaces_machine_id": w.m.ID})
	if code := w.ctl.CloseCode(wait); code != wire.CloseReauth {
		t.Fatalf("old session close %d", code)
	}
	// The old key can no longer authenticate.
	s := w.h.DialControl(w.m.A.IP, true)
	ch := cptest.Expect[wire.AuthChallenge](t, s, wait)
	s.Send(w.m.AuthResponse(t, ch, w.m.A.Priv))
	if code := s.CloseCode(wait); code != wire.CloseAuthFailed {
		t.Fatalf("old key: %d", code)
	}
}

// Before a machine's first snapshot its resources are not_reported (409),
// which is not the outage code unavailable.
func TestResourcesBeforeFirstSnapshot(t *testing.T) {
	parallel(t)
	w := enrolled(t)
	w.m.Connect(t, w.h)
	r := w.b.Do(http.MethodGet, "/v1/machines/"+w.m.ID+"/resources", nil)
	if r.Status != http.StatusConflict || r.Error() != "not_reported" {
		t.Fatalf("resources before the first snapshot: %d %s", r.Status, r.Body)
	}
}

// A newly enrolled machine's first snapshot is empty, and it is stored:
// the list is [] (integration: it was encoded as null and refused by the
// store, so such a machine stayed not_reported until it had a resource).
func TestEmptyFirstSnapshotIsStored(t *testing.T) {
	parallel(t)
	w := enrolled(t)
	ctl := w.m.Connect(t, w.h)
	w.m.Snapshot(t, ctl, 0)
	r := w.b.Do(http.MethodGet, "/v1/machines/"+w.m.ID+"/resources", nil)
	if r.Status != http.StatusOK {
		t.Fatalf("resources after an empty snapshot: %d %s", r.Status, r.Body)
	}
	var rl struct {
		Resources []wire.InventoryItem `json:"resources"`
		Unknown   []wire.Ref           `json:"unknown"`
	}
	if !strings.Contains(string(r.Body), `"resources":[]`) || !strings.Contains(string(r.Body), `"unknown":[]`) {
		t.Fatalf("body %s (%+v)", r.Body, rl)
	}
}

// Close must not return while a socket handler is still running: the
// caller closes the database next, and a handler writes presence and audit
// records on its way out; a handler that wrote after the database had
// closed left a directory the test could not remove.
func TestCloseWaitsForEverySocketHandler(t *testing.T) {
	parallel(t)
	w := setup(t)
	w.b.Signal()                        // an authenticated browser socket
	w.h.DialControl("192.0.2.77", true) // a control socket still in its handshake
	// A dial returns once the upgrade is done, which can be before the
	// handler has registered its socket.
	eventually(t, "3 sockets served before Close", func() bool { return w.h.Core.Hub.LiveSockets() == 3 })
	w.h.Core.Hub.Close()
	if n := w.h.Core.Hub.LiveSockets(); n != 0 {
		t.Fatalf("%d socket handlers still running after Close", n)
	}
	// And none is served afterwards.
	if code := w.h.DialControl("192.0.2.78", true).CloseCode(wait); code != wire.CloseReauth {
		t.Fatalf("a socket dialled after Close ended with %d, want %d", code, wire.CloseReauth)
	}
	if n := w.h.Core.Hub.LiveSockets(); n != 0 {
		t.Fatalf("%d sockets served after Close", n)
	}
}
