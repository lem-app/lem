// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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

type world struct {
	h   *cptest.Harness
	b   *cptest.Browser
	m   *cptest.Machine
	ctl *cptest.Socket
}

// Every control plane's SQLite allocates under one process-wide lock
// (modernc.org/libc): past a few tests at once they only wait on each other and
// miss the harness's 2 s waits, worse under the race detector.
var harnesses = make(chan struct{}, harnessBound())

func harnessBound() int {
	if raceDetector {
		return 2
	}
	// The CPUs this process may use: a run held to a share of a large machine
	// has fewer than the machine.
	return max(4, runtime.GOMAXPROCS(0)/8)
}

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

func TestAMachineWhoseEngineIsOlderThanItsStateIsListedAsOutdated(t *testing.T) {
	parallel(t)
	for degraded, want := range map[string]bool{"": false, "state_lost": false, "newer_schema": true} {
		w := setup(t, func(s *cptest.Setup) {})
		w.m.Degraded = degraded
		w.m.Connect(t, w.h)
		listed := func(query string) wire.MachineSummary {
			r := w.b.Do(http.MethodGet, "/v1/machines"+query, nil)
			return cptest.Body[wire.MachineListResponse](t, r, "machine.list.response").Machines[0]
		}
		if m := listed("?outdated=1"); !m.Online || m.Outdated != want {
			t.Errorf("degraded %q: %+v", degraded, m)
		}
		if listed("").Outdated {
			t.Errorf("degraded %q: told to a page that did not ask", degraded)
		}
	}
}

func TestEndToEnd(t *testing.T) {
	parallel(t)
	w := setup(t, withTURN)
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
	parts := strings.Split(req.Permit, ".")
	payload, _ := protocol.DecodeBase64URL(parts[1])
	var claims map[string]any
	_ = json.Unmarshal(payload, &claims)
	if claims["aud"] != protocol.AudiencePrefix+w.m.ID || claims["res"] != trm || claims["act"] != "terminal.attach" ||
		claims["cid"] != cr.CID || claims["trn"] != "auto" {
		t.Fatalf("permit claims %v", claims)
	}
	// An auto connection: the host gets the STUN entries only
	// (TestHostGetsRelayOnlyForRelayConnections).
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

	w.ctl.Send(&wire.ConnectionOffer{Envelope: cptest.Env(), CID: cr.CID, SDP: "v=0\r\n", HP: protocol.EncodeBase64URL(make([]byte, 64))})
	if o := cptest.Expect[wire.ConnectionOffer](t, sig, wait); o.CID != cr.CID || o.SDP != "v=0\r\n" {
		t.Fatalf("offer %+v", o)
	}
	sig.Send(cptest.Answer(cr.CID))
	cptest.Expect[wire.ConnectionAnswer](t, w.ctl, wait)
	w.ctl.Send(&wire.ConnectionICE{Envelope: cptest.Env(), CID: cr.CID, Candidate: "candidate:1 1 udp 1 192.0.2.10 5000 typ host"})
	cptest.Expect[wire.ConnectionICE](t, sig, wait)
	sig.Send(&wire.ConnectionICE{Envelope: cptest.Env(), CID: cr.CID, Candidate: ""})
	cptest.Expect[wire.ConnectionICE](t, w.ctl, wait)
	w.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: cr.CID})
	cptest.Expect[wire.ConnectionEstablished](t, sig, wait)

	if le := cptest.Expect[wire.LeaseExtend](t, w.ctl, wait); le.CID != cr.CID {
		t.Fatalf("lease.extend %+v", le)
	}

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
	w.ctl.Drain()
	time.Sleep(3 * cptest.FastTiming.LeaseExtend)
	for v := w.ctl.Recv(100 * time.Millisecond); v != nil; v = w.ctl.Recv(100 * time.Millisecond) {
		if le, ok := v.(*wire.LeaseExtend); ok {
			t.Fatalf("lease extended after sign-out: %+v", le)
		}
	}
}

