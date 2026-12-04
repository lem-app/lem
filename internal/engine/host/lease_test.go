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

package host

import (
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// barrier returns once the engine has dispatched every control message sent
// before it: an operation.request with a junk permit is answered in order.
func (h *harness) barrier() {
	h.t.Helper()
	e := env()
	h.session().send(&wire.OperationRequestMsg{Envelope: e, Request: "AA", Permit: "a.b.c"})
	h.expect(func(v any) bool {
		m, ok := v.(*wire.OperationResult)
		return ok && m.RequestID == e.ID
	}, "barrier")
}

// N-13 (lease half): the lease is 300 s on the monotonic clock, renewed by
// lease.extend, and the connection closes when it ends.
func TestLeaseEndsAt300sAndExtends(t *testing.T) {
	h := newHarness(t, harnessOpts{fakeClock: true})
	b := h.establish(browserOpts{res: trmA})
	h.clock.Advance(298 * time.Second)
	if _, reset := b.open(1, terminalSYN(trmA)); reset != nil {
		t.Fatalf("refused inside the lease: %+v", reset)
	}
	h.clock.Advance(3 * time.Second)
	if c := h.expectClosed(b.cid); c.Reason != "lease" {
		t.Fatalf("closed: %+v", c)
	}

	b2 := h.establish(browserOpts{res: trmA})
	h.clock.Advance(200 * time.Second)
	h.session().send(&wire.LeaseExtend{Envelope: env(), CID: b2.cid})
	h.barrier()
	h.clock.Advance(200 * time.Second) // 400 s after the request, 200 s after the extend
	if _, reset := b2.open(1, terminalSYN(trmA)); reset != nil {
		t.Fatalf("refused inside the extended lease: %+v", reset)
	}
	if slices.Contains(h.sent(b2.cid), "closed:lease") {
		t.Fatal("closed despite lease.extend")
	}
	h.clock.Advance(101 * time.Second)
	if c := h.expectClosed(b2.cid); c.Reason != "lease" {
		t.Fatalf("closed: %+v", c)
	}
}

// N-29 and C3: a connection not established within 30 s closes at the
// deadline, and an answer after that is never applied.
func TestHandshakeDeadline(t *testing.T) {
	h := newHarness(t, harnessOpts{fakeClock: true})
	b := h.newBrowser(browserOpts{res: trmA, noAnswer: true})
	offer := h.expect(func(v any) bool { m, ok := v.(*wire.ConnectionOffer); return ok && m.CID == b.cid }, "offer").(*wire.ConnectionOffer)
	h.clock.Advance(protocol.HandshakeDeadline + time.Second)
	if e := h.expectConnError(b.cid); e.Reason != "lease" {
		t.Fatalf("%+v", e)
	}
	b.answer(offer.SDP) // the late answer
	h.barrier()
	if h.srds.Load() != 0 || slices.Contains(h.sent(b.cid), "established") {
		t.Fatal("a late answer was applied")
	}
}

// N-27 (handshake half): a revoke between request and answer means the
// connection is never established, and the answer never reaches
// SetRemoteDescription.
func TestRevocationMidHandshake(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	b := h.newBrowser(browserOpts{res: trmA, noAnswer: true})
	offer := h.expect(func(v any) bool { m, ok := v.(*wire.ConnectionOffer); return ok && m.CID == b.cid }, "offer").(*wire.ConnectionOffer)
	h.session().send(&wire.PolicyRevoke{Envelope: env(), Epoch: 0, PermitIDs: []string{b.jti}})
	if e := h.expectConnError(b.cid); e.Reason != "revoked" {
		t.Fatalf("%+v", e)
	}
	b.answer(offer.SDP)
	h.barrier()
	if h.srds.Load() != 0 || slices.Contains(h.sent(b.cid), "established") {
		t.Fatal("a revoked handshake went on")
	}
}

// N-27 and ADR-0004 T31: revocation closes a live connection within
// seconds, and after an engine restart the same permit is still refused
// (the revoked list is persisted; the replay cache is not).
func TestRevocationMidSessionSurvivesRestart(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	b := h.establish(browserOpts{res: trmA})
	h.session().send(&wire.PolicyRevoke{Envelope: env(), Epoch: 0, PermitIDs: []string{b.jti}})
	if c := h.expectClosed(b.cid); c.Reason != "revoked" {
		t.Fatalf("%+v", c)
	}
	h.restart()
	h.request(b.cid, b.permit, "", nil)
	if e := h.expectConnError(b.cid); e.Reason != "revoked" {
		t.Fatalf("after restart: %+v", e)
	}
}

// An epoch raise ends every grant minted below it, live or new.
func TestEpochRaiseClosesEveryConnection(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	b1 := h.establish(browserOpts{res: trmA})
	b2 := h.establish(browserOpts{res: appA})
	h.session().send(&wire.PolicyRevoke{Envelope: env(), Epoch: 1, PermitIDs: []string{}})
	for _, b := range []*browser{b1, b2} {
		if c := h.expectClosed(b.cid); c.Reason != "revoked" {
			t.Fatalf("%+v", c)
		}
	}
	b3 := h.newBrowser(browserOpts{res: trmA}) // the fake CP still mints pev 0
	if e := h.expectConnError(b3.cid); e.Reason != "epoch" {
		t.Fatalf("%+v", e)
	}
}

// N-27 (CP outage half): a lost control channel does not end a connection;
// with no lease.extend it ends at 300 s.
func TestControlChannelCutConnectionRunsToLeaseEnd(t *testing.T) {
	h := newHarness(t, harnessOpts{fakeClock: true})
	b := h.establish(browserOpts{res: trmA})
	h.session().close(4000)
	h.nextSession()
	// The fake CP hands the session over once hello_ack is written, before
	// the engine has read it and started serving; what the engine sends
	// before that is dropped by design (no control session is up). The
	// barrier is answered from the serving session, so connection.closed
	// below has a session to go out on.
	h.barrier()
	if _, reset := b.open(1, terminalSYN(trmA)); reset != nil {
		t.Fatalf("connection lost with the control channel: %+v", reset)
	}
	h.clock.Advance(protocol.LeaseDuration + time.Second)
	if c := h.expectClosed(b.cid); c.Reason != "lease" {
		t.Fatalf("%+v", c)
	}
}

// N-13: permit times are CP time anchored at hello_ack on the monotonic
// clock. A host wall clock 10 minutes off either way, or stepped by an
// hour after authentication, changes nothing, and needs no new session.
func TestN13HostClockDoesNotAffectPermits(t *testing.T) {
	for _, off := range []time.Duration{10 * time.Minute, -10 * time.Minute} {
		h := newHarness(t, harnessOpts{wall: func() time.Time { return time.Now().Add(off) }})
		h.establish(browserOpts{res: trmA})
		h.cp.mu.Lock()
		skew := h.cp.skews[0]
		h.cp.mu.Unlock()
		if d := skew - off; d < -5*time.Second || d > 5*time.Second {
			t.Fatalf("the CP saw skew %v for a host %v off", skew, off)
		}
	}
	var step atomic.Int64
	h := newHarness(t, harnessOpts{wall: func() time.Time { return time.Now().Add(time.Duration(step.Load())) }})
	step.Store(int64(time.Hour))
	h.establish(browserOpts{res: trmA})
	if n := h.cp.dials.Load(); n != 1 {
		t.Fatalf("%d control sessions, want 1", n)
	}
}

// §7.3 regression: a re-anchor more than 30 s backwards is reported with
// engine.notice{cp_clock_regression}, and fresh permits on the corrected
// clock are accepted.
func TestCPClockRegressionIsReportedAndFreshPermitsWork(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	h.establish(browserOpts{res: trmA})
	h.cp.mu.Lock()
	h.cp.serverSkew = -10 * time.Minute
	h.cp.mu.Unlock()
	h.session().close(4000)
	h.nextSession()
	n := h.expect(func(v any) bool { _, ok := v.(*wire.EngineNotice); return ok }, "engine.notice").(*wire.EngineNotice)
	if n.Code != "cp_clock_regression" || n.Value < uint64((9*time.Minute).Milliseconds()) {
		t.Fatalf("%+v", n)
	}
	h.establish(browserOpts{res: trmA})
}
