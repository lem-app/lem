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
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/tlstrust"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func waitUntil(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(waitLong)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out: %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// §7.1 step 6 and App. B: when the ack reaches the CP, the new continuity
// token is already on disk.
func TestContinuityTokenIsDurableBeforeTheAck(t *testing.T) {
	checked := make(chan bool, 8)
	h := newHarness(t, harnessOpts{noSession: true, cpDir: func(cp *fakeCP, dir *devstate.Dir) {
		cp.onAck = func(next []byte) {
			e, err := dir.LoadEnrollment()
			checked <- err == nil && bytes.Equal(e.ContinuityTokenBytes(), next)
		}
	}})
	h.nextSession()
	if ok := <-checked; !ok {
		t.Fatal("the ack arrived before the new continuity token was on disk")
	}
}

// No durable write, no ack: with the state directory unwritable the engine
// never acknowledges, the CP's cur stays valid, and once the directory is
// writable again the engine authenticates with no clone alert.
func TestNoAckWithoutADurableWrite(t *testing.T) {
	acks := make(chan struct{}, 8)
	h := newHarness(t, harnessOpts{noSession: true, cp: func(cp *fakeCP) {
		cp.onAck = func([]byte) { acks <- struct{}{} }
	}})
	h.nextSession()
	<-acks
	if err := os.Chmod(h.dir.Path(), 0o500); err != nil {
		t.Fatal(err)
	}
	h.session().close(4000)
	before := h.cp.dials.Load()
	waitUntil(t, "two more dials", func() bool { return h.cp.dials.Load() >= before+2 })
	select {
	case <-acks:
		t.Fatal("acknowledged a token it could not persist")
	default:
	}
	if err := os.Chmod(h.dir.Path(), 0o700); err != nil {
		t.Fatal(err)
	}
	h.nextSession()
	h.cp.mu.Lock()
	defer h.cp.mu.Unlock()
	if len(h.cp.alerts) != 0 {
		t.Fatalf("alerts %v", h.cp.alerts)
	}
}

// N-11 (the misfire test, engine half): the engine persisted the token, its
// ack was lost, it reconnects with the pending token: no alert.
func TestAckLostReconnectRaisesNoAlert(t *testing.T) {
	h := newHarness(t, harnessOpts{cp: func(cp *fakeCP) { cp.dropAck = true }})
	if n := h.cp.dials.Load(); n != 2 {
		t.Fatalf("%d dials, want 2", n)
	}
	h.cp.mu.Lock()
	defer h.cp.mu.Unlock()
	if len(h.cp.alerts) != 0 {
		t.Fatalf("alerts %v", h.cp.alerts)
	}
}

// N-11 (clone half): a copy of the state directory authenticates and acks
// while the original is offline; the original then returns with the
// superseded token and the CP raises its alert. The engine's part is that
// each rotation is persisted and the latest token is what it presents.
func TestCloneThenOriginalReturnRaisesAnAlert(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	h.stop()
	orig := h.dir
	clone, err := devstate.Open(filepath.Join(t.TempDir(), "clone"))
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{devstate.KeyFile, devstate.EnrollmentFile} {
		b, err := os.ReadFile(filepath.Join(orig.Path(), f))
		if err != nil {
			t.Fatal(err)
		}
		if err := clone.WriteFile(f, b); err != nil {
			t.Fatal(err)
		}
	}
	h.dir = clone
	h.start()
	h.stop()
	h.cp.mu.Lock()
	clean := len(h.cp.alerts) == 0
	h.cp.mu.Unlock()
	if !clean {
		t.Fatal("alert before the original returned")
	}
	h.dir = orig
	h.start()
	h.cp.mu.Lock()
	defer h.cp.mu.Unlock()
	if len(h.cp.alerts) != 1 || h.cp.alerts[0] != "machine.clone_or_rollback" {
		t.Fatalf("alerts %v", h.cp.alerts)
	}
}

// ADR-0004 §9: a hello_ack naming a version the engine did not offer is
// answered with 4003, and a 4003 session never resets the backoff.
func TestVersionMismatchCloses4003AndNeverResetsBackoff(t *testing.T) {
	h := newHarness(t, harnessOpts{noSession: true, backoffMin: 20 * time.Millisecond, backoffMax: 320 * time.Millisecond,
		cp: func(cp *fakeCP) { cp.helloAckProto = wire.MaxVersion + 1 }})
	waitUntil(t, "six dials", func() bool { return h.cp.dials.Load() >= 6 })
	h.cp.mu.Lock()
	codes, times := append([]int(nil), h.cp.closeCodes...), append([]time.Time(nil), h.cp.dialTimes...)
	h.cp.mu.Unlock()
	for _, c := range codes {
		if c != wire.CloseVersion {
			t.Fatalf("close codes %v", codes)
		}
	}
	if len(codes) == 0 {
		t.Fatal("no close code recorded")
	}
	if gap := times[5].Sub(times[4]); gap < 250*time.Millisecond {
		t.Fatalf("backoff did not grow: gap %v (dials at %v)", gap, times)
	}
}

