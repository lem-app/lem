// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"bytes"
	"crypto/ecdh"
	"crypto/rand"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// A lock.create.request with a run of Changes of n bytes.
func lockBody(t *testing.T, machineID, key string, n int) map[string]any {
	t.Helper()
	k, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return map[string]any{"machine_id": machineID, "key": key,
		"request": protocol.EncodeBase64URL(protocol.LockRequest{EPK: k.PublicKey().Bytes(), Take: make([]byte, n)}.Encode())}
}

// names goes to an engine that knows it, and the others are asked without it.
func TestLockNamesAreAskedOfAnEngineThatKnowsThem(t *testing.T) {
	parallel(t)
	for _, proto := range []int{wire.VersionLock, wire.VersionNames, wire.VersionLockNames} {
		w := setup(t)
		w.m.Proto = []int{wire.Version, proto}
		w.reconnect(t)
		for i, names := range []bool{true, false} {
			body := lockBody(t, w.m.ID, fmt.Sprint("l-", i), 0)
			if names {
				body["names"] = true
			}
			if r := w.b.Do(http.MethodPost, "/v1/locks", body); r.Status != http.StatusAccepted {
				t.Fatalf("at %d: %d %s", proto, r.Status, r.Body)
			}
			if req := cptest.Expect[wire.LockRequestMsg](t, w.ctl, wait); req.Names != (names && proto >= wire.VersionLockNames) {
				t.Errorf("at %d, asked with names %v: %+v", proto, names, req)
			}
		}
	}
}

// A browser's question about a machine's lock goes as it came under a permit for its bytes, and the
// answer to the session that asked. The control plane reads neither.
func TestLockRelay(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	body := lockBody(t, w.m.ID, "l-1", 60000)
	resp := w.b.Do(http.MethodPost, "/v1/locks", body)
	if resp.Status != http.StatusAccepted {
		t.Fatalf("locks: %d %s", resp.Status, resp.Body)
	}
	if k := cptest.Body[wire.LockCreateResponse](t, resp, "lock.create.response"); k.Key != "l-1" ||
		k.HostKey != (wire.HostKey{Pub: protocol.EncodeBase64URL(w.m.A.Pub), KeyVersion: w.m.KeyVersion}) {
		t.Fatalf("created %+v", k)
	}
	req := cptest.Expect[wire.LockRequestMsg](t, w.ctl, wait)
	raw, _ := protocol.DecodeBase64URL(req.Request)
	payload, _ := protocol.DecodeBase64URL(strings.Split(req.Permit, ".")[1])
	rqh := protocol.LockRequestHash(raw)
	if req.Request != body["request"] || !bytes.Contains(payload, []byte(protocol.EncodeBase64URL(rqh[:]))) ||
		!bytes.Contains(payload, []byte(`"act":"machine.operate"`)) {
		t.Fatalf("relayed under %s", payload)
	}
	// Another kind of answer under its id reaches nobody, and does not use it up.
	w.ctl.Send(cptest.SealedReply(req.ID))
	w.ctl.Send(&wire.SecretResult{Envelope: cptest.Env(), RequestID: req.ID, Sealed: cptest.RandomB64(protocol.SecretSealedLen), Epoch: 2, Sig: cptest.RandomB64(64)})
	sig.Quiet(300 * time.Millisecond)
	elsewhere := w.h.NewBrowser()
	elsewhere.Login("idp", cptest.Alice.Subject)
	esig := elsewhere.Signal()
	// As large as the contract lets a report be.
	ans := &wire.LockResult{Envelope: cptest.Env(), RequestID: req.ID, Sealed: cptest.RandomB64(68999), Sig: cptest.RandomB64(64)}
	w.ctl.Send(ans)
	if got := cptest.Expect[wire.BrowserLockResult](t, sig, wait); got.Key != "l-1" || got.MachineID != w.m.ID || got.Sealed != ans.Sealed || got.Sig != ans.Sig {
		t.Fatalf("the answer to %s for %s", got.Key, got.MachineID)
	}
	esig.Quiet(300 * time.Millisecond)

	w.b.Do(http.MethodPost, "/v1/locks", lockBody(t, w.m.ID, "l-2", 0))
	req2 := cptest.Expect[wire.LockRequestMsg](t, w.ctl, wait)
	w.ctl.Send(&wire.LockResult{Envelope: cptest.Env(), RequestID: req2.ID, Reason: "principal"})
	sig.Quiet(300 * time.Millisecond)
	if audits(t, w, audit.PermitRejectedByHost) != 1 {
		t.Fatal("the refusal not audited")
	}

	bad := lockBody(t, w.m.ID, "l-3", 0)
	bad["request"] = cptest.RandomB64(80)
	if r := w.b.Do(http.MethodPost, "/v1/locks", bad); r.Status != http.StatusBadRequest {
		t.Fatalf("no request: %d %s", r.Status, r.Body)
	}
	bob := w.h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	if r := bob.Do(http.MethodPost, "/v1/locks", lockBody(t, w.m.ID, "l-4", 0)); r.Status != http.StatusNotFound {
		t.Fatalf("somebody else's machine: %d %s", r.Status, r.Body)
	}
	old := cptest.EnrollMachine(t, w.b, w.h.NewEngine("192.0.2.13"))
	old.Proto = []int{wire.Version, wire.VersionSealed}
	old.Connect(t, w.h)
	if r := w.b.Do(http.MethodPost, "/v1/locks", lockBody(t, old.ID, "l-5", 0)); r.Status != http.StatusConflict || r.Error() != "engine_outdated" {
		t.Fatalf("an engine from before Lock: %d %s", r.Status, r.Body)
	}
	w.ctl.Quiet(200 * time.Millisecond)
}