// The control plane relays an operation it can neither read nor make: the sealed bytes go to the
// machine as they came, and the one reply back to the session that asked.
func TestOperationRelay(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	body := cptest.OpBody(w.m.ID, "op-1")
	resp := w.b.Do(http.MethodPost, "/v1/operations", body)
	if resp.Status != http.StatusAccepted {
		t.Fatalf("operations: %d %s", resp.Status, resp.Body)
	}
	if k := cptest.Body[wire.OperationCreateResponse](t, resp, "operation.create.response"); k.Key != "op-1" {
		t.Fatalf("key %q", k.Key)
	}
	req := cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait)
	if req.Request != body["request"] {
		t.Fatalf("the request changed on the way: %+v", req)
	}
	raw, _ := protocol.DecodeBase64URL(req.Request)
	parts := strings.Split(req.Permit, ".")
	payload, _ := protocol.DecodeBase64URL(parts[1])
	rqh := protocol.RequestHash(raw)
	if !bytes.Contains(payload, []byte(protocol.EncodeBase64URL(rqh[:]))) || !bytes.Contains(payload, []byte(`"act":"machine.operate"`)) ||
		!bytes.Contains(payload, []byte(`"res":"`+w.m.ID+`"`)) {
		t.Fatalf("the permit does not name the machine and the sealed bytes: %s", payload)
	}
	reply := cptest.SealedReply(req.ID)
	reply.Reason = "principal"
	w.ctl.Send(reply)
	r := cptest.Expect[wire.BrowserOperationResult](t, sig, wait)
	if r.Key != "op-1" || r.MachineID != w.m.ID || r.Sealed != reply.Sealed || r.Sig != reply.Sig {
		t.Fatalf("reply relayed as %+v", r.Key)
	}
	if audits(t, w, audit.PermitRejectedByHost) != 1 {
		t.Fatal("reason not audited")
	}
	w.ctl.Send(cptest.SealedReply(cptest.Env().ID)) // answers no request
	sig.Quiet(300 * time.Millisecond)

	// A refusal the engine made before it could open the request is in the clear and signed by
	// nobody: the browser opens no such answer, and is sent none.
	w.b.Do(http.MethodPost, "/v1/operations", cptest.OpBody(w.m.ID, "op-2"))
	req2 := cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait)
	w.ctl.Send(&wire.OperationResult{Envelope: cptest.Env(), RequestID: req2.ID, State: "failed",
		Error: &wire.OpError{Code: "not_found", Message: "not found"}, Reason: "replay"})
	sig.Quiet(300 * time.Millisecond)
	if audits(t, w, audit.PermitRejectedByHost) != 2 {
		t.Fatal("the clear refusal's reason not audited")
	}
}

