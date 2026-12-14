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
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/resources/state"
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

// When the ack reaches the CP, the new continuity
// token is already on disk.
func TestContinuityTokenIsDurableBeforeTheAck(t *testing.T) {
	parallel(t)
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
	parallel(t)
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

// The misfire test, engine half: the engine persisted the token, its
// ack was lost, it reconnects with the pending token: no alert.
func TestAckLostReconnectRaisesNoAlert(t *testing.T) {
	parallel(t)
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

// Clone half: a copy of the state directory authenticates and acks
// while the original is offline; the original then returns with the
// superseded token and the CP raises its alert. The engine's part is that
// each rotation is persisted and the latest token is what it presents.
func TestCloneThenOriginalReturnRaisesAnAlert(t *testing.T) {
	parallel(t)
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

// A hello_ack naming a version the engine did not offer is
// answered with 4003, and a 4003 session never resets the backoff.
func TestVersionMismatchCloses4003AndNeverResetsBackoff(t *testing.T) {
	parallel(t)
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

// Anything refused (oversize, malformed,
// unknown type or member, another v, binary, a message the CP never
// sends) closes the session with disconnect{4002} and close 4002, and the
// engine reconnects.
func TestProtocolViolationsClose4002(t *testing.T) {
	parallel(t)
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

// A revoked machine (4010) stops retrying; Run returns ErrRevoked
// and status.json says so.
func TestRevoked4010StopsRetrying(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{noSession: true, cp: func(cp *fakeCP) { cp.authClose = wire.CloseRevoked }})
	waitUntil(t, "status revoked", func() bool {
		s, err := h.dir.LoadStatus()
		return err == nil && s.Control == devstate.ControlRevoked
	})
	// Run returning by itself is the end of all dialing: no wait to
	// outlast, however busy the machine.
	if ok, err := h.runReturned(waitLong); !ok || !errors.Is(err, ErrRevoked) {
		t.Fatalf("Run after 4010: returned %v, err %v; want ErrRevoked", ok, err)
	}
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
	parallel(t)
	h := newHarness(t, harnessOpts{noSession: true, cp: func(cp *fakeCP) { cp.authClose = wire.CloseAuthFailed }})
	waitUntil(t, "three dials", func() bool { return h.cp.dials.Load() >= 3 })
}

// A control plane whose certificate is not trusted is never
// authenticated to.
func TestUntrustedControlPlaneIsRefused(t *testing.T) {
	// Serial: it empties LEM_CA_FILE, which every engine reads at its dial.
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
// presence bound.
func TestInventorySnapshots(t *testing.T) {
	parallel(t)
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
		t.Errorf("a change, already debounced, reached the control plane %s after it was signalled (presence)", d)
	}
	if next.Seq != 7 || len(next.Resources) != 1 {
		t.Fatalf("%+v", next)
	}
	h.session().send(&wire.InventoryAck{Envelope: env(), Seq: 7}) // changes nothing
	h.barrier()
}

// Only kids from the current session's anchors are accepted. A
// permit signed under the previous session's anchor is refused.
func TestKidFromPreviousSessionIsRefused(t *testing.T) {
	parallel(t)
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
	parallel(t)
	if _, err := New(Config{}); err == nil {
		t.Fatal("empty config accepted")
	}
}

// Run stops cleanly on cancel and records it.
func TestRunStopsOnCancel(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	h.stop()
	s, err := h.dir.LoadStatus()
	if err != nil || s.Control != devstate.ControlStopped {
		t.Fatalf("%+v %v", s, err)
	}
}

// hello_ack's origin configuration, refused by the resource side
// (port 443, an upper-case suffix, ...), closes the session with 4002: no
// app stream may run with an origin rule it could not set.
func TestRefusedOriginConfigurationCloses4002(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{noSession: true, res: func(r *fakeResources) { r.originErr = errors.New("origin port 443 refused") }})
	s := h.nextSession()
	select {
	case <-s.closed:
	case <-time.After(waitLong):
		t.Fatal("the session stayed open with a refused origin configuration")
	}
	if code := s.code.Load(); code != wire.CloseProtocol {
		t.Fatalf("close code %d", code)
	}
	h.expect(func(v any) bool { d, ok := v.(*wire.Disconnect); return ok && d.Code == wire.CloseProtocol }, "disconnect 4002")
}

// The only way in is connection.request with a permit: the signaling
// messages of the transport Lem forked from (request, pair_request), bare
// or in Lem's envelope, close the session with 4002 and start nothing.
func TestLegacyConnectionMessagesClose4002(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	for name, msg := range map[string]string{
		"request":            `{"type":"request","client_id":"c1"}`,
		"pair_request":       `{"type":"pair_request","client_id":"c1","remote_ip":"192.0.2.1"}`,
		"request in v1":      `{"v":1,"type":"request","id":"01J00000000000000000000000","client_id":"c1"}`,
		"pair_request in v1": `{"v":1,"type":"pair_request","id":"01J00000000000000000000000","client_id":"c1"}`,
		"pair_init in v1":    `{"v":1,"type":"pair_init","id":"01J00000000000000000000000","code":"123456"}`,
		"offer":              `{"v":1,"type":"offer","id":"01J00000000000000000000000","client_id":"c1","sdp":"v=0"}`,
	} {
		s := h.session()
		s.sendRaw(websocket.TextMessage, []byte(msg))
		select {
		case <-s.closed:
		case <-time.After(waitLong):
			t.Fatalf("%s: want the session closed with %d, it stayed open", name, wire.CloseProtocol)
		}
		if code := s.code.Load(); code != wire.CloseProtocol {
			t.Fatalf("%s: want close code %d, got %d", name, wire.CloseProtocol, code)
		}
		h.nextSession()
	}
	if n := h.pcs.Load(); n != 0 {
		t.Fatalf("a legacy message created %d PeerConnections, want none", n)
	}
}

// inventory.ack changes nothing: the inventory goes one way, so whatever
// seq the control plane acknowledges, the engine sends no snapshot in
// answer and its state on disk is untouched.
func TestInventoryAckChangesNothing(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	h.expect(func(v any) bool { _, ok := v.(*wire.InventorySnapshot); return ok }, "snapshot")
	path := filepath.Join(h.dir.Path(), state.FileName)
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, seq := range []uint64{0, 1 << 40} {
		h.session().send(&wire.InventoryAck{Envelope: env(), Seq: seq})
	}
	h.barrier()
	time.Sleep(200 * time.Millisecond)
	h.mu.Lock()
	var snapshots int
	for _, v := range h.log {
		if _, ok := v.(*wire.InventorySnapshot); ok {
			snapshots++
		}
	}
	h.mu.Unlock()
	if snapshots != 1 {
		t.Fatalf("want only the session's first snapshot, the engine sent %d after inventory.ack", snapshots)
	}
	if after, _ := os.ReadFile(path); !bytes.Equal(after, before) {
		t.Fatalf("inventory.ack changed state.json:\nbefore %s\nafter  %s", before, after)
	}
}

// The engine waits 30 s for hello_ack and no longer. CP time is anchored
// at its receipt and server_time is stamped at its send, so the wait
// bounds how far behind CP time can be; a later hello_ack ends the
// session instead.
func TestLateHelloAckEndsTheSession(t *testing.T) {
	parallel(t)
	waited := make(chan time.Duration, 1)
	h := newHarness(t, harnessOpts{noSession: true, cp: func(cp *fakeCP) {
		var once sync.Once
		cp.beforeHelloAck = func(s *cpSession) {
			once.Do(func() {
				start := time.Now()
				_ = s.ws.SetReadDeadline(start.Add(40 * time.Second))
				for {
					if _, _, err := s.ws.ReadMessage(); err != nil {
						break
					}
				}
				waited <- time.Since(start)
			})
		}
	}})
	d := <-waited
	if d < 29*time.Second || d > 35*time.Second {
		t.Fatalf("with hello_ack held back, the engine ended the session after %v, want 30 s", d)
	}
	h.nextSession() // the held one, served nothing
	h.nextSession() // the engine came back and authenticated again
}