// ADR-0004 §9 and the contract: anything refused (oversize, malformed,
// unknown type or member, another v, binary, a message the CP never
// sends) closes the session with disconnect{4002} and close 4002, and the
// engine reconnects.
func TestProtocolViolationsClose4002(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	bigPermit := "a." + strings.Repeat("b", 16300) + ".c"
	bigReq, _ := wire.Encode(wire.ChanControl, &wire.ConnectionRequest{Envelope: env(), CID: rand16(), Permit: "a.b.c",
		ICEServers: []wire.ICEServer{}})
	bigReq = bytes.Replace(bigReq, []byte(`"a.b.c"`), []byte(`"`+bigPermit+`"`), 1)
	cases := map[string]struct {
		typ int
		msg []byte
	}{
		"over 256 KiB":             {websocket.TextMessage, bytes.Repeat([]byte("x"), maxControlBytes+1)},
		"connection.request 17KiB": {websocket.TextMessage, append(bigReq[:len(bigReq)-1], []byte(`,"transport":"auto"}`)...)},
		"unknown type":             {websocket.TextMessage, []byte(`{"v":1,"type":"connection.steal","id":"01J00000000000000000000000"}`)},
		"unknown member":           {websocket.TextMessage, []byte(`{"v":1,"type":"lease.extend","id":"01J00000000000000000000000","cid":"` + rand16() + `","extra":1}`)},
		"other v":                  {websocket.TextMessage, []byte(`{"v":2,"type":"lease.extend","id":"01J00000000000000000000000","cid":"` + rand16() + `"}`)},
		"duplicate member":         {websocket.TextMessage, []byte(`{"v":1,"type":"lease.extend","id":"01J00000000000000000000000","cid":"` + rand16() + `","CID":"x"}`)},
		"binary":                   {websocket.BinaryMessage, []byte(`{"v":1,"type":"heartbeat","id":"01J00000000000000000000000","ts":1}`)},
		"engine-only type":         {websocket.TextMessage, mustEncode(t, &wire.Hello{Envelope: env(), EngineVersion: "x", Proto: []int{1}, MachineID: "m", StateID: rand16(), Capabilities: []wire.Capability{}})},
		"challenge mid-session":    {websocket.TextMessage, mustEncode(t, &wire.AuthChallenge{Envelope: env(), Challenge: protocol.EncodeBase64URL(rand32())})},
	}
	if len(cases["connection.request 17KiB"].msg) <= protocol.MaxConnectionRequestBytes {
		t.Fatalf("test message is only %d bytes", len(cases["connection.request 17KiB"].msg))
	}
	for name, c := range cases {
		s := h.session()
		s.sendRaw(c.typ, c.msg)
		select {
		case <-s.closed:
		case <-time.After(waitLong):
			t.Fatalf("%s: the session stayed open", name)
		}
		if code := s.code.Load(); code != wire.CloseProtocol {
			t.Fatalf("%s: close code %d", name, code)
		}
		h.expect(func(v any) bool { d, ok := v.(*wire.Disconnect); return ok && d.Code == wire.CloseProtocol }, name+": disconnect")
		h.nextSession()
	}
	if n := h.pcs.Load(); n != 0 {
		t.Fatal("a refused message created a PeerConnection")
	}
}