// What a browser shows goes to the machine as it came, and a machine's code comes back to a
// browser that showed something. One that did not would not know the member, and gets what it got
// before Lock.
func TestLockCodesReachWhoReadsThem(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	for _, shown := range []string{"", "AA"} {
		code := ""
		if shown != "" {
			code = "pass_required"
		}
		open := func() string {
			t.Helper()
			cr, _ := connect(t, w, sig)
			cid := cr.CID
			w.ctl.Send(&wire.ConnectionOffer{Envelope: cptest.Env(), CID: cid, SDP: "v=0\r\n", HP: protocol.EncodeBase64URL(make([]byte, 64))})
			cptest.Expect[wire.ConnectionOffer](t, sig, wait)
			a := cptest.Answer(cid)
			a.Lock = shown
			sig.Send(a)
			if got := cptest.Expect[wire.ConnectionAnswer](t, w.ctl, wait); got.Lock != shown {
				t.Fatalf("shown %q, relayed %q", shown, got.Lock)
			}
			return cid
		}
		cid := open()
		w.ctl.Send(&wire.EngineConnectionError{Envelope: cptest.Env(), CID: cid, Code: "rejected", Reason: "principal", Lock: "pass_required"})
		if e := cptest.Expect[wire.BrowserConnectionError](t, sig, wait); e.CID != cid || e.Lock != code {
			t.Errorf("shown %q: %+v", shown, e)
		}
		cid = open()
		w.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: cid})
		cptest.Expect[wire.ConnectionEstablished](t, sig, wait)
		w.ctl.Send(&wire.ConnectionClosed{Envelope: cptest.Env(), CID: cid, Reason: "revoked", Lock: "pass_required"})
		if e := cptest.Expect[wire.ConnectionClosed](t, sig, wait); e.CID != cid || e.Lock != code {
			t.Errorf("shown %q: %+v", shown, e)
		}

		body := cptest.OpBody(w.m.ID, "op-"+shown)
		if shown != "" {
			body["lock"] = shown
		}
		w.b.Do(http.MethodPost, "/v1/operations", body)
		op := cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait)
		w.ctl.Send(&wire.OperationResult{Envelope: cptest.Env(), RequestID: op.ID, State: "failed",
			Error: &wire.OpError{Code: "not_found", Message: "not found"}, Reason: "principal", Lock: "pass_required"})
		body = cptest.SecretBody(w.m.ID, "s-"+shown)
		if shown != "" {
			body["lock"] = shown
		}
		if shown == "" {
			sig.Quiet(300 * time.Millisecond)
		} else if r := cptest.Expect[wire.BrowserOperationResult](t, sig, wait); op.Lock != shown || r.Lock != code || r.Key != "op-AA" || r.State != "" {
			t.Errorf("shown %q: sent %q, answered %+v", shown, op.Lock, r)
		}
		w.b.Do(http.MethodPost, "/v1/secrets", body)
		s := cptest.Expect[wire.SecretRequestMsg](t, w.ctl, wait)
		w.ctl.Send(&wire.SecretResult{Envelope: cptest.Env(), RequestID: s.ID, Reason: "principal", Lock: "pass_required"})
		if shown == "" {
			sig.Quiet(300 * time.Millisecond)
		} else if r := cptest.Expect[wire.BrowserSecretResult](t, sig, wait); s.Lock != shown || r.Lock != code || r.Key != "s-AA" || r.Sealed != "" {
			t.Errorf("shown %q: sent %q, answered %+v", shown, s.Lock, r)
		}
	}
}

