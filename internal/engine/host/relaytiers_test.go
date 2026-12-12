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
	"fmt"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/turn/v4"
	"github.com/pion/webrtc/v4"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// countingTURN runs an in-process pion TURN server on loopback, over UDP
// or TCP, and counts the allocations it grants.
func countingTURN(t *testing.T, tcp bool) (url string, allocs *atomic.Int32) {
	t.Helper()
	allocs = new(atomic.Int32)
	gen := &turn.RelayAddressGeneratorStatic{RelayAddress: net.ParseIP("127.0.0.1"), Address: "127.0.0.1"}
	cfg := turn.ServerConfig{
		Realm: "lem.test",
		AuthHandler: func(u, realm string, _ net.Addr) ([]byte, bool) {
			if u == "lem" {
				return turn.GenerateAuthKey("lem", realm, "lempass"), true
			}
			return nil, false
		},
	}
	if tcp {
		l, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		cfg.ListenerConfigs = []turn.ListenerConfig{{Listener: l, RelayAddressGenerator: &countingGen{gen, allocs, nil}}}
		url = fmt.Sprintf("turn:127.0.0.1:%d?transport=tcp", l.Addr().(*net.TCPAddr).Port)
	} else {
		udp, err := net.ListenPacket("udp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		cfg.PacketConnConfigs = []turn.PacketConnConfig{{PacketConn: udp, RelayAddressGenerator: &countingGen{gen, allocs, nil}}}
		url = fmt.Sprintf("turn:127.0.0.1:%d?transport=udp", udp.LocalAddr().(*net.UDPAddr).Port)
	}
	srv, err := turn.NewServer(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = srv.Close() })
	return url, allocs
}

// countingGen counts the relay sockets a TURN server allocates: one per
// allocation.
type countingGen struct {
	*turn.RelayAddressGeneratorStatic
	n      *atomic.Int32
	closed *atomic.Int32 // nil: not counted
}

func (g *countingGen) AllocatePacketConn(network string, port int) (net.PacketConn, net.Addr, error) {
	g.n.Add(1)
	c, a, err := g.RelayAddressGeneratorStatic.AllocatePacketConn(network, port)
	if err != nil || g.closed == nil {
		return c, a, err
	}
	return &closeCounting{PacketConn: c, n: g.closed}, a, nil
}

// closeCounting counts the closes of an allocation's relay socket: the
// server closes it when the allocation ends (a Refresh with lifetime 0, or
// its lifetime passing).
type closeCounting struct {
	net.PacketConn
	n    *atomic.Int32
	once sync.Once
}

func (c *closeCounting) Close() error {
	c.once.Do(func() { c.n.Add(1) })
	return c.PacketConn.Close()
}

// blackholeUDP is a turn: URL over UDP whose server never answers, as on
// a network that drops UDP to the relay.
func blackholeUDP(t *testing.T) string {
	t.Helper()
	c, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	go func() {
		b := make([]byte, 1500)
		for {
			if _, _, err := c.ReadFrom(b); err != nil {
				return
			}
		}
	}()
	return fmt.Sprintf("turn:127.0.0.1:%d?transport=udp", c.LocalAddr().(*net.UDPAddr).Port)
}

func relayPermit(c *protocol.ConnectionClaims) { c.Transport = protocol.TransportRelay }

// ADR-0015 §7.7 (M-3): relay only, with a turn: URL over UDP and one over
// TCP, the host allocates over UDP alone: one allocation, not one per URL,
// so a relay-only user holds twice the panes under coturn's user-quota.
func TestRelayOnlyAllocatesOverUDPAlone(t *testing.T) {
	udpURL, udpAllocs := countingTURN(t, false)
	tcpURL, tcpAllocs := countingTURN(t, true)
	h := newHarness(t, harnessOpts{hooks: hooks{relayFallbackAfter: 2 * time.Second}})
	ice := []wire.ICEServer{{URLs: []string{udpURL, tcpURL}, Username: "lem", Credential: "lempass"}}
	b := h.newBrowser(browserOpts{res: trmA, transport: "relay", ice: ice, permitMut: relayPermit})
	h.expectEstablished(b.cid)
	b.handshake()
	time.Sleep(500 * time.Millisecond) // any late allocation
	if n := udpAllocs.Load(); n != 1 {
		t.Fatalf("the host made %d allocations over UDP, want 1", n)
	}
	if n := tcpAllocs.Load(); n != 0 {
		t.Fatalf("the host made %d allocations over TCP while UDP reached the relay, want 0", n)
	}
}