// A browser's request for the machine's secret: the permit binds the browser's one-time key, the
// key goes as it came, the answer to the session that asked, and a refusal to the audit only.
// Neither kind of answer stands in for the other.
func TestSecretRelay(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	body := cptest.SecretBody(w.m.ID, "s-1")
	resp := w.b.Do(http.MethodPost, "/v1/secrets", body)
	if resp.Status != http.StatusAccepted {
		t.Fatalf("secrets: %d %s", resp.Status, resp.Body)
	}
	// The page checks the answer's signature against the machine key the control plane names.
	if k := cptest.Body[wire.SecretCreateResponse](t, resp, "secret.create.response"); k.Key != "s-1" ||
		k.HostKey != (wire.HostKey{Pub: protocol.EncodeBase64URL(w.m.A.Pub), KeyVersion: w.m.KeyVersion}) {
		t.Fatalf("created %+v", k)
	}
	req := cptest.Expect[wire.SecretRequestMsg](t, w.ctl, wait)
	if req.EPK != body["epk"] {
		t.Fatalf("the key changed on the way: %+v", req)
	}
	epk, _ := protocol.DecodeBase64URL(req.EPK)
	payload, _ := protocol.DecodeBase64URL(strings.Split(req.Permit, ".")[1])
	rqh := protocol.SecretRequestHash(epk)
	if !bytes.Contains(payload, []byte(protocol.EncodeBase64URL(rqh[:]))) || !bytes.Contains(payload, []byte(`"act":"machine.operate"`)) {
		t.Fatalf("the permit does not bind the key: %s", payload)
	}
	// An operation's answer under the secret request's id reaches nobody.
	w.ctl.Send(cptest.SealedReply(req.ID))
	sig.Quiet(300 * time.Millisecond)
	// The same user signed in elsewhere is another session: the answer is not theirs.
	elsewhere := w.h.NewBrowser()
	elsewhere.Login("idp", cptest.Alice.Subject)
	esig := elsewhere.Signal()
	ans := &wire.SecretResult{Envelope: cptest.Env(), RequestID: req.ID, Sealed: cptest.RandomB64(protocol.SecretSealedLen), Epoch: 2, Sig: cptest.RandomB64(64)}
	w.ctl.Send(ans)
	got := cptest.Expect[wire.BrowserSecretResult](t, sig, wait)
	esig.Quiet(300 * time.Millisecond)
	if got.Key != "s-1" || got.MachineID != w.m.ID || got.Sealed != ans.Sealed || got.Epoch != 2 || got.Sig != ans.Sig {
		t.Fatalf("relayed as %+v", got)
	}
	w.ctl.Send(ans) // answered already
	sig.Quiet(300 * time.Millisecond)

	w.b.Do(http.MethodPost, "/v1/secrets", cptest.SecretBody(w.m.ID, "s-2"))
	req2 := cptest.Expect[wire.SecretRequestMsg](t, w.ctl, wait)
	w.ctl.Send(&wire.SecretResult{Envelope: cptest.Env(), RequestID: req2.ID, Reason: "principal"})
	sig.Quiet(300 * time.Millisecond)
	if audits(t, w, audit.PermitRejectedByHost) != 1 {
		t.Fatal("the refusal not audited")
	}
	// A secret's answer under an operation's id reaches nobody either.
	w.b.Do(http.MethodPost, "/v1/operations", cptest.OpBody(w.m.ID, "op-1"))
	op := cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait)
	w.ctl.Send(&wire.SecretResult{Envelope: cptest.Env(), RequestID: op.ID, Sealed: ans.Sealed, Epoch: 2, Sig: ans.Sig})
	sig.Quiet(300 * time.Millisecond)

	bad := cptest.SecretBody(w.m.ID, "s-3")
	bad["epk"] = cptest.RandomB64(64)
	if r := w.b.Do(http.MethodPost, "/v1/secrets", bad); r.Status != http.StatusBadRequest {
		t.Fatalf("a key of 64 bytes: %d %s", r.Status, r.Body)
	}
	old := cptest.EnrollMachine(t, w.b, w.h.NewEngine("192.0.2.13")).AgentView()
	old.Connect(t, w.h)
	if r := w.b.Do(http.MethodPost, "/v1/secrets", cptest.SecretBody(old.ID, "s-4")); r.Status != http.StatusConflict || r.Error() != "engine_outdated" {
		t.Fatalf("a secret from an engine below the sealed version: %d %s", r.Status, r.Body)
	}
	w.ctl.Quiet(200 * time.Millisecond)
}

// What the control plane is handed for an operation carries none of what it asks.
func TestOperationBodyIsOpaque(t *testing.T) {
	parallel(t)
	w := setup(t)
	short := cptest.OpBody(w.m.ID, "op-s")
	short["request"] = protocol.EncodeBase64URL([]byte(`{"key":"op-s","kind":"terminal.create","target":{"kind":"machine","id":"` + w.m.ID + `"},"args":{"cwd":"/home"}}`))
	if r := w.b.Do(http.MethodPost, "/v1/operations", short); r.Error() != "bad_request" {
		t.Fatalf("a request in the clear: %d %s", r.Status, r.Body)
	}
	for _, n := range []int{protocol.OpRequestLen - 1, protocol.OpRequestLen + 1} {
		b := cptest.OpBody(w.m.ID, "op-n")
		b["request"] = cptest.RandomB64(n)
		if r := w.b.Do(http.MethodPost, "/v1/operations", b); r.Error() != "bad_request" {
			t.Fatalf("a request of %d bytes: %d %s", n, r.Status, r.Body)
		}
	}
	w.ctl.Quiet(200 * time.Millisecond)
}

