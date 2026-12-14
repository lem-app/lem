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
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// A result that arrives while the requesting session has no socket open
// is not kept. The page recovers it by resending the same document under
// the same key: these tests pin what that needs from
// the control plane.

const opTarget = `,"target":{"kind":"terminal","id":"` + trm + `"},"args":{}}`

func stopDoc(key string) []byte {
	return []byte(`{"key":"` + key + `","kind":"terminal.stop"` + opTarget)
}

// post sends doc as b and returns the operation.request the engine got.
func post(t *testing.T, w *world, b *cptest.Browser, doc []byte) *wire.OperationRequestMsg {
	t.Helper()
	r := b.Do(http.MethodPost, "/v1/operations", map[string]string{"machine_id": w.m.ID, "request": protocol.EncodeBase64URL(doc)})
	if r.Status != http.StatusAccepted {
		t.Fatalf("operations: %d %s", r.Status, r.Body)
	}
	return cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait)
}

func engineResult(w *world, req *wire.OperationRequestMsg, key, state string) {
	w.ctl.Send(&wire.OperationResult{Envelope: cptest.Env(), RequestID: req.ID, Key: key,
		OpID: "op_01JDX5Q0Z8K3M4N5P6R7S8T9A0", State: state, Target: &wire.Ref{Kind: "terminal", ID: trm}})
}

// closeSignal closes s and waits until the hub has stopped serving it.
func closeSignal(t *testing.T, w *world, s *cptest.Socket) {
	t.Helper()
	before := w.h.Core.Hub.LiveSockets()
	s.Close()
	eventually(t, "the socket gone", func() bool { return w.h.Core.Hub.LiveSockets() < before })
}

// The browser's socket drops between the request and the final result,
// which goes nowhere. The page reconnects and resends: the engine gets the
// same bytes under a fresh permit, and its answer reaches the new socket.
func TestResendAfterSignalingReconnect(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	doc := stopDoc("op-r")
	first := post(t, w, w.b, doc)
	engineResult(w, first, "op-r", "running")
	cptest.Expect[wire.BrowserOperationResult](t, sig, wait)
	closeSignal(t, w, sig)
	engineResult(w, first, "op-r", "succeeded") // lost: no socket open
	// The hub has taken the lost result (a final result ends its route)
	// before the new socket opens; otherwise it could still land there.
	eventually(t, "the lost result taken", func() bool { return w.h.Core.Hub.OpRoutes() == 0 })

	again := w.b.Signal()
	again.Quiet(200 * time.Millisecond) // the CP replays nothing
	resend := post(t, w, w.b, doc)
	raw, _ := protocol.DecodeBase64URL(resend.Request)
	if !bytes.Equal(raw, doc) || resend.ID == first.ID {
		t.Fatalf("resend %+v of %+v", resend, first)
	}
	if jti(t, resend.Permit) == jti(t, first.Permit) {
		t.Fatal("the resend reused the spent permit")
	}
	engineResult(w, resend, "op-r", "succeeded") // the engine, from its log
	if r := cptest.Expect[wire.BrowserOperationResult](t, again, wait); r.Key != "op-r" || r.State != "succeeded" ||
		r.Target == nil || r.Target.ID != trm {
		t.Fatalf("result %+v", r)
	}
}

// A socket the page sees open hears what is routed to its session from
// then on: the page sends its operations once the socket opens, and the
// control plane keeps no result. The hub registers the socket before the
// upgrade answers, so a handler slow to start serving it loses nothing.
func TestOpenSocketHearsResultsAtOnce(t *testing.T) {
	parallel(t)
	w := setup(t)
	w.h.Core.Hub.SlowUpgrades(500 * time.Millisecond)
	sig := w.b.Signal()
	req := post(t, w, w.b, stopDoc("op-o"))
	engineResult(w, req, "op-o", "succeeded")
	if r := cptest.Expect[wire.BrowserOperationResult](t, sig, wait); r.Key != "op-o" || r.State != "succeeded" {
		t.Fatalf("result %+v", r)
	}
}