// Reachability: a host whose UDP to the relay is dropped falls back to the
// TCP (and TLS) URLs after RelayFallbackAfter and still connects, over the
// relay; only one offer leaves, the fallback's.
func TestRelayOnlyFallsBackToTCPWhenUDPIsBlocked(t *testing.T) {
	tcpURL, tcpAllocs := countingTURN(t, true)
	var gmu sync.Mutex
	var gathered []string
	h := newHarness(t, harnessOpts{hooks: hooks{relayFallbackAfter: 500 * time.Millisecond, onGathered: func(c *webrtc.ICECandidate) {
		gmu.Lock()
		gathered = append(gathered, c.Typ.String())
		gmu.Unlock()
	}}})
	ice := []wire.ICEServer{{URLs: []string{blackholeUDP(t), tcpURL}, Username: "lem", Credential: "lempass"}}
	b := h.newBrowser(browserOpts{res: trmA, transport: "relay", ice: ice, permitMut: relayPermit})
	h.expectEstablished(b.cid)
	b.handshake()
	if n := tcpAllocs.Load(); n != 1 {
		t.Fatalf("the host made %d allocations over TCP, want 1", n)
	}
	gmu.Lock()
	for _, typ := range gathered {
		if typ != "relay" {
			t.Fatalf("SECURE: the fallback tier gathered a %s candidate under trn=relay", typ)
		}
	}
	gmu.Unlock()
	hc := h.engine.conn(b.cid)
	hc.mu.Lock()
	pc := hc.pc
	hc.mu.Unlock()
	if !selectedPairIsRelay(pc) {
		t.Fatal("SECURE: the fallback tier's selected pair is not relayed")
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	offers := 0
	for _, v := range h.log {
		switch m := v.(type) {
		case *wire.ConnectionOffer:
			if m.CID == b.cid {
				offers++
			}
		case *wire.ConnectionICE:
			if m.CID == b.cid && m.Candidate != "" && !strings.Contains(m.Candidate, "typ relay") {
				t.Fatalf("SECURE: the fallback tier sent a non-relay candidate: %s", m.Candidate)
			}
		}
	}
	if offers != 1 {
		t.Fatalf("%d offers left for one connection, want 1", offers)
	}
}

// Auto keeps every URL at once: tiers are for relay only (the host of an
// auto connection gets STUN only from the control plane anyway).
func TestAutoGathersOnEveryURL(t *testing.T) {
	udpURL, _ := countingTURN(t, false)
	tcpURL, tcpAllocs := countingTURN(t, true)
	var relays atomic.Int32
	h := newHarness(t, harnessOpts{hooks: hooks{relayFallbackAfter: 2 * time.Second, onGathered: func(c *webrtc.ICECandidate) {
		if c.Typ == webrtc.ICECandidateTypeRelay {
			relays.Add(1)
		}
	}}})
	ice := []wire.ICEServer{{URLs: []string{udpURL, tcpURL}, Username: "lem", Credential: "lempass"}}
	b := h.newBrowser(browserOpts{res: trmA, transport: "auto", ice: ice})
	h.expectEstablished(b.cid)
	b.handshake()
	deadline := time.Now().Add(5 * time.Second)
	for tcpAllocs.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
	}
	if tcpAllocs.Load() == 0 || relays.Load() < 2 {
		t.Fatalf("auto: %d TCP allocations, %d relay candidates; want both URLs used", tcpAllocs.Load(), relays.Load())
	}
}

