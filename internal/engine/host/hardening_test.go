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

// Tests of the backoff rule, of no raw control-plane text in logs or
// status, and of transport controls tested nowhere else.

import (
	"bytes"
	"errors"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

const hostile = "\x1b]0;pwned\x07\x1b[2J"

func noControl(t *testing.T, what, s string) {
	t.Helper()
	if strings.ContainsAny(s, "\x1b\x07\x9b") {
		t.Fatalf("%s carries raw control characters: %q", what, s)
	}
}

// backoffDelays closes n sessions, each after act, and returns the
// reconnect delay the engine chose after each (before jitter). Asserting on
// the chosen delays, not on dial timing, keeps the test independent of how
// long the fsynced status and enrollment writes take under load.
func backoffDelays(t *testing.T, n int, act func(h *harness, s *cpSession)) []time.Duration {
	var mu sync.Mutex
	var delays []time.Duration
	h := newHarness(t, harnessOpts{fakeClock: true, backoffMin: 10 * time.Millisecond, backoffMax: 160 * time.Millisecond,
		hooks: hooks{onBackoff: func(d time.Duration) { mu.Lock(); delays = append(delays, d); mu.Unlock() }}})
	for i := 0; i < n; i++ {
		// The session's snapshot follows the point where the engine starts
		// timing it, so a clock advance after it counts.
		h.expect(func(v any) bool { _, ok := v.(*wire.InventorySnapshot); return ok }, "snapshot")
		act(h, h.session())
		h.nextSession()
	}
	mu.Lock()
	defer mu.Unlock()
	return append([]time.Duration(nil), delays...)
}

func sameDelays(got, want []time.Duration) bool {
	if len(got) != len(want) {
		return false
	}
	for i := range got {
		if got[i] != want[i] {
			return false
		}
	}
	return true
}

// A control plane that closes right after hello_ack is backed off
// from, not redialled at the minimum forever.
func TestBackoffIsNotResetByShortSessions(t *testing.T) {
	t.Parallel()
	got := backoffDelays(t, 5, func(_ *harness, s *cpSession) { s.close(wire.CloseReauth) })
	// Without a reset the n-th reconnect waits min * 2^(n-1), capped.
	want := []time.Duration{10 * time.Millisecond, 20 * time.Millisecond, 40 * time.Millisecond, 80 * time.Millisecond, 160 * time.Millisecond}
	if !sameDelays(got, want) {
		t.Fatalf("delays %v, want %v", got, want)
	}
}

// A session that stayed up for healthySession resets the backoff.
func TestBackoffIsResetByAHealthySession(t *testing.T) {
	t.Parallel()
	got := backoffDelays(t, 5, func(h *harness, s *cpSession) {
		h.clock.Advance(healthySession + time.Second)
		s.close(wire.CloseReauth)
	})
	for _, d := range got {
		if d != 10*time.Millisecond {
			t.Fatalf("healthy sessions did not reset the backoff: %v", got)
		}
	}
	if len(got) != 5 {
		t.Fatalf("delays %v", got)
	}
}

// 4009 (a clone and its original superseding each other) and 4002
// never reset it, however long the session lived.
func TestBackoffIsNotResetBySupersedeOrProtocolCloses(t *testing.T) {
	t.Parallel()
	for _, code := range []int{wire.CloseSuperseded, wire.CloseProtocol} {
		got := backoffDelays(t, 5, func(h *harness, s *cpSession) {
			h.clock.Advance(healthySession + time.Second)
			s.close(code)
		})
		if got[len(got)-1] != 160*time.Millisecond {
			t.Fatalf("close %d reset the backoff: %v", code, got)
		}
	}
}

// A close reason with escape sequences reaches neither the log nor
// status.json raw.
func TestCloseReasonIsSanitisedInStatusAndLog(t *testing.T) {
	t.Parallel()
	var logs syncBuffer
	// A long backoff keeps the close in status.json: the next dial's
	// "connecting" would replace it before a busy test could read it.
	h := newHarness(t, harnessOpts{logTo: &logs, backoffMin: time.Minute, backoffMax: time.Minute})
	h.session().closeWith(wire.CloseReauth, hostile)
	waitUntil(t, "a close reported in status.json", func() bool {
		s, err := h.dir.LoadStatus()
		return err == nil && strings.Contains(s.LastError, "4000")
	})
	s, _ := h.dir.LoadStatus()
	noControl(t, "status.json last_error", s.LastError)
	raw, _ := os.ReadFile(h.dir.Path() + "/" + devstate.StatusFile)
	noControl(t, "status.json", string(raw))
	waitUntil(t, "the close logged", func() bool { return strings.Contains(logs.String(), "4000") })
	noControl(t, "the engine log", logs.String())
}

// A permit header member name (read before the signature check) and a
// SYN's resource ID (from the peer) are logged sanitised.
func TestPermitAndSYNTextIsSanitisedInLogs(t *testing.T) {
	t.Parallel()
	var logs syncBuffer
	h := newHarness(t, harnessOpts{logTo: &logs})
	header := protocol.EncodeBase64URL([]byte(`{"alg":"EdDSA","typ":"lem-conn+jwt","kid":"k1","` + "\\u001b]0;pwned\\u0007\\u001b[2J" + `":1}`))
	cid := rand16()
	h.request(cid, header+".e30.AAAA", "", nil)
	h.expectConnError(cid)
	b := h.establish(browserOpts{res: trmA})
	if _, reset := b.open(1, `{"type":"terminal","resource":"`+`\u001b[2J\u001b]0;x\u0007`+`","mode":"control"}`); reset == nil {
		t.Fatal("admitted")
	}
	waitUntil(t, "both logged", func() bool {
		l := logs.String()
		return strings.Contains(l, "permit refused") && strings.Contains(l, "admission:")
	})
	noControl(t, "the engine log", logs.String())
}

// disconnect{4010} followed by an ordinary close is still a
// revocation, and it is durable: the engine will not start again.
func TestDisconnect4010ThenPlainCloseIsARevocation(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{noSession: true, cp: func(cp *fakeCP) {
		cp.authClose, cp.authDisconnect = 1000, wire.CloseRevoked
	}})
	waitUntil(t, "status revoked", func() bool {
		s, err := h.dir.LoadStatus()
		return err == nil && s.Control == devstate.ControlRevoked
	})
	h.stop()
	if n := h.cp.dials.Load(); n != 1 {
		t.Fatalf("%d dials", n)
	}
	enr, _ := h.dir.LoadEnrollment()
	if _, err := New(Config{Dir: h.dir, Key: h.key, Enrollment: enr, Policy: h.res.store, Resources: h.res}); !errors.Is(err, ErrRevoked) {
		t.Fatalf("a revoked machine started again: %v", err)
	}
}