// A resend while the operation still runs is answered "running"; the
// first request's final result then reaches the new socket, and ends the
// resend's route with it, so nothing more is relayed for the key.
func TestResendWhileRunning(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	doc := stopDoc("op-w")
	first := post(t, w, w.b, doc)
	closeSignal(t, w, sig)
	again := w.b.Signal()
	resend := post(t, w, w.b, doc)
	engineResult(w, resend, "op-w", "running")
	if r := cptest.Expect[wire.BrowserOperationResult](t, again, wait); r.State != "running" {
		t.Fatalf("result %+v", r)
	}
	engineResult(w, first, "op-w", "succeeded")
	if r := cptest.Expect[wire.BrowserOperationResult](t, again, wait); r.Key != "op-w" || r.State != "succeeded" {
		t.Fatalf("result %+v", r)
	}
	engineResult(w, resend, "op-w", "succeeded")
	again.Quiet(300 * time.Millisecond)
}

// Isolation: another account cannot resend someone's document (the
// uniform not_found, and nothing reaches the host), and neither it nor
// another session of the same account hears the results of a resend.
func TestResendIsolation(t *testing.T) {
	parallel(t)
	w := setup(t)
	other := w.h.NewBrowser()
	other.Login("idp", cptest.Alice.Subject)
	osig := other.Signal()
	bob := w.h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	bsig := bob.Signal()
	missing := bob.Connections("m_01NOSUCHMACHINE0000000000", trm, "auto")

	sig := w.b.Signal()
	doc := stopDoc("op-i")
	first := post(t, w, w.b, doc)
	r := bob.Do(http.MethodPost, "/v1/operations", map[string]string{"machine_id": w.m.ID, "request": protocol.EncodeBase64URL(doc)})
	if r.Status != http.StatusNotFound || !bytes.Equal(r.Body, missing.Body) {
		t.Fatalf("another account's resend: %d %s", r.Status, r.Body)
	}
	w.ctl.Quiet(200 * time.Millisecond)

	closeSignal(t, w, sig)
	again := w.b.Signal()
	resend := post(t, w, w.b, doc)
	engineResult(w, resend, "op-i", "succeeded")
	engineResult(w, first, "op-i", "succeeded")
	if r := cptest.Expect[wire.BrowserOperationResult](t, again, wait); r.Key != "op-i" {
		t.Fatalf("result %+v", r)
	}
	again.Quiet(200 * time.Millisecond) // the first request's route ended with the resend's result
	osig.Quiet(100 * time.Millisecond)
	bsig.Quiet(10 * time.Millisecond)
}

// The bound: a session holds at most OpsPerSession routes. With no resend
// among them the oldest goes (it might never get a final result: the engine
// drops results produced with no control session up), and its permit is
// revoked on the host, since sign-out would no longer find it. Another
// session's routes are not touched.
func TestOperationRoutesPerSessionAreBounded(t *testing.T) {
	parallel(t)
	w := setup(t)
	other := w.h.NewBrowser()
	other.Login("idp", cptest.Alice.Subject)
	osig := other.Signal()
	theirs := post(t, w, other, stopDoc("theirs"))

	sig := w.b.Signal()
	reqs := make([]*wire.OperationRequestMsg, live.OpsPerSession+1)
	for i := range reqs {
		reqs[i] = post(t, w, w.b, stopDoc(fmt.Sprintf("op-%d", i)))
	}
	revokes(t, w.ctl, jti(t, reqs[0].Permit))
	engineResult(w, reqs[0], "op-0", "succeeded")
	sig.Quiet(300 * time.Millisecond) // the oldest route was dropped
	for _, i := range []int{1, live.OpsPerSession} {
		key := fmt.Sprintf("op-%d", i)
		engineResult(w, reqs[i], key, "succeeded")
		if r := cptest.Expect[wire.BrowserOperationResult](t, sig, wait); r.Key != key {
			t.Fatalf("result %+v, want %s", r, key)
		}
	}
	engineResult(w, theirs, "theirs", "succeeded")
	if r := cptest.Expect[wire.BrowserOperationResult](t, osig, wait); r.Key != "theirs" {
		t.Fatalf("result %+v", r)
	}
}

