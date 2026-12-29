// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package server_test

import (
	"crypto/ecdh"
	"crypto/rand"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func withLock(s *cptest.Setup) { s.Config.LockEnabled = true }

// Off, the page's first question is answered with the bytes of a deployment that knows no Lock; on,
// with one member more.
func TestLockIsOfferedOnlyWhereTurnedOn(t *testing.T) {
	for name, tc := range map[string]struct {
		opts   []func(*cptest.Setup)
		member string
	}{
		"off by default":      {nil, ""},
		"on":                  {[]func(*cptest.Setup){withLock}, `"lock":true,`},
		"on, frames below it": {[]func(*cptest.Setup){withLock, func(s *cptest.Setup) { s.Config.OriginSuffix = "u.app.lem.test" }}, ""},
	} {
		t.Run(name, func(t *testing.T) {
			b, _, _ := signedIn(t, cptest.New(t, tc.opts...), "idp", cptest.Alice.Subject)
			r := b.Do(http.MethodGet, "/v1/me", nil)
			me := cptest.Body[wire.MeResponse](t, r, "me.response")
			want := fmt.Sprintf(`{"user":{"id":%q,"issuer":%q,"email":%q,"name":%q},"tenant":{"id":%q,"name":%q},`+
				`"step_up_fresh":true,"cp_origin":%q,"session_id":%q,%s"agent_view":true,"panes":true,"screen_half":%q}`, me.User.ID, me.User.Issuer, me.User.Email,
				me.User.Name, me.Tenant.ID, me.Tenant.Name, cptest.Origin, me.SessionID, tc.member, me.ScreenHalf)
			if got := strings.TrimSpace(string(r.Body)); got != want {
				t.Fatalf("GET /v1/me\n got %s\nwant %s", got, want)
			}
		})
	}
}

// The switch says whether Lock is offered, never that a lock is over. An account that has one goes on
// with it where the switch is off: its documents, what its browser shows the machine, the machine's
// refusals, and the Changes that turn Lock off.
func TestALockGoesOnWhereLockIsNotOffered(t *testing.T) {
	const wait = 5 * time.Second
	h := cptest.New(t, cptest.WithFastTiming)
	a := wsSignedIn(t, h, cptest.Alice.Subject)
	if me := cptest.Body[wire.MeResponse](t, a.Do(http.MethodGet, "/v1/me", nil), "me.response"); me.Lock {
		t.Fatal("Lock is offered")
	}
	m := cptest.EnrollMachine(t, a.Browser, h.NewEngine("192.0.2.10"))
	ctl := m.Connect(t, h)
	if m.Negotiated != wire.VersionLock {
		t.Fatalf("a machine that speaks Lock is spoken to at %d", m.Negotiated)
	}
	m.Snapshot(t, ctl, 1, cptest.Terminal(wsTerm))

	mustPutSealed(t, a, sealedOf(0, 1, "names 1"), sealedOf(0, 1, "layout 1"), wrapSet(1, m.ID))
	wantSealed(t, a, sealedOf(1, 1, "names 1"), sealedOf(1, 1, "layout 1"), wrapSet(1, m.ID))
	mustPutSealed(t, a, sealedOf(1, 2, "names 2"), sealedOf(1, 2, "layout 2"), wrapSet(2, m.ID))
	wantSealed(t, a, sealedOf(2, 2, "names 2"), sealedOf(2, 2, "layout 2"), wrapSet(2, m.ID), 1)
	if r := a.Do(http.MethodGet, sealedPath+"/replaced/1", nil); r.Status != http.StatusOK {
		t.Fatalf("replaced: %d %s", r.Status, r.Body)
	}
	if r := a.Do(http.MethodPost, sealedPath+"/replaced/1/discard", nil); r.Status != http.StatusNoContent {
		t.Fatalf("discard: %d %s", r.Status, r.Body)
	}

	sig := a.Signal()
	k, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	// Changes handed to the machine, one that turns Lock off among them for all the control plane knows.
	ask := protocol.EncodeBase64URL(protocol.LockRequest{EPK: k.PublicKey().Bytes(), Take: make([]byte, 4096)}.Encode())
	if r := a.Do(http.MethodPost, "/v1/locks", map[string]any{"machine_id": m.ID, "key": "l-1", "request": ask}); r.Status != http.StatusAccepted {
		t.Fatalf("locks: %d %s", r.Status, r.Body)
	}
	req := cptest.Expect[wire.LockRequestMsg](t, ctl, wait)
	if req.Request != ask {
		t.Fatal("the machine was asked something else")
	}
	report := &wire.LockResult{Envelope: cptest.Env(), RequestID: req.ID, Sealed: cptest.RandomB64(200), Sig: cptest.RandomB64(64)}
	ctl.Send(report)
	if got := cptest.Expect[wire.BrowserLockResult](t, sig, wait); got.Key != "l-1" || got.Sealed != report.Sealed || got.Sig != report.Sig {
		t.Fatalf("the machine's answer came as %+v", got)
	}

	const shown = "AA"
	op := cptest.OpBody(m.ID, "op-1")
	op["lock"] = shown
	a.Do(http.MethodPost, "/v1/operations", op)
	o := cptest.Expect[wire.OperationRequestMsg](t, ctl, wait)
	ctl.Send(&wire.OperationResult{Envelope: cptest.Env(), RequestID: o.ID, State: "failed",
		Error: &wire.OpError{Code: "not_found", Message: "not found"}, Reason: "principal", Lock: "pass_required"})
	if r := cptest.Expect[wire.BrowserOperationResult](t, sig, wait); o.Lock != shown || r.Lock != "pass_required" {
		t.Fatalf("an operation: shown %q, answered %+v", o.Lock, r)
	}
	secret := cptest.SecretBody(m.ID, "s-1")
	secret["lock"] = shown
	a.Do(http.MethodPost, "/v1/secrets", secret)
	s := cptest.Expect[wire.SecretRequestMsg](t, ctl, wait)
	ctl.Send(&wire.SecretResult{Envelope: cptest.Env(), RequestID: s.ID, Reason: "principal", Lock: "pass_required"})
	if r := cptest.Expect[wire.BrowserSecretResult](t, sig, wait); s.Lock != shown || r.Lock != "pass_required" {
		t.Fatalf("a secret: shown %q, answered %+v", s.Lock, r)
	}

	r := a.Connections(m.ID, wsTerm, "auto")
	if r.Status != http.StatusCreated {
		t.Fatalf("connections: %d %s", r.Status, r.Body)
	}
	cid := cptest.Body[wire.ConnectionCreateResponse](t, r, "connection.create.response").CID
	sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cid})
	cptest.Expect[wire.ConnectionRequest](t, ctl, wait)
	answer := cptest.Answer(cid)
	answer.Lock = shown
	sig.Send(answer)
	if got := cptest.Expect[wire.ConnectionAnswer](t, ctl, wait); got.Lock != shown {
		t.Fatalf("a connection: shown %q", got.Lock)
	}
	ctl.Send(&wire.EngineConnectionError{Envelope: cptest.Env(), CID: cid, Code: "rejected", Reason: "principal", Lock: "pass_required"})
	if e := cptest.Expect[wire.BrowserConnectionError](t, sig, wait); e.Lock != "pass_required" {
		t.Fatalf("a refused connection: %+v", e)
	}
	// Nothing else reached the machine: no word of the switch.
	ctl.Quiet(300 * time.Millisecond)
}
