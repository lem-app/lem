// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
	"github.com/pion/webrtc/v4"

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

// The process ends when Run returns, and with it a close that is still under way.
func TestEveryBrowserIsToldBeforeTheEngineStops(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	var pcs []*webrtc.PeerConnection
	for range 4 {
		pcs = append(pcs, h.engine.conn(h.establish(browserOpts{res: trmA}).cid).pc)
	}
	h.stop()
	for i, pc := range pcs {
		if s := pc.ConnectionState(); s != webrtc.PeerConnectionStateClosed {
			t.Errorf("connection %d is %s when the engine has stopped", i, s)
		}
	}
}

func TestTheEngineStopsWhateverItsConnectionsDo(t *testing.T) {
	t.Run("a browser out of reach", func(t *testing.T) {
		parallel(t)
		wall := walled(t)
		wall.open.Store(true)
		h := newHarness(t, harnessOpts{})
		pc := h.engine.conn(h.establish(browserOpts{res: trmA, net: wall}).cid).pc
		wall.open.Store(false)
		h.stop()
		if s := pc.ConnectionState(); s != webrtc.PeerConnectionStateClosed {
			t.Errorf("the connection is %s: its close waits for the browser", s)
		}
	})
	t.Run("a close that never ends", func(t *testing.T) {
		parallel(t)
		h := newHarness(t, harnessOpts{hooks: hooks{closeWait: 100 * time.Millisecond}})
		hc := h.engine.conn(h.establish(browserOpts{res: trmA}).cid)
		hc.pcUse.Lock()
		defer hc.pcUse.Unlock()
		h.stop()
	})
}

// The engine's part of the clone alert: each rotation is persisted, and the
// latest token is what it presents.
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

func TestRemovedWhileOnlineStopsAtOnce(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{backoffMin: time.Hour, backoffMax: time.Hour})
	b := h.establish(browserOpts{res: trmA})
	h.session().close(wire.CloseRevoked)
	if ok, err := h.runReturned(waitLong); !ok || !errors.Is(err, ErrRevoked) {
		t.Fatalf("Run after a removal: returned %v, err %v; want ErrRevoked", ok, err)
	}
	if h.engine.conn(b.cid) != nil {
		t.Fatal("a connection outlived the removal")
	}
}

func TestAuthFailure4001IsRetried(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{noSession: true, cp: func(cp *fakeCP) { cp.authClose = wire.CloseAuthFailed }})
	waitUntil(t, "three dials", func() bool { return h.cp.dials.Load() >= 3 })
}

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

// Changed is already debounced (the resources manager's 1 s); a second debounce
// here put an attach 2 s from the owner's presence bound.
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

func TestRunStopsOnCancel(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	h.stop()
	s, err := h.dir.LoadStatus()
	if err != nil || s.Control != devstate.ControlStopped {
		t.Fatalf("%+v %v", s, err)
	}
}

// No app stream may run with an origin rule the resource side could not set.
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

// The signaling messages of the transport Lem forked from (request,
// pair_request), bare or in Lem's envelope.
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

// CP time is anchored at hello_ack's receipt, so the 30 s wait bounds how far
// behind CP time can be.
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