// A machine with Lock on takes no share on the control plane's word. The share stays accepted: the
// terminal is not gone, and the owner can still give it.
func TestALockedMachineLeavesTheShareAccepted(t *testing.T) {
	parallel(t)
	w := appSetup(t, wire.VersionLock, false)
	sv, tok := w.invite(trm, "terminal.viewer", "")
	w.accept(w.bob, tok)
	confirm := func(answer func(*wire.OperationRequestMsg) *wire.OperationResult) *cptest.Response {
		done := make(chan *cptest.Response, 1)
		go func() { done <- w.alice.Do(http.MethodPost, "/v1/shares/"+sv.ID+"/confirm", w.terms(sv.ID)) }()
		req := cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait)
		res := answer(req)
		res.Envelope, res.RequestID = cptest.Env(), req.ID
		w.ctl.Send(res)
		return <-done
	}
	if r := confirm(func(*wire.OperationRequestMsg) *wire.OperationResult {
		return &wire.OperationResult{State: "failed", Error: &wire.OpError{Code: "not_found", Message: "not found"}, Reason: "principal", Lock: "pass_required"}
	}); r.Status != http.StatusConflict || r.Error() != "machine_locked" {
		t.Fatalf("with Lock on: %d %s", r.Status, r.Body)
	}
	// The owner's browser proves the share, and the machine lists it before the second confirm.
	it := item(sv)
	it.Grantee = wire.ShareGrantee{Kind: "user", Sub: w.bobID}
	it.NotAfter = time.Now().Add(time.Hour).UnixMilli()
	if g := w.snap(it); len(g) != 0 {
		t.Fatalf("a share just proven was revoked: %v", g)
	}
	if r := confirm(func(req *wire.OperationRequestMsg) *wire.OperationResult { return succeeded(grantDoc(t, req)) }); r.Status != http.StatusOK {
		t.Fatalf("given after: %d %s", r.Status, r.Body)
	}
}

// Where an app's page could use a passkey made for the dashboard, there is no Lock.
func TestNoLockWhereFramesAreBelowTheDashboard(t *testing.T) {
	parallel(t)
	w := setup(t, func(s *cptest.Setup) {
		s.Config.LockEnabled = true
		s.Config.OriginSuffix = "u.app.lem.test"
	})
	if r := w.b.Do(http.MethodPost, "/v1/locks", lockBody(t, w.m.ID, "l-1", 0)); r.Status != http.StatusNotFound || r.Error() != "not_found" {
		t.Errorf("%d %s", r.Status, r.Body)
	}
	if me := cptest.Body[wire.MeResponse](t, w.b.Do(http.MethodGet, "/v1/me", nil), "me.response"); me.Lock {
		t.Error("the dashboard is told it may use Lock")
	}
}

// Lock's requests have an allowance of their own, so that turning it on over many machines neither
// waits for the general one nor uses it up.
func TestLockHasItsOwnAllowance(t *testing.T) {
	parallel(t)
	w := setup(t)
	// Not connected: a request within its allowance is unavailable, and holds no route.
	off := cptest.EnrollMachine(t, w.b, w.h.NewEngine("192.0.2.13"))
	n := 0
	send := func(b *cptest.Browser, kind string) string {
		t.Helper()
		n++
		key, path := fmt.Sprintf("k-%d", n), "/v1/operations"
		body := cptest.OpBody(off.ID, key)
		switch strings.TrimPrefix(kind, "lock ") {
		case "read":
			path, body = "/v1/locks", lockBody(t, off.ID, key, 0)
		case "secret":
			path, body = "/v1/secrets", cptest.SecretBody(off.ID, key)
		}
		if kind == "lock secret" || kind == "lock operation" {
			body["lock"] = "AA"
		}
		return b.Do(http.MethodPost, path, body).Error()
	}
	lock, general := []string{"lock read", "lock secret", "lock operation"}, []string{"secret", "operation"}
	refused := func(when, want string, kinds []string) {
		t.Helper()
		for _, k := range kinds {
			if got := send(w.b, k); got != want {
				t.Fatalf("%s: a %s is answered %q, want %q", when, k, got, want)
			}
		}
	}

	anon := w.h.NewBrowser()
	for range 100 {
		for _, k := range lock {
			if got := send(anon, k); got != "unauthenticated" {
				t.Fatalf("signed out: a %s is answered %q", k, got)
			}
		}
	}
	for i := range 60 {
		refused(fmt.Sprintf("general request %d", i+1), "unavailable", general[i%2:i%2+1])
	}
	refused("past the general limit", "rate_limited", general)
	for i := range 300 {
		refused(fmt.Sprintf("Lock's request %d", i+1), "unavailable", lock[i%3:i%3+1])
	}
	refused("past Lock's limit", "rate_limited", lock)
	bob := w.h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	bobs := cptest.EnrollMachine(t, bob, w.h.NewEngine("192.0.2.14"))
	if r := bob.Do(http.MethodPost, "/v1/locks", lockBody(t, bobs.ID, "b-1", 0)); r.Error() != "unavailable" {
		t.Fatalf("another user's request: %d %s", r.Status, r.Body)
	}
}