// The members the page sends besides the sealed bytes are only routing: a body with none of
// them, or with the request too long to be one, is refused before any permit is made.
func TestOperationBodyBounds(t *testing.T) {
	parallel(t)
	w := setup(t)
	if r := w.b.Do(http.MethodPost, "/v1/operations", map[string]string{"machine_id": w.m.ID, "request": cptest.RandomB64(protocol.OpRequestLen)}); r.Status != http.StatusBadRequest {
		t.Fatalf("no key: %d %s", r.Status, r.Body)
	}
	if r := w.b.Do(http.MethodPost, "/v1/operations", cptest.OpBody(w.m.ID, strings.Repeat("k", 256))); r.Status != http.StatusBadRequest {
		t.Fatalf("a key too long: %d %s", r.Status, r.Body)
	}
	w.ctl.Quiet(200 * time.Millisecond)
}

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
	op := bob.Do(http.MethodPost, "/v1/operations", cptest.OpBody(w.m.ID, "k"))
	if op.Status != http.StatusNotFound || !bytes.Equal(op.Body, missing.Body) {
		t.Errorf("operate on another tenant's machine: %d %s", op.Status, op.Body)
	}
	w.ctl.Quiet(300 * time.Millisecond) // nothing reached the host
}

func TestRoutingIsPerSessionAndMachine(t *testing.T) {
	parallel(t)
	w := setup(t)
	resp := w.b.Connections(w.m.ID, trm, "auto")
	cr := cptest.Body[wire.ConnectionCreateResponse](t, resp, "connection.create.response")
	bob := w.h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	bsig := bob.Signal()
	bsig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cr.CID})
	if e := cptest.Expect[wire.BrowserConnectionError](t, bsig, wait); e.CID != cr.CID || e.Code != "rejected" {
		t.Fatalf("error %+v", e)
	}
	w.ctl.Quiet(300 * time.Millisecond)
	sig := w.b.Signal()
	sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cr.CID})
	cptest.Expect[wire.ConnectionRequest](t, w.ctl, wait)
	other := cptest.EnrollMachine(t, w.b, w.h.NewEngine("192.0.2.11"))
	octl := other.Connect(t, w.h)
	octl.Send(&wire.ConnectionOffer{Envelope: cptest.Env(), CID: cr.CID, SDP: "v=0\r\n", HP: protocol.EncodeBase64URL(make([]byte, 64))})
	octl.Send(&wire.EngineConnectionError{Envelope: cptest.Env(), CID: cr.CID, Code: "rejected", Reason: "binding"})
	sig.Quiet(300 * time.Millisecond)
	sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cr.CID})
	cptest.Expect[wire.BrowserConnectionError](t, sig, wait)
	w.ctl.Quiet(200 * time.Millisecond)
}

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

// Trust gives the browser a new cookie value; its other tabs hold sockets opened with the old one.
func TestTrustKeepsWhatIsOpen(t *testing.T) {
	parallel(t)
	w := setup(t)
	if r := w.b.Do(http.MethodPost, "/v1/session/untrust", nil); r.Status != http.StatusNoContent {
		t.Fatalf("untrust: %d %s", r.Status, r.Body)
	}
	w.b.StepUp(cptest.Alice.Subject)
	sig := w.b.Signal()
	connect(t, w, sig)
	if r := w.b.Do(http.MethodPost, "/v1/session/trust", nil); r.Status != http.StatusNoContent {
		t.Fatalf("trust: %d %s", r.Status, r.Body)
	}
	if _, err := w.h.Core.Auth.SweepSessions(context.Background()); err != nil {
		t.Fatal(err)
	}
	sig.Quiet(100 * time.Millisecond)
	connect(t, w, sig)
}

