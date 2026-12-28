// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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

type countingGen struct {
	*turn.RelayAddressGeneratorStatic
	n      *atomic.Int32
	closed *atomic.Int32
}

func (g *countingGen) AllocatePacketConn(network string, port int) (net.PacketConn, net.Addr, error) {
	g.n.Add(1)
	c, a, err := g.RelayAddressGeneratorStatic.AllocatePacketConn(network, port)
	if err != nil || g.closed == nil {
		return c, a, err
	}
	return &closeCounting{PacketConn: c, n: g.closed}, a, nil
}

// The server closes an allocation's relay socket when the allocation ends
// (a Refresh with lifetime 0, or its lifetime passing).
type closeCounting struct {
	net.PacketConn
	n    *atomic.Int32
	once sync.Once
}

func (c *closeCounting) Close() error {
	c.once.Do(func() { c.n.Add(1) })
	return c.PacketConn.Close()
}

// The server never answers, as on a network that drops UDP to the relay.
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

// One allocation, not one per URL: a relay-only user would otherwise hold
// half the panes under coturn's user-quota.
func TestRelayOnlyAllocatesOverUDPAlone(t *testing.T) {
	parallel(t)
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

func TestSessionKnowsWhetherItIsRelayed(t *testing.T) {
	parallel(t)
	url, _ := countingTURN(t, false)
	h := newHarness(t, harnessOpts{})
	relayed := func(o browserOpts) bool {
		b := h.establish(o)
		h.engine.mu.Lock()
		hc := h.engine.conns[b.cid]
		h.engine.mu.Unlock()
		hc.mu.Lock()
		defer hc.mu.Unlock()
		return hc.sess.Relayed()
	}
	if relayed(browserOpts{res: trmA}) {
		t.Error("a direct connection's session says it is relayed")
	}
	ice := []wire.ICEServer{{URLs: []string{url}, Username: "lem", Credential: "lempass"}}
	if !relayed(browserOpts{res: trmA, transport: "relay", ice: ice, permitMut: relayPermit}) {
		t.Error("a relayed connection's session does not say so")
	}
}

func TestRelayOnlyFallsBackToTCPWhenUDPIsBlocked(t *testing.T) {
	parallel(t)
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
			t.Fatalf("the fallback tier gathered a %s candidate under trn=relay", typ)
		}
	}
	gmu.Unlock()
	hc := h.engine.conn(b.cid)
	hc.mu.Lock()
	pc := hc.pc
	hc.mu.Unlock()
	if !selectedPairIsRelay(pc) {
		t.Fatal("the fallback tier's selected pair is not relayed")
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
				t.Fatalf("the fallback tier sent a non-relay candidate: %s", m.Candidate)
			}
		}
	}
	if offers != 1 {
		t.Fatalf("%d offers left for one connection, want 1", offers)
	}
}

func TestAutoGathersOnEveryURL(t *testing.T) {
	parallel(t)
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
	// A candidate is told after its allocation, so both are waited for, and
	// long enough for a machine that is busy with other tests.
	deadline := time.Now().Add(20 * time.Second)
	for (tcpAllocs.Load() == 0 || relays.Load() < 2) && time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
	}
	if tcpAllocs.Load() == 0 || relays.Load() < 2 {
		t.Fatalf("auto: %d TCP allocations, %d relay candidates; want both URLs used", tcpAllocs.Load(), relays.Load())
	}
}

func TestRelayTierWaitDoesNotHoldTheControlChannel(t *testing.T) {
	parallel(t)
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
		t.Fatalf("the revoke took %s behind 4 relay-only requests waiting on UDP, want under 1.5 s", d)
	}
	h.expect(func(v any) bool { m, ok := v.(*wire.ConnectionOffer); return ok && m.CID == other.cid }, "the other connection's offer")
	if d := time.Since(start); d > 1500*time.Millisecond {
		t.Fatalf("another connection's offer took %s behind relay-only requests waiting on UDP, want under 1.5 s", d)
	}
}

func TestRelayTierWaitEndsWithTheLease(t *testing.T) {
	parallel(t)
	tcpURL, tcpAllocs := countingTURN(t, true)
	// watch is held, so the gathering goroutine sees the lease's end
	// first: the reason must still be the lease's.
	h := newHarness(t, harnessOpts{hooks: hooks{relayFallbackAfter: 2 * time.Second, watchWoke: func() { time.Sleep(300 * time.Millisecond) }}})
	ice := []wire.ICEServer{{URLs: []string{blackholeUDP(t), tcpURL}, Username: "lem", Credential: "lempass"}}
	b := h.newBrowser(browserOpts{res: trmA, transport: "relay", ice: ice, permitMut: relayPermit, noAnswer: true})
	time.Sleep(300 * time.Millisecond)
	h.session().send(&wire.PolicyRevoke{Envelope: env(), Epoch: 0, PermitIDs: []string{b.jti}})
	if got := h.waitClosed(b.cid); got != "error:revoked" {
		t.Fatalf("a connection revoked during its wait ended %q, want error:revoked (the audit's reason)", got)
	}
	time.Sleep(3 * time.Second) // past the wait
	if n := tcpAllocs.Load(); n != 0 {
		t.Fatalf("the host allocated %d over TCP for a revoked connection", n)
	}
	if n := len(h.offers(b.cid)); n != 0 {
		t.Fatalf("%d offers left for a connection revoked before its offer", n)
	}
}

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

func TestRelayTierLateUDPAllocationIsReleased(t *testing.T) {
	parallel(t)
	for _, c := range []struct {
		name  string
		grace time.Duration
	}{{"kept open until it is granted", time.Minute}, {"closed at once", time.Millisecond}} {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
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

// The relay's answer takes 400 ms, so the connection ends with the grant on its way.
func TestRelayGrantedAsTheConnectionEndsIsReleased(t *testing.T) {
	parallel(t)
	for _, c := range []struct {
		name     string
		fallback time.Duration
	}{{"waiting for UDP", time.Minute}, {"gathering over TCP by then", time.Second}} {
		t.Run(c.name, func(t *testing.T) {
			udpAddr, granted, ended := countingUDPTURN(t)
			tcpURL, _ := countingTURN(t, true)
			late := delayUDP(t, udpAddr, 400*time.Millisecond)
			h := newHarness(t, harnessOpts{hooks: hooks{relayFallbackAfter: c.fallback, retireGrace: time.Minute}})
			ice := []wire.ICEServer{{URLs: []string{"turn:" + late + "?transport=udp", tcpURL}, Username: "lem", Credential: "lempass"}}
			b := h.newBrowser(browserOpts{res: trmA, transport: "relay", ice: ice, permitMut: relayPermit, noAnswer: true})
			waitFor(t, func() bool { return granted.Load() == 1 }, "the relay granted an allocation")
			h.engine.conn(b.cid).close(closePeer)
			waitFor(t, func() bool { return ended.Load() == 1 }, "the allocation is given back")
		})
	}
}

func TestRestartChoosesTheTierAgain(t *testing.T) {
	parallel(t)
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
		t.Fatal("the restarted pair is not relayed")
	}
	if n := len(h.offers(b.cid)); n != 2 {
		t.Fatalf("%d offers, want 2: the start's and one for the restart", n)
	}
}

func TestTurnHostPort(t *testing.T) {
	parallel(t)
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

// The answer is read on the control loop while the offer is sent from the
// connection's goroutine, so it can arrive before that goroutine runs again.
func TestAnswerRightAfterTheOfferIsTaken(t *testing.T) {
	parallel(t)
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