// SECURE (ADR-0015 §7.7 review S1, ADR-0011 P-06): the wait for a relay
// candidate over UDP never holds the engine's control channel. With UDP to
// the relay dropped and several relay-only requests waiting out their 2 s,
// a revoke still closes its connection at once, and another connection's
// offer still leaves at once.
func TestRelayTierWaitDoesNotHoldTheControlChannel(t *testing.T) {
	tcpURL, _ := countingTURN(t, true)
	h := newHarness(t, harnessOpts{})
	a := h.establish(browserOpts{res: trmA})
	ice := []wire.ICEServer{{URLs: []string{blackholeUDP(t), tcpURL}, Username: "lem", Credential: "lempass"}}
	for i := 0; i < 4; i++ {
		h.newBrowser(browserOpts{res: trmA, transport: "relay", ice: ice, permitMut: relayPermit, noAnswer: true})
	}
	start := time.Now()
	h.session().send(&wire.PolicyRevoke{Envelope: env(), Epoch: 0, PermitIDs: []string{a.jti}})
	other := h.newBrowser(browserOpts{res: trmA, noAnswer: true})
	if got := h.waitClosed(a.cid); !strings.Contains(got, "revoked") {
		t.Fatalf("the revoked connection ended %q", got)
	}
	if d := time.Since(start); d > 1500*time.Millisecond {
		t.Fatalf("SECURE: the revoke took %s behind 4 relay-only requests waiting on UDP, want under 1.5 s", d)
	}
	h.expect(func(v any) bool { m, ok := v.(*wire.ConnectionOffer); return ok && m.CID == other.cid }, "the other connection's offer")
	if d := time.Since(start); d > 1500*time.Millisecond {
		t.Fatalf("SECURE: another connection's offer took %s behind relay-only requests waiting on UDP, want under 1.5 s", d)
	}
}

// Review S2: a revoke while the host waits for a relay candidate over UDP
// ends the connection there: no TCP or TLS allocation is made and no offer
// leaves for the ended lease.
func TestRelayTierWaitEndsWithTheLease(t *testing.T) {
	tcpURL, tcpAllocs := countingTURN(t, true)
	// watch is held, so the gathering goroutine sees the lease's end
	// first: the reason must still be the lease's.
	h := newHarness(t, harnessOpts{hooks: hooks{relayFallbackAfter: 2 * time.Second, watchWoke: func() { time.Sleep(300 * time.Millisecond) }}})
	ice := []wire.ICEServer{{URLs: []string{blackholeUDP(t), tcpURL}, Username: "lem", Credential: "lempass"}}
	b := h.newBrowser(browserOpts{res: trmA, transport: "relay", ice: ice, permitMut: relayPermit, noAnswer: true})
	time.Sleep(300 * time.Millisecond)
	h.session().send(&wire.PolicyRevoke{Envelope: env(), Epoch: 0, PermitIDs: []string{b.jti}})
	if got := h.waitClosed(b.cid); got != "error:revoked" {
		t.Fatalf("SECURE: a connection revoked during its wait ended %q, want error:revoked (the audit's reason)", got)
	}
	time.Sleep(3 * time.Second) // past the wait
	if n := tcpAllocs.Load(); n != 0 {
		t.Fatalf("the host allocated %d over TCP for a revoked connection", n)
	}
	if n := len(h.offers(b.cid)); n != 0 {
		t.Fatalf("SECURE: %d offers left for a connection revoked before its offer", n)
	}
}