// Past the cap a resend's route goes before any first route: the engine
// pushes an operation's final result to its first request's route.
func TestRouteCapKeepsTheFirstRoute(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	first := post(t, w, w.b, stopDoc("op-long"))
	resend := post(t, w, w.b, stopDoc("op-long"))
	engineResult(w, resend, "op-long", "running") // answered from the log
	cptest.Expect[wire.BrowserOperationResult](t, sig, wait)
	for i := 0; i < live.OpsPerSession-1; i++ {
		post(t, w, w.b, stopDoc(fmt.Sprintf("op-%d", i)))
	}
	revokes(t, w.ctl, jti(t, resend.Permit))
	engineResult(w, first, "op-long", "succeeded")
	if r := cptest.Expect[wire.BrowserOperationResult](t, sig, wait); r.Key != "op-long" || r.State != "succeeded" {
		t.Fatalf("result %+v", r)
	}
}

// With every slot busy the engine refuses a resend before it
// reads the key. That refusal speaks for the resend only: it is not
// relayed, and the first request's route still carries the outcome.
func TestKeylessRefusalOfAResendIsNotTheOutcome(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	first := post(t, w, w.b, stopDoc("op-k"))
	engineResult(w, first, "op-k", "running")
	cptest.Expect[wire.BrowserOperationResult](t, sig, wait)
	resend := post(t, w, w.b, stopDoc("op-k"))
	w.ctl.Send(&wire.OperationResult{Envelope: cptest.Env(), RequestID: resend.ID, State: "failed",
		Error: &wire.OpError{Code: "busy", Message: "busy", Retryable: true}})
	sig.Quiet(300 * time.Millisecond)
	engineResult(w, first, "op-k", "succeeded")
	if r := cptest.Expect[wire.BrowserOperationResult](t, sig, wait); r.Key != "op-k" || r.State != "succeeded" {
		t.Fatalf("result %+v", r)
	}
}

// ... while a key-less refusal of a lone request is its outcome, relayed
// under the key the CP returned.
func TestKeylessRefusalOfALoneRequestIsRelayed(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	req := post(t, w, w.b, stopDoc("op-l"))
	w.ctl.Send(&wire.OperationResult{Envelope: cptest.Env(), RequestID: req.ID, State: "failed",
		Error: &wire.OpError{Code: "busy", Message: "busy", Retryable: true}})
	if r := cptest.Expect[wire.BrowserOperationResult](t, sig, wait); r.Key != "op-l" || r.Error == nil || r.Error.Code != "busy" {
		t.Fatalf("result %+v", r)
	}
}

// A request that could not be queued for the engine leaves no route, and
// drops none of the session's others to make room for itself.
func TestUnsentRequestLeavesNoRoute(t *testing.T) {
	parallel(t)
	w := setup(t)
	for i := 0; i < live.OpsPerSession; i++ {
		post(t, w, w.b, stopDoc(fmt.Sprintf("op-%d", i)))
	}
	w.h.Core.Hub.FailOpSends()
	r := w.b.Do(http.MethodPost, "/v1/operations", map[string]string{"machine_id": w.m.ID, "request": protocol.EncodeBase64URL(stopDoc("op-u"))})
	if r.Error() != "unavailable" {
		t.Fatalf("operations: %d %s", r.Status, r.Body)
	}
	if n := w.h.Core.Hub.OpRoutes(); n != live.OpsPerSession {
		t.Fatalf("%d routes, want %d", n, live.OpsPerSession)
	}
}