func mustEncode(t *testing.T, msg any) []byte {
	t.Helper()
	b, err := wire.Encode(wire.ChanControl, msg)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// N-14: a revoked machine (4010) stops retrying; Run returns ErrRevoked
// and status.json says so.
func TestRevoked4010StopsRetrying(t *testing.T) {
	h := newHarness(t, harnessOpts{noSession: true, cp: func(cp *fakeCP) { cp.authClose = wire.CloseRevoked }})
	waitUntil(t, "status revoked", func() bool {
		s, err := h.dir.LoadStatus()
		return err == nil && s.Control == devstate.ControlRevoked
	})
	time.Sleep(300 * time.Millisecond)
	if n := h.cp.dials.Load(); n != 1 {
		t.Fatalf("%d dials after 4010", n)
	}
	h.stop() // Run has returned; the revocation must still be what lem status shows
	if s, err := h.dir.LoadStatus(); err != nil || s.Control != devstate.ControlRevoked {
		t.Fatalf("status after exit: %+v %v", s, err)
	}
}

// 4001 (any authentication failure) is retried on the backoff.
func TestAuthFailure4001IsRetried(t *testing.T) {
	h := newHarness(t, harnessOpts{noSession: true, cp: func(cp *fakeCP) { cp.authClose = wire.CloseAuthFailed }})
	waitUntil(t, "three dials", func() bool { return h.cp.dials.Load() >= 3 })
}

// N-14: a control plane whose certificate is not trusted is never
// authenticated to.
func TestUntrustedControlPlaneIsRefused(t *testing.T) {
	h := newHarness(t, harnessOpts{noSession: true, cp: func(cp *fakeCP) { cp.t.Setenv(tlstrust.CAFileEnv, "") }})
	waitUntil(t, "a certificate error in status.json", func() bool {
		s, err := h.dir.LoadStatus()
		return err == nil && s.Control == devstate.ControlDisconnected && strings.Contains(s.LastError, "certificate")
	})
	time.Sleep(300 * time.Millisecond)
	if n := h.cp.dials.Load(); n != 0 {
		t.Fatalf("%d sessions with an untrusted control plane", n)
	}
}

// One-way inventory: a snapshot follows hello, and another follows a
// change at once: Changed is already debounced (the resources manager's
// 1 s), and a second debounce here put an attach 2 s from the owner's
// presence (S-18's bound).
func TestInventorySnapshots(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	first := h.expect(func(v any) bool { _, ok := v.(*wire.InventorySnapshot); return ok }, "snapshot").(*wire.InventorySnapshot)
	if first.StateID != h.res.stateID {
		t.Fatalf("%+v", first)
	}
	h.res.mu.Lock()
	h.res.seq = 7
	created := time.Now().UnixMilli()
	att := 0
	h.res.items = []wire.InventoryItem{{Ref: wire.Ref{Kind: "terminal", ID: trmA}, Label: "work", CreatedAt: created, UpdatedAt: created, State: "running", Attached: &att}}
	h.res.mu.Unlock()
	signalled := time.Now()
	h.res.changed <- struct{}{}
	next := h.expect(func(v any) bool { _, ok := v.(*wire.InventorySnapshot); return ok }, "second snapshot").(*wire.InventorySnapshot)
	if d := time.Since(signalled); d > 500*time.Millisecond {
		t.Errorf("SECURE: a change, already debounced, reached the control plane %s after it was signalled (presence, S-18)", d)
	}
	if next.Seq != 7 || len(next.Resources) != 1 {
		t.Fatalf("%+v", next)
	}
	h.session().send(&wire.InventoryAck{Envelope: env(), Seq: 7}) // changes nothing
	h.barrier()
}

// §11: only kids from the current session's anchors are accepted. A
// permit signed under the previous session's anchor is refused.
func TestKidFromPreviousSessionIsRefused(t *testing.T) {
	h := newHarness(t, harnessOpts{cp: func(cp *fakeCP) { cp.rotateAnchors = true }})
	_, der, _ := newCertificateDER()
	permit, cid, _ := h.cp.connPermit(t, protocol.CertificateFingerprint(der), trmA, nil)
	h.session().close(4000)
	h.nextSession()
	h.request(cid, permit, "", nil)
	if e := h.expectConnError(cid); e.Reason != "header" {
		t.Fatalf("%+v", e)
	}
}

func TestNewRequiresEverything(t *testing.T) {
	if _, err := New(Config{}); err == nil {
		t.Fatal("empty config accepted")
	}
}

// Run stops cleanly on cancel and records it.
func TestRunStopsOnCancel(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	h.stop()
	s, err := h.dir.LoadStatus()
	if err != nil || s.Control != devstate.ControlStopped {
		t.Fatalf("%+v %v", s, err)
	}
}

// I19: hello_ack's origin configuration, refused by the resource side
// (port 443, an upper-case suffix, ...), closes the session with 4002: no
// app stream may run with an origin rule it could not set.
func TestRefusedOriginConfigurationCloses4002(t *testing.T) {
	h := newHarness(t, harnessOpts{noSession: true, res: func(r *fakeResources) { r.originErr = errors.New("origin port 443 refused") }})
	s := h.nextSession()
	select {
	case <-s.closed:
	case <-time.After(waitLong):
		t.Fatal("SECURE: the session stayed open with a refused origin configuration")
	}
	if code := s.code.Load(); code != wire.CloseProtocol {
		t.Fatalf("close code %d", code)
	}
	h.expect(func(v any) bool { d, ok := v.(*wire.Disconnect); return ok && d.Code == wire.CloseProtocol }, "disconnect 4002")
}