// delayUDP is a UDP forwarder to target that holds every packet, each way,
// for delay: a relay whose UDP answers come late.
func delayUDP(t *testing.T, target string, delay time.Duration) string {
	t.Helper()
	front, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = front.Close() })
	dst, err := net.ResolveUDPAddr("udp4", target)
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	backs := map[string]net.PacketConn{}
	go func() {
		buf := make([]byte, 2048)
		for {
			n, from, err := front.ReadFrom(buf)
			if err != nil {
				return
			}
			pkt := append([]byte(nil), buf[:n]...)
			mu.Lock()
			back := backs[from.String()]
			if back == nil {
				if back, err = net.ListenPacket("udp4", "127.0.0.1:0"); err != nil {
					mu.Unlock()
					return
				}
				backs[from.String()] = back
				go func(back net.PacketConn, client net.Addr) {
					b := make([]byte, 2048)
					for {
						n, _, err := back.ReadFrom(b)
						if err != nil {
							return
						}
						p := append([]byte(nil), b[:n]...)
						time.AfterFunc(delay, func() { _, _ = front.WriteTo(p, client) })
					}
				}(back, from)
			}
			mu.Unlock()
			time.AfterFunc(delay, func() { _, _ = back.WriteTo(pkt, dst) })
		}
	}()
	t.Cleanup(func() {
		mu.Lock()
		defer mu.Unlock()
		for _, b := range backs {
			_ = b.Close()
		}
	})
	return front.LocalAddr().String()
}

// countingUDPTURN is countingTURN over UDP, also counting the allocations
// that ended.
func countingUDPTURN(t *testing.T) (addr string, allocs, ended *atomic.Int32) {
	t.Helper()
	allocs, ended = new(atomic.Int32), new(atomic.Int32)
	udp, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	gen := &countingGen{&turn.RelayAddressGeneratorStatic{RelayAddress: net.ParseIP("127.0.0.1"), Address: "127.0.0.1"}, allocs, ended}
	srv, err := turn.NewServer(turn.ServerConfig{
		Realm: "lem.test",
		AuthHandler: func(u, realm string, _ net.Addr) ([]byte, bool) {
			return turn.GenerateAuthKey("lem", realm, "lempass"), u == "lem"
		},
		PacketConnConfigs: []turn.PacketConnConfig{{PacketConn: udp, RelayAddressGenerator: gen}},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = srv.Close() })
	return udp.LocalAddr().String(), allocs, ended
}

// Review S2 (late allocations): the relay answers over UDP only after the
// wait, so the host falls back to TCP; the UDP allocation granted late on
// the PeerConnection given up on is released (Refresh with lifetime 0), not
// left to hold the user's quota until its lifetime ends. Both cases are
// measured: the retired PeerConnection kept open for its grace, and closed
// at once (before the review's fix).
func TestRelayTierLateUDPAllocationIsReleased(t *testing.T) {
	for _, c := range []struct {
		name  string
		grace time.Duration
	}{{"kept open for its grace", 4 * time.Second}, {"closed at once", time.Millisecond}} {
		t.Run(c.name, func(t *testing.T) {
			udpAddr, udpAllocs, udpEnded := countingUDPTURN(t)
			tcpURL, _ := countingTURN(t, true)
			// Two round trips of 800 ms: the 401 is back at 0.8 s, the
			// authenticated Allocate reaches the relay at 1.2 s and is
			// granted then; the host gives up on UDP at 1 s, with it in
			// flight.
			late := delayUDP(t, udpAddr, 400*time.Millisecond)
			h := newHarness(t, harnessOpts{hooks: hooks{relayFallbackAfter: time.Second, retireGrace: c.grace}})
			ice := []wire.ICEServer{{URLs: []string{"turn:" + late + "?transport=udp", tcpURL}, Username: "lem", Credential: "lempass"}}
			b := h.newBrowser(browserOpts{res: trmA, transport: "relay", ice: ice, permitMut: relayPermit})
			h.expectEstablished(b.cid)
			b.handshake()
			deadline := time.Now().Add(15 * time.Second)
			for time.Now().Before(deadline) && (udpAllocs.Load() == 0 || udpEnded.Load() < udpAllocs.Load()) {
				time.Sleep(100 * time.Millisecond)
			}
			t.Logf("MEASURE: retired PeerConnection %s: %d UDP allocations granted late, %d ended within 15 s", c.name, udpAllocs.Load(), udpEnded.Load())
			if c.grace > time.Second && (udpAllocs.Load() == 0 || udpEnded.Load() != udpAllocs.Load()) {
				t.Fatalf("%d late UDP allocations, %d ended: want each one granted released within 15 s", udpAllocs.Load(), udpEnded.Load())
			}
		})
	}
}

