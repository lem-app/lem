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
		cfg.ListenerConfigs = []turn.ListenerConfig{{Listener: l, RelayAddressGenerator: &countingGen{gen, allocs}}}
		url = fmt.Sprintf("turn:127.0.0.1:%d?transport=tcp", l.Addr().(*net.TCPAddr).Port)
	} else {
		udp, err := net.ListenPacket("udp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		cfg.PacketConnConfigs = []turn.PacketConnConfig{{PacketConn: udp, RelayAddressGenerator: &countingGen{gen, allocs}}}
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
	n *atomic.Int32
}

func (g *countingGen) AllocatePacketConn(network string, port int) (net.PacketConn, net.Addr, error) {
	g.n.Add(1)
	return g.RelayAddressGeneratorStatic.AllocatePacketConn(network, port)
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
	h := newHarness(t, harnessOpts{hooks: hooks{relayFallbackAfter: 500 * time.Millisecond}})
	ice := []wire.ICEServer{{URLs: []string{blackholeUDP(t), tcpURL}, Username: "lem", Credential: "lempass"}}
	b := h.newBrowser(browserOpts{res: trmA, transport: "relay", ice: ice, permitMut: relayPermit})
	h.expectEstablished(b.cid)
	b.handshake()
	if n := tcpAllocs.Load(); n != 1 {
		t.Fatalf("the host made %d allocations over TCP, want 1", n)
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
				t.Fatalf("sent a non-relay candidate: %s", m.Candidate)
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