// A revoke that cannot be persisted closes every connection.
func TestUnpersistableRevokeClosesEverything(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{})
	b1 := h.establish(browserOpts{res: trmA})
	b2 := h.establish(browserOpts{res: appA})
	if err := os.Chmod(h.dir.Path(), 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(h.dir.Path(), 0o700) })
	h.session().send(&wire.PolicyRevoke{Envelope: env(), Epoch: 0, PermitIDs: []string{rand16()}}) // neither connection's
	for _, b := range []*browser{b1, b2} {
		if c := h.expectClosed(b.cid); c.Reason != "revoked" {
			t.Fatalf("%+v", c)
		}
	}
}

// A revocation persisted after verification still stops the
// operation. The re-read itself is the resource side's (AdmitOp;
// internal/engine/resources); here the transport must hand the operation
// over only after verification and relay the refusal, with no running
// state and no key-less success.
func TestOperationRereadsPolicyBeforeRunning(t *testing.T) {
	t.Parallel()
	var store atomic.Pointer[state.Store]
	h := newHarness(t, harnessOpts{hooks: hooks{beforeOpPolicyCheck: func(g protocol.Grant) {
		if err := store.Load().Revoke(0, []string{g.PermitID}, time.Now()); err != nil {
			t.Error(err)
		}
	}}})
	store.Store(h.res.store)
	permit := h.cp.opPermit(t, []byte(createDoc), "key-1", protocol.ActTerminalCreate, testMachine, nil)
	r := h.results(h.operation(createDoc, permit), 1)[0]
	if r.State != "failed" || r.Error == nil || r.Error.Code != "not_found" {
		t.Fatalf("%+v", r)
	}
}