// Review S2 (restart): a restart chooses its tier again. Started over UDP,
// the connection restarts after its network dropped UDP to the relay (no
// answer to the STUN Binding over UDP); the restart gathers over TCP within
// the one restart (one offer) and is established again, relayed.
func TestRestartChoosesTheTierAgain(t *testing.T) {
	udpURL, _ := countingTURN(t, false)
	tcpURL, tcpAllocs := countingTURN(t, true)
	h := newHarness(t, harnessOpts{cp: restartCP, hooks: hooks{relayFallbackAfter: 500 * time.Millisecond}})
	ice := []wire.ICEServer{{URLs: []string{udpURL, tcpURL}, Username: "lem", Credential: "lempass"}}
	b := h.establish(browserOpts{res: trmA, transport: "relay", ice: ice, permitMut: relayPermit})
	hc := h.engine.conn(b.cid)
	hc.mu.Lock()
	tier := hc.tier
	hc.mu.Unlock()
	if tier != 1 || tcpAllocs.Load() != 0 {
		t.Fatalf("started on tier %d with %d TCP allocations, want tier 1 (UDP) and none", tier, tcpAllocs.Load())
	}
	h.askRestart(b, []wire.ICEServer{{URLs: []string{blackholeUDP(t), tcpURL}, Username: "lem", Credential: "lempass"}})
	b.pong(b.ping())
	waitFor(t, func() bool { return h.established(b.cid) == 2 }, "established after the restart")
	hc.mu.Lock()
	tier, pc := hc.tier, hc.pc
	hc.mu.Unlock()
	if tier != 2 || tcpAllocs.Load() != 1 {
		t.Fatalf("restarted on tier %d with %d TCP allocations, want tier 2 and 1", tier, tcpAllocs.Load())
	}
	if !selectedPairIsRelay(pc) {
		t.Fatal("SECURE: the restarted pair is not relayed")
	}
	if n := len(h.offers(b.cid)); n != 2 {
		t.Fatalf("%d offers, want 2: the start's and one for the restart", n)
	}
}

func TestTurnHostPort(t *testing.T) {
	for u, want := range map[string]string{
		"turn:turn.example.org:3478?transport=udp": "turn.example.org:3478",
		"turn:turn.example.org":                    "turn.example.org:3478",
		"turn:[2001:db8::1]:3479":                  "[2001:db8::1]:3479",
		"turn:[2001:db8::1]?transport=udp":         "[2001:db8::1]:3478",
	} {
		if got := turnHostPort(u); got != want {
			t.Errorf("turnHostPort(%q) = %q, want %q", u, got, want)
		}
	}
}

// Review S2-4: the answer is read on the control loop while the offer is
// sent from the connection's goroutine. An answer that comes back between
// the offer's write and that goroutine running again is taken, at the
// start and at a restart; an answer with no offer begun is still refused.
func TestAnswerRightAfterTheOfferIsTaken(t *testing.T) {
	var h *harness
	var hold atomic.Bool
	wait := func() {
		if !hold.Load() {
			return
		}
		// Hold the sending goroutine until the answer was applied or the
		// connection ended.
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) && h.srds.Load() == 0 && !h.anyEnded() {
			time.Sleep(5 * time.Millisecond)
		}
	}
	h = newHarness(t, harnessOpts{cp: restartCP, hooks: hooks{afterOfferWrite: wait}})
	hold.Store(true)
	b := h.newBrowser(browserOpts{res: trmA})
	h.expectEstablished(b.cid)
	b.handshake()
	h.srds.Store(0)
	h.askRestart(b, nil)
	b.pong(b.ping())
	waitFor(t, func() bool { return h.established(b.cid) == 2 }, "established after the restart")
	if h.anyEnded() {
		t.Fatalf("a connection whose answer came right after its offer ended: %v", h.sent(b.cid))
	}
}

// anyEnded reports whether the engine reported any connection's end.
func (h *harness) anyEnded() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, v := range h.log {
		switch v.(type) {
		case *wire.ConnectionClosed, *wire.EngineConnectionError:
			return true
		}
	}
	return false
}
