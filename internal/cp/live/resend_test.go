// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Every request gets one sealed reply, relayed as it came to the sockets of the session that
// asked. A reply that arrives while that session has no socket open is not kept: the page
// recovers by sending the same operation again, sealed anew.

func post(t *testing.T, w *world, b *cptest.Browser, key string) *wire.OperationRequestMsg {
	t.Helper()
	r := b.Do(http.MethodPost, "/v1/operations", cptest.OpBody(w.m.ID, key))
	if r.Status != http.StatusAccepted {
		t.Fatalf("operations: %d %s", r.Status, r.Body)
	}
	return cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait)
}

// The engine's reply to req, and what the browser must get: the same bytes, under req's key.
func engineReply(w *world, req *wire.OperationRequestMsg) *wire.OperationResult {
	r := cptest.SealedReply(req.ID)
	w.ctl.Send(r)
	return r
}

func expectRelayed(t *testing.T, s *cptest.Socket, key string, r *wire.OperationResult) {
	t.Helper()
	got := cptest.Expect[wire.BrowserOperationResult](t, s, wait)
	if got.Key != key || got.Sealed != r.Sealed || got.Sig != r.Sig {
		t.Fatalf("relayed %q, want the reply to %q as it came", got.Key, key)
	}
}

func closeSignal(t *testing.T, w *world, s *cptest.Socket) {
	t.Helper()
	before := w.h.Core.Hub.LiveSockets()
	s.Close()
	eventually(t, "the socket gone", func() bool { return w.h.Core.Hub.LiveSockets() < before })
}

func TestResendAfterSignalingReconnect(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	first := post(t, w, w.b, "op-r")
	closeSignal(t, w, sig)
	engineReply(w, first) // lost: no socket open
	eventually(t, "the lost reply taken", func() bool { return w.h.Core.Hub.OpRoutes() == 0 })

	again := w.b.Signal()
	again.Quiet(200 * time.Millisecond) // the CP replays nothing
	resend := post(t, w, w.b, "op-r")
	if resend.ID == first.ID || resend.Request == first.Request {
		t.Fatal("the resend is the first request")
	}
	if jti(t, resend.Permit) == jti(t, first.Permit) {
		t.Fatal("the resend reused the spent permit")
	}
	expectRelayed(t, again, "op-r", engineReply(w, resend))
}

// The hub registers the socket before the upgrade answers, so a handler slow
// to start serving it loses nothing.
func TestOpenSocketHearsResultsAtOnce(t *testing.T) {
	parallel(t)
	w := setup(t)
	w.h.Core.Hub.SlowUpgrades(500 * time.Millisecond)
	sig := w.b.Signal()
	req := post(t, w, w.b, "op-o")
	expectRelayed(t, sig, "op-o", engineReply(w, req))
}

// Each request has its own reply; the browser, which sealed both, opens either.
func TestResendWhileRunning(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	first := post(t, w, w.b, "op-w")
	closeSignal(t, w, sig)
	again := w.b.Signal()
	resend := post(t, w, w.b, "op-w")
	expectRelayed(t, again, "op-w", engineReply(w, resend))
	expectRelayed(t, again, "op-w", engineReply(w, first))
	engineReply(w, resend) // a second reply to one request: none is relayed
	again.Quiet(300 * time.Millisecond)
}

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
	first := post(t, w, w.b, "op-i")
	r := bob.Do(http.MethodPost, "/v1/operations", cptest.OpBody(w.m.ID, "op-i"))
	if r.Status != http.StatusNotFound || string(r.Body) != string(missing.Body) {
		t.Fatalf("another account's request: %d %s", r.Status, r.Body)
	}
	w.ctl.Quiet(200 * time.Millisecond)

	closeSignal(t, w, sig)
	again := w.b.Signal()
	resend := post(t, w, w.b, "op-i")
	expectRelayed(t, again, "op-i", engineReply(w, resend))
	expectRelayed(t, again, "op-i", engineReply(w, first))
	osig.Quiet(100 * time.Millisecond)
	bsig.Quiet(10 * time.Millisecond)
}

// The oldest goes because it might never get a reply (the engine drops replies made with no
// control session up); its permit is revoked on the host, since sign-out would no longer find it.
func TestOperationRoutesPerSessionAreBounded(t *testing.T) {
	parallel(t)
	w := setup(t)
	other := w.h.NewBrowser()
	other.Login("idp", cptest.Alice.Subject)
	osig := other.Signal()
	theirs := post(t, w, other, "theirs")

	sig := w.b.Signal()
	reqs := make([]*wire.OperationRequestMsg, live.OpsPerSession+1)
	for i := range reqs {
		reqs[i] = post(t, w, w.b, fmt.Sprintf("op-%d", i))
	}
	revokes(t, w.ctl, jti(t, reqs[0].Permit))
	engineReply(w, reqs[0])
	sig.Quiet(300 * time.Millisecond) // the oldest route was dropped
	for _, i := range []int{1, live.OpsPerSession} {
		expectRelayed(t, sig, fmt.Sprintf("op-%d", i), engineReply(w, reqs[i]))
	}
	expectRelayed(t, osig, "theirs", engineReply(w, theirs))
}

// A reply the control plane cannot vouch for goes to no browser: one in the clear answers only the
// control plane's own request.
func TestClearReplyIsNotRelayed(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	req := post(t, w, w.b, "op-c")
	w.ctl.Send(&wire.OperationResult{Envelope: cptest.Env(), RequestID: req.ID, State: "succeeded", Key: "op-c",
		Target: &wire.Ref{Kind: "terminal", ID: trm}})
	sig.Quiet(300 * time.Millisecond)
	if n := w.h.Core.Hub.OpRoutes(); n != 0 {
		t.Fatalf("%d routes after the reply", n)
	}
}

func TestUnsentRequestLeavesNoRoute(t *testing.T) {
	parallel(t)
	w := setup(t)
	for i := 0; i < live.OpsPerSession; i++ {
		post(t, w, w.b, fmt.Sprintf("op-%d", i))
	}
	w.h.Core.Hub.FailOpSends()
	r := w.b.Do(http.MethodPost, "/v1/operations", cptest.OpBody(w.m.ID, "op-u"))
	if r.Error() != "unavailable" {
		t.Fatalf("operations: %d %s", r.Status, r.Body)
	}
	if n := w.h.Core.Hub.OpRoutes(); n != live.OpsPerSession {
		t.Fatalf("%d routes, want %d", n, live.OpsPerSession)
	}
}