// The offer is the first message for a cid, even when candidates
// are gathered before it leaves.
func TestOfferIsTheFirstMessageForItsCID(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{hooks: hooks{beforeOffer: func() { time.Sleep(300 * time.Millisecond) }}})
	b := h.establish(browserOpts{res: trmA})
	if got := h.sent(b.cid); len(got) < 2 || got[0] != "offer" || got[1] != "ice" {
		t.Fatalf("messages for the cid: %v", got)
	}
}

// The selected pair is checked; a connection that must be relayed
// but is not closes before it is established.
func TestSelectedPairMustBeRelayedWhenRequired(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{hooks: hooks{requireRelayPair: true}})
	b := h.newBrowser(browserOpts{res: trmA})
	if end := h.waitClosed(b.cid); end != "error:lease" {
		t.Fatalf("ended with %s; sent %v", end, h.sent(b.cid))
	}
	if h.srds.Load() != 1 {
		t.Fatal("the answer should have been applied: the failure must come from the pair check")
	}
}

func TestConnectionCap(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{hooks: hooks{maxConns: 2}})
	var bs []*browser
	for i := 0; i < 3; i++ {
		bs = append(bs, h.newBrowser(browserOpts{res: trmA, noAnswer: true}))
	}
	if e := h.expectConnError(bs[2].cid); e.Reason != "lease" {
		t.Fatalf("%+v", e)
	}
	// The first two make their PeerConnections on their own goroutines,
	// which the third's refusal can come before.
	waitFor(t, func() bool { return h.pcs.Load() >= 2 }, "the first two PeerConnections")
	if n := h.pcs.Load(); n != 2 {
		t.Fatalf("%d PeerConnections, want 2", n)
	}
}

// An offer that does not carry the certificate the permit was
// bound to is never sent.
func TestOfferMustCarryTheBoundCertificate(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{hooks: hooks{bindOtherFingerprint: true}})
	b := h.newBrowser(browserOpts{res: trmA})
	if e := h.expectConnError(b.cid); e.Reason != "lease" {
		t.Fatalf("%+v", e)
	}
	for _, m := range h.sent(b.cid) {
		if m == "offer" {
			t.Fatal("the offer was sent")
		}
	}
}

// Operations in flight are bounded; one over the bound is refused
// busy, retryably.
func TestOperationsAreBounded(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{hooks: hooks{maxOperations: 1}})
	h.res.mu.Lock()
	h.res.block = make(chan struct{})
	h.res.mu.Unlock()
	p1 := h.cp.opPermit(t, []byte(createDoc), "key-1", protocol.ActTerminalCreate, testMachine, nil)
	h.operation(createDoc, p1)
	waitUntil(t, "the first operation holds the slot", func() bool {
		h.res.mu.Lock()
		defer h.res.mu.Unlock()
		return len(h.res.ops) == 1
	})
	p2 := h.cp.opPermit(t, []byte(createDoc), "key-1", protocol.ActTerminalCreate, testMachine, nil)
	r := h.results(h.operation(createDoc, p2), 1)[0]
	if r.Error == nil || r.Error.Code != "busy" || !r.Error.Retryable || r.Key != "" {
		t.Fatalf("%+v", r)
	}
	close(h.res.block)
	<-h.res.opsDone
}

// Sixteen operations run at once; the seventeenth is refused busy.
func TestSeventeenthOperationInFlightIsBusy(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{})
	h.res.mu.Lock()
	h.res.block = make(chan struct{})
	h.res.mu.Unlock()
	for i := 0; i < 16; i++ {
		h.operation(createDoc, h.cp.opPermit(t, []byte(createDoc), "key-1", protocol.ActTerminalCreate, testMachine, nil))
	}
	waitUntil(t, "16 operations running", func() bool {
		h.res.mu.Lock()
		defer h.res.mu.Unlock()
		return len(h.res.ops) == 16
	})
	p := h.cp.opPermit(t, []byte(createDoc), "key-1", protocol.ActTerminalCreate, testMachine, nil)
	r := h.results(h.operation(createDoc, p), 1)[0]
	h.res.mu.Lock()
	running := len(h.res.ops)
	h.res.mu.Unlock()
	if r.Error == nil || r.Error.Code != "busy" || !r.Error.Retryable || running != 16 {
		t.Fatalf("the 17th operation in flight: want a retryable busy with 16 running, got %+v with %d running", r, running)
	}
	close(h.res.block)
}