// The page polls and holds its socket open throughout, and its connection is up.
func TestShortSessionEndsItsConnections(t *testing.T) {
	parallel(t)
	w := setup(t)
	if r := w.b.Do(http.MethodPost, "/v1/session/untrust", nil); r.Status != http.StatusNoContent {
		t.Fatalf("untrust: %d %s", r.Status, r.Body)
	}
	sig := w.b.Signal()
	connect(t, w, sig)
	sweep := func() {
		t.Helper()
		if _, err := w.h.Core.Auth.SweepSessions(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	for range 3 {
		w.h.Clock.Advance(config.DefaultShortSessionAbsolute / 4)
		sig.Send(&wire.Heartbeat{Envelope: cptest.Env(), TS: w.h.Clock.Now().UnixMilli()})
		if st, _, _ := w.b.Me(); st != http.StatusOK {
			t.Fatalf("before the end: %d", st)
		}
		sweep()
	}
	sig.Quiet(100 * time.Millisecond)
	w.h.Clock.Advance(config.DefaultShortSessionAbsolute / 4)
	sweep()
	eventually(t, "policy.revoke", func() bool {
		_, ok := w.ctl.Recv(100 * time.Millisecond).(*wire.PolicyRevoke)
		return ok
	})
	if code := sig.CloseCode(wait); code != wire.SignalingSessionEnded {
		t.Fatalf("signaling close %d", code)
	}
}

// 12 per 5 minutes: above the dashboard's 3 automatic reconnects, so a few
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
	m := turn.New(turn.Config{URLs: []string{"turn:t:3478"}, Secret: "s", TTL: time.Minute}, nil)
	// A machine each: a credential still valid for the same user, machine and pool is handed out
	// again, not minted.
	for i := 0; i < turn.MintsPerUser; i++ {
		if _, err := m.ICEServers("u", fmt.Sprintf("m%d", 100+i), turn.Own); err != nil {
			t.Fatalf("mint %d: %v", i, err)
		}
	}
	if _, err := m.ICEServers("u", "m2", turn.Own); err != turn.ErrLimited {
		t.Fatalf("over the per-user limit: %v", err)
	}
	m = turn.New(turn.Config{URLs: []string{"turn:t:3478"}, Secret: "s", TTL: time.Minute}, nil)
	for i := 0; i < turn.MintsPerMachine; i++ {
		if _, err := m.ICEServers(fmt.Sprintf("u%d", i), "m", turn.Own); err != nil {
			t.Fatalf("mint %d: %v", i, err)
		}
	}
	if _, err := m.ICEServers("u_new", "m", turn.Own); err != turn.ErrLimited {
		t.Fatalf("over the per-machine limit: %v", err)
	}
	if _, err := m.ICEServers("u_new", "m2", turn.Own); err != nil {
		t.Fatalf("another machine: %v", err)
	}
}

// Coturn's user-quota counts every allocation, so the host gets TURN entries
// only for a relay-only connection.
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

// The dashboard's "no network path" words come from the browser's own
// candidates, never from the engine's reason, which goes to the audit only.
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

// One handle per user, so coturn's user-quota counts the user and one user's
// full quota leaves another's relay alone.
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

func TestNothingBeforeHelloAck(t *testing.T) {
	parallel(t)
	w := setup(t, timing(func(tm *live.Timing) { tm.AckDeadline = time.Hour }))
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

// not_reported (409), not the outage code unavailable.
func TestResourcesBeforeFirstSnapshot(t *testing.T) {
	parallel(t)
	w := enrolled(t)
	w.m.Connect(t, w.h)
	r := w.b.Do(http.MethodGet, "/v1/machines/"+w.m.ID+"/resources", nil)
	if r.Status != http.StatusConflict || r.Error() != "not_reported" {
		t.Fatalf("resources before the first snapshot: %d %s", r.Status, r.Body)
	}
}

// It was once encoded as null and refused by the store, so such a machine
// stayed not_reported until it had a resource.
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

// The caller closes the database next, and a handler writes presence and audit
// records on its way out.
func TestCloseWaitsForEverySocketHandler(t *testing.T) {
	parallel(t)
	w := setup(t)
	w.b.Signal()                        // an authenticated browser socket
	w.h.DialControl("192.0.2.77", true) // a control socket still in its handshake
	// A dial returns once the upgrade is done, which can be before the handler
	// has registered its socket.
	eventually(t, "3 sockets served before Close", func() bool { return w.h.Core.Hub.LiveSockets() == 3 })
	w.h.Core.Hub.Close()
	if n := w.h.Core.Hub.LiveSockets(); n != 0 {
		t.Fatalf("%d socket handlers still running after Close", n)
	}
	if code := w.h.DialControl("192.0.2.78", true).CloseCode(wait); code != wire.CloseReauth {
		t.Fatalf("a socket dialled after Close ended with %d, want %d", code, wire.CloseReauth)
	}
	if n := w.h.Core.Hub.LiveSockets(); n != 0 {
		t.Fatalf("%d sockets served after Close", n)
	}
}
