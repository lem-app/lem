// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"encoding/json"
	"fmt"
	"net"
	"net/netip"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/stun/v3"
	"github.com/pion/transport/v5"
	"github.com/pion/transport/v5/stdnet"
	"github.com/pion/turn/v4"
	"github.com/pion/webrtc/v4"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// walledNet is the network of a browser that only its relay reaches until the wall opens. Its way
// to the relay is a socket of another kind (ListenPacket).
type walledNet struct {
	*stdnet.Net
	open    atomic.Bool
	checks  atomic.Int32 // that came to the wall, let in or not
	outward atomic.Bool  // the wall lets out what it does not let in
	lag     time.Duration
	arrived func(b []byte)
	// Where the browser is behind a NAT too: the one port of the machine it lets through, the
	// machine's own address behind its NAT.
	port     atomic.Int32
	relayLag time.Duration
	// Checks pass and nothing else does.
	dropsIn, dropsOut atomic.Bool
}

type walledConn struct {
	*net.UDPConn
	wall *walledNet
}

func walled(t *testing.T) *walledNet {
	t.Helper()
	n, err := stdnet.NewNet()
	if err != nil {
		t.Fatal(err)
	}
	return &walledNet{Net: n}
}

func (w *walledNet) ListenUDP(network string, a *net.UDPAddr) (transport.UDPConn, error) {
	c, err := net.ListenUDP(network, a)
	if err != nil || a.Port != 0 { // not a candidate's: mDNS
		return c, err
	}
	return &walledConn{c, w}, nil
}

func (w *walledNet) passes(at net.Addr) bool {
	port := w.port.Load()
	return port == 0 || at.(*net.UDPAddr).Port == int(port)
}

func (w *walledNet) ListenPacket(network, address string) (net.PacketConn, error) {
	c, err := w.Net.ListenPacket(network, address)
	return laggedConn{c, w.relayLag}, err
}

type laggedConn struct {
	net.PacketConn
	lag time.Duration
}

func (c laggedConn) ReadFrom(b []byte) (int, net.Addr, error) {
	n, from, err := c.PacketConn.ReadFrom(b)
	time.Sleep(c.lag) // wait-ok: the length of the path
	return n, from, err
}

func (c *walledConn) ReadFrom(b []byte) (int, net.Addr, error) {
	for {
		n, from, err := c.UDPConn.ReadFrom(b)
		if err == nil && !c.wall.passes(from) {
			continue
		}
		time.Sleep(c.wall.lag)
		if err == nil && isCheck(b[:n]) {
			c.wall.checks.Add(1)
		}
		if err == nil && c.wall.arrived != nil {
			c.wall.arrived(b[:n])
		}
		if err == nil && c.wall.dropsIn.Load() && !stun.IsMessage(b[:n]) {
			continue
		}
		if err != nil || c.wall.open.Load() {
			return n, from, err
		}
	}
}

func (c *walledConn) WriteTo(b []byte, to net.Addr) (int, error) {
	if !c.wall.open.Load() && !c.wall.outward.Load() || !c.wall.passes(to) ||
		c.wall.dropsOut.Load() && !stun.IsMessage(b) {
		return len(b), nil
	}
	return c.UDPConn.WriteTo(b, to)
}

// countedRelay counts the packets that come for the browser's relayed addresses.
type countedRelay struct {
	*turn.RelayAddressGeneratorStatic
	in *atomic.Int32
	// It gives addresses and carries nothing.
	dead atomic.Bool
}

func (g *countedRelay) AllocatePacketConn(network string, port int) (net.PacketConn, net.Addr, error) {
	c, a, err := g.RelayAddressGeneratorStatic.AllocatePacketConn(network, port)
	return &countedReads{c, g}, a, err
}

type countedReads struct {
	net.PacketConn
	relay *countedRelay
}

func (c *countedReads) ReadFrom(b []byte) (int, net.Addr, error) {
	for {
		n, a, err := c.PacketConn.ReadFrom(b)
		if err == nil && c.relay.dead.Load() {
			continue
		}
		if err == nil {
			c.relay.in.Add(1)
		}
		return n, a, err
	}
}

func (c *countedReads) WriteTo(b []byte, to net.Addr) (int, error) {
	if c.relay.dead.Load() {
		return len(b), nil
	}
	return c.PacketConn.WriteTo(b, to)
}

func countedRelayServer(t *testing.T, transport string, in *atomic.Int32) []webrtc.ICEServer {
	t.Helper()
	servers, _ := relayServer(t, transport, in)
	return servers
}

func relayServer(t *testing.T, transport string, in *atomic.Int32) ([]webrtc.ICEServer, *countedRelay) {
	t.Helper()
	conf := turn.ServerConfig{
		Realm: "lem.test",
		AuthHandler: func(u, realm string, _ net.Addr) ([]byte, bool) {
			return turn.GenerateAuthKey(u, realm, "lempass"), true
		},
	}
	relay := &countedRelay{RelayAddressGeneratorStatic: &turn.RelayAddressGeneratorStatic{RelayAddress: net.ParseIP("127.0.0.1"), Address: "127.0.0.1"}, in: in}
	var at net.Addr
	if transport == "tcp" {
		l, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		at, conf.ListenerConfigs = l.Addr(), []turn.ListenerConfig{{Listener: l, RelayAddressGenerator: relay}}
	} else {
		c, err := net.ListenPacket("udp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		at, conf.PacketConnConfigs = c.LocalAddr(), []turn.PacketConnConfig{{PacketConn: c, RelayAddressGenerator: relay}}
	}
	srv, err := turn.NewServer(conf)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = srv.Close() })
	return []webrtc.ICEServer{{URLs: []string{fmt.Sprintf("turn:%s?transport=%s", at, transport)}, Username: "lem", Credential: "lempass"}}, relay
}

func (h *harness) pathOf(b *browser) string {
	hc := h.engine.conn(b.cid)
	if hc == nil {
		return "no connection"
	}
	hc.mu.Lock()
	pc := hc.pc
	hc.mu.Unlock()
	return pairTypes(pc)
}

// direct says that b's path is a direct one. The library may have b's address from a check that came before
// its candidate, and then calls it peer-reflexive.
func (h *harness) direct(b *browser) bool {
	hc := h.engine.conn(b.cid)
	if hc == nil {
		return false
	}
	hc.path.mu.RLock()
	defer hc.path.mu.RUnlock()
	return hc.path.named && hc.path.direct()
}

func (h *harness) disconnected(cid string) bool { return h.losses(cid) > 0 }

func (h *harness) losses(cid string) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	n := 0
	for _, v := range h.log {
		if m, ok := v.(*wire.ConnectionDisconnected); ok && m.CID == cid {
			n++
		}
	}
	return n
}

func relayed(pair string) bool { return strings.HasSuffix(pair, "/relay") }

func (b *browser) echoes(word string) {
	b.h.t.Helper()
	b.send(1, swsp.FlagDAT, append([]byte{0}, word...))
	if f := b.nextOn(1); string(f.Payload) != "\x01"+word {
		b.h.t.Fatalf("echo %q, want %q", f.Payload, word)
	}
}

// The answer without the candidates pion can put in it.
func withoutCandidates(sdp string) string {
	return candidateLine.ReplaceAllString(sdp, "")
}

var candidateLine = regexp.MustCompile("a=candidate:.*\r\n")

func TestARelayedConnectionMovesToADirectPathAndBack(t *testing.T) {
	for _, transport := range []string{"udp", "tcp"} {
		t.Run("the browser on its relay over "+transport, func(t *testing.T) { movesAndBack(t, transport) })
	}
}

func movesAndBack(t *testing.T, transport string) {
	parallel(t)
	var toRelay atomic.Int32
	wall := walled(t)
	h := newHarness(t, harnessOpts{cp: restartCP, fakeClock: true})
	b := h.establish(browserOpts{res: trmA, net: wall, browserICE: countedRelayServer(t, transport, &toRelay), mangleAnswer: withoutCandidates})
	if _, reset := b.open(1, terminalSYN(trmA)); reset != nil {
		t.Fatalf("stream refused: %+v", reset)
	}
	b.echoes("relayed")
	if p := h.pathOf(b); !relayed(p) {
		t.Fatalf("%s with none but the relay open", p)
	}

	wall.open.Store(true)
	waitFor(t, func() bool { return !relayed(h.pathOf(b)) }, "the move to the direct path")
	// wait-ok: what was under way at the move is to arrive before the count.
	time.Sleep(500 * time.Millisecond)
	before := toRelay.Load()
	// Longer than the library lets a pair go unanswered before it says disconnected.
	for i := range 70 {
		b.echoes(fmt.Sprint("direct", i))
		time.Sleep(100 * time.Millisecond) // wait-ok: a count over a time
	}
	if n := toRelay.Load() - before; n != 0 {
		t.Errorf("%d packets to the relay after the move", n)
	}

	wall.open.Store(false)
	waitFor(t, func() bool { return h.disconnected(b.cid) }, "the loss, as the machine sees it")
	h.askRestart(b, nil)
	b.pong(b.ping())
	waitFor(t, func() bool { return h.established(b.cid) == 2 }, "established after the restart")
	b.echoes("back")
	waitFor(t, func() bool { return relayed(h.pathOf(b)) }, "the relay again")

	// A path that comes and goes: moved each time, the session would stop at each loss until its
	// restarts were spent. Two looks of the library find a path and take it.
	checks := wall.checks.Load()
	wall.open.Store(true)
	for i := range 50 {
		b.echoes(fmt.Sprint("stays", i))
		if p := h.pathOf(b); !relayed(p) {
			t.Fatalf("%s, on a direct path again after losing one", p)
		}
		time.Sleep(100 * time.Millisecond) // wait-ok: nothing is to happen for a time
	}
	if n := wall.checks.Load() - checks; n != 0 {
		t.Errorf("%d checks for a direct path during the wait", n)
	}
	h.clock.Advance(directWait)
	waitFor(t, func() bool { return !relayed(h.pathOf(b)) }, "the move to the direct path after the wait")
	b.echoes("direct again")
	if n := h.established(b.cid); n != 2 {
		t.Errorf("established %d times: the move after the wait took a restart", n)
	}
}

// Without a hold on the relay, each opening whose direct path is the slower one would begin on it.
func TestADirectPathSlowerThanTheRelayWinsTheOpening(t *testing.T) {
	parallel(t)
	var toRelay atomic.Int32
	wall := walled(t)
	wall.open.Store(true)
	wall.lag = 100 * time.Millisecond
	h := newHarness(t, harnessOpts{})
	b := h.establish(browserOpts{res: trmA, net: wall, browserICE: countedRelayServer(t, "udp", &toRelay), mangleAnswer: withoutCandidates})
	if p := h.pathOf(b); relayed(p) {
		t.Errorf("%s, with a direct path 100 ms slower than the relay", p)
	}
}

func TestAnOpeningBeginsOnTheRelayAndMovesToADirectPathThatIsLate(t *testing.T) {
	for _, late := range []time.Duration{time.Second, 2100 * time.Millisecond, 4 * time.Second} {
		t.Run(late.String(), func(t *testing.T) {
			parallel(t)
			var toRelay atomic.Int32
			wall := walled(t)
			h := newHarness(t, harnessOpts{cp: restartCP})
			b := h.newBrowser(browserOpts{res: trmA, net: wall, browserICE: countedRelayServer(t, "udp", &toRelay), mangleAnswer: withoutCandidates})
			works := make(chan time.Time, 1)
			go func() {
				<-b.answered
				time.Sleep(late) // wait-ok: the time the direct path is not there
				works <- time.Now()
				wall.open.Store(true)
			}()
			if d := timeToOpen(t, b); d >= late {
				t.Fatalf("open %v after the answer: it waited for the direct path, there after %v", d, late)
			}
			h.expectEstablished(b.cid)
			b.handshake()
			if _, reset := b.open(1, terminalSYN(trmA)); reset != nil {
				t.Fatalf("stream refused: %+v", reset)
			}
			keys := 0
			waitFor(t, func() bool {
				b.echoes(fmt.Sprint("key", keys))
				keys++
				return !relayed(h.pathOf(b))
			}, "the move to the direct path")
			t.Logf("direct %v after the path worked, %d keys meanwhile", time.Since(<-works), keys)
			// wait-ok: what was under way at the move is to arrive before the count.
			time.Sleep(500 * time.Millisecond)
			before := toRelay.Load()
			for i := range 30 {
				b.echoes(fmt.Sprint("direct", i))
				time.Sleep(100 * time.Millisecond) // wait-ok: a count over a time
			}
			if n := toRelay.Load() - before; n != 0 {
				t.Errorf("%d packets to the relay after the move", n)
			}
			if established, offers := h.established(b.cid), len(h.offers(b.cid)); established != 1 || offers != 1 {
				t.Errorf("established %d times after %d offers: the move took a restart", established, offers)
			}
		})
	}
}

// stunServer tells who asks the address it asks from.
func stunServer(t *testing.T) string {
	t.Helper()
	c, err := net.ListenPacket("udp4", "0.0.0.0:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	go func() {
		b := make([]byte, 1500)
		for {
			n, from, err := c.ReadFrom(b)
			if err != nil {
				return
			}
			m := &stun.Message{Raw: b[:n]}
			if m.Decode() != nil {
				continue
			}
			a := from.(*net.UDPAddr)
			_, _ = c.WriteTo(stun.MustBuild(m, stun.BindingSuccess, &stun.XORMappedAddress{IP: a.IP, Port: a.Port}, stun.Fingerprint).Raw, from)
		}
	}()
	own, err := listAddresses()
	if err != nil {
		t.Fatal(err)
	}
	for _, i := range own {
		addresses, _ := i.Addrs()
		for _, a := range addresses {
			if p, err := netip.ParsePrefix(a.String()); err == nil && p.Addr().Is4() && !p.Addr().IsLoopback() {
				return fmt.Sprintf("stun:%s:%d", p.Addr(), c.LocalAddr().(*net.UDPAddr).Port)
			}
		}
	}
	t.Fatal("no address but loopback")
	return ""
}

// asReflexive names the browser's own address as a STUN server would have told it.
func asReflexive(c string) string {
	f := strings.Fields(c)
	if candidateType(c) != "host" {
		return c
	}
	f[7] = "srflx"
	return strings.Join(slices.Insert(f, 8, "raddr", "0.0.0.0", "rport", "0"), " ")
}

// The library's own weights leave such a connection on its relay. The second relay is one that no
// round trip would part from. The third browser's NAT lets every port through, so that the machine
// has more than one direct pair to stay on.
func TestARelayedConnectionMovesToADirectPathBetweenTwoNATs(t *testing.T) {
	for _, lag := range []struct {
		direct, relay time.Duration
		pair          string
	}{
		{40 * time.Millisecond, 50 * time.Millisecond, "pair srflx/srflx"},
		{150 * time.Millisecond, 0, "pair srflx/srflx"},
		{40 * time.Millisecond, 50 * time.Millisecond, "pair host/srflx"},
	} {
		t.Run(fmt.Sprintf("%s, %v away, the relay %v", lag.pair, lag.direct, lag.relay), func(t *testing.T) {
			parallel(t)
			var toRelay atomic.Int32
			wall := walled(t)
			wall.lag, wall.relayLag = lag.direct, lag.relay
			var dies atomic.Bool
			wall.arrived = func(b []byte) {
				if nominates(b) && dies.CompareAndSwap(true, false) {
					wall.open.Store(false)
				}
			}
			ask := []wire.ICEServer{{URLs: []string{stunServer(t)}}}
			h := newHarness(t, harnessOpts{cp: restartCP, fakeClock: true, hooks: hooks{onGathered: func(c *webrtc.ICECandidate) {
				if c.Typ == webrtc.ICECandidateTypeSrflx && lag.pair == "pair srflx/srflx" {
					wall.port.Store(int32(c.Port))
				}
			}}})
			b := h.establish(browserOpts{res: trmA, net: wall, ice: ask, browserICE: countedRelayServer(t, "udp", &toRelay),
				mangleAnswer: withoutCandidates, mangleCandidate: asReflexive})
			if _, reset := b.open(1, terminalSYN(trmA)); reset != nil {
				t.Fatalf("stream refused: %+v", reset)
			}
			keys := 0
			echo := func() { b.echoes(fmt.Sprint("key", keys)); keys++ }
			// Where every port is let through, a check can show an address the browser did not name.
			direct := func() bool {
				echo()
				p := h.pathOf(b)
				return p == lag.pair || p == "pair host/prflx"
			}
			through := func(d time.Duration, still func()) {
				for end := time.Now().Add(d); time.Now().Before(end); {
					echo()
					still()
				}
			}

			// A direct path that dies as it is asked for is not taken.
			dies.Store(true)
			wall.open.Store(true)
			waitFor(t, func() bool { echo(); return !dies.Load() }, "the direct path asked for")
			through(5*time.Second, func() {
				if p := h.pathOf(b); !relayed(p) || h.disconnected(b.cid) {
					t.Fatalf("%s, disconnected %v, by a direct path that stopped answering", p, h.disconnected(b.cid))
				}
			})

			wall.open.Store(true)
			waitFor(t, direct, "the move to the direct path")
			taken := &h.engine.conn(b.cid).path
			// wait-ok: what was under way at the move is to arrive before the count.
			time.Sleep(500 * time.Millisecond)
			pair, _ := taken.relayed()
			before := toRelay.Load()
			through(5*time.Second, func() {
				if now, _ := taken.relayed(); now != pair {
					t.Fatalf("on %v, and then on %v", pair, now)
				}
			})
			if n := toRelay.Load() - before; n != 0 {
				t.Errorf("%d packets to the relay after the move", n)
			}
			if established, offers := h.established(b.cid), len(h.offers(b.cid)); established != 1 || offers != 1 {
				t.Errorf("established %d times after %d offers: the move took a restart", established, offers)
			}

			wall.open.Store(false)
			waitFor(t, func() bool { return h.disconnected(b.cid) }, "the loss, as the machine sees it")
			h.askRestart(b, ask)
			b.pong(b.ping())
			waitFor(t, func() bool { return h.established(b.cid) == 2 }, "established after the restart")
			waitFor(t, func() bool { echo(); return relayed(h.pathOf(b)) }, "the relay again")
			wall.open.Store(true)
			h.clock.Advance(directWait)
			waitFor(t, direct, "the move to the direct path after the wait")
			if n := h.established(b.cid); n != 2 {
				t.Errorf("established %d times: the move after the wait took a restart", n)
			}
		})
	}
}

// The library alone never sees a path whose checks pass and whose data does not.
func TestALostDirectPathStopsTheOutputBriefly(t *testing.T) {
	for _, nat := range []bool{false, true} {
		for name, lose := range map[string]struct {
			after time.Duration
			how   func(w *walledNet, lost bool)
		}{
			"dies half a second after the move": {500 * time.Millisecond, func(w *walledNet, lost bool) { w.open.Store(!lost) }},
			"dies five seconds after the move":  {5 * time.Second, func(w *walledNet, lost bool) { w.open.Store(!lost) }},
			"loses what the machine sends":      {0, func(w *walledNet, lost bool) { w.dropsIn.Store(lost) }},
			"loses what the browser sends":      {0, func(w *walledNet, lost bool) { w.dropsOut.Store(lost) }},
		} {
			ends := "host/host"
			if nat {
				ends = "srflx/srflx"
			}
			t.Run(ends+" "+name, func(t *testing.T) {
				parallel(t)
				var toRelay atomic.Int32
				wall := walled(t)
				ask := []wire.ICEServer{}
				o := browserOpts{res: trmA, net: wall, browserICE: countedRelayServer(t, "udp", &toRelay), mangleAnswer: withoutCandidates}
				hk := hooks{}
				if nat {
					ask = []wire.ICEServer{{URLs: []string{stunServer(t)}}}
					o.ice, o.mangleCandidate = ask, asReflexive
					hk.onGathered = func(c *webrtc.ICECandidate) {
						if c.Typ == webrtc.ICECandidateTypeSrflx {
							wall.port.Store(int32(c.Port))
						}
					}
				}
				h := newHarness(t, harnessOpts{cp: restartCP, fakeClock: true, hooks: hk})
				b := h.establish(o)
				if _, reset := b.open(1, terminalSYN(trmA)); reset != nil {
					t.Fatalf("stream refused: %+v", reset)
				}
				lossesSeen := 0
				var longest, noticed time.Duration
				var died time.Time
				// Types a letter at a time as a page does, for as long as until is false.
				types := func(what string, until func() bool) {
					t.Helper()
					sent, began := time.Now(), time.Now()
					b.send(1, swsp.FlagDAT, []byte("\x00k"))
					for {
						select {
						case f := <-b.frames:
							if n := pingOf(f); n != "" {
								b.pong(n)
							}
							if f.StreamID == 1 {
								longest = max(longest, time.Since(sent))
								if until() {
									return
								}
								sent = time.Now()
								b.send(1, swsp.FlagDAT, []byte("\x00k"))
							}
						case <-time.After(20 * time.Millisecond):
						}
						if n := h.losses(b.cid); n > lossesSeen {
							lossesSeen = n
							if lose.after > 0 {
								noticed = max(noticed, time.Since(died))
							}
							h.askRestart(b, ask)
						}
						if time.Since(began) > 2*waitLong {
							t.Fatalf("%s: not after %v; on %s, the last letter %v ago", what, time.Since(began), h.pathOf(b), time.Since(sent))
						}
					}
				}
				wait := directWait
				for lost := range 2 {
					lose.how(wall, false)
					wall.open.Store(true)
					if lose.after == 0 {
						lose.how(wall, true)
					}
					// It can be on the direct path and off it again between two letters.
					moved := time.Time{}
					types("the move to the direct path", func() bool {
						if h.direct(b) && moved.IsZero() {
							moved = time.Now()
						}
						return !moved.IsZero() || h.losses(b.cid) > lost
					})
					types("the path's life", func() bool { return time.Since(moved) >= lose.after })
					if lose.after > 0 {
						died = time.Now()
						lose.how(wall, true)
					}
					types("the relay again", func() bool { return h.established(b.cid) == lost+2 && relayed(h.pathOf(b)) })
					h.clock.Advance(wait - time.Second)
					still := time.Now()
					types("the wait", func() bool { return time.Since(still) > 5*time.Second })
					if n := h.losses(b.cid); n != lost+1 {
						t.Fatalf("%d losses within the wait after loss %d", n, lost+1)
					}
					h.clock.Advance(time.Second)
					wait *= 2
				}
				t.Logf("noticed after %v, longest without output %v", noticed, longest)
				if noticed >= 5*time.Second {
					t.Errorf("the loss was noticed only after %v", noticed)
				}
				// The data channel repeats what was lost after 1, 3 and 7 s.
				if longest > 8*time.Second {
					t.Errorf("the output stood still for %v", longest)
				}
			})
		}
	}
}

func TestABrowserThatSleptIsOnItsDirectPathAtOnce(t *testing.T) {
	parallel(t)
	var toRelay atomic.Int32
	wall := walled(t)
	h := newHarness(t, harnessOpts{cp: restartCP, fakeClock: true})
	b := h.establish(browserOpts{res: trmA, net: wall, browserICE: countedRelayServer(t, "udp", &toRelay), mangleAnswer: withoutCandidates})
	wall.open.Store(true)
	waitFor(t, func() bool { return h.direct(b) }, "the direct path")
	// The worst moment: the engine has asked, and no acknowledgment comes.
	for controlType(b.next()) != "session.ping" {
	}
	wall.open.Store(false)
	waitFor(t, func() bool { return h.disconnected(b.cid) }, "the loss")
	wall.open.Store(true)
	h.askRestart(b, nil)
	b.pong(b.ping())
	waitFor(t, func() bool { return h.established(b.cid) == 2 }, "established after the restart")
	waitFor(t, func() bool { return h.direct(b) }, "the direct path with no wait")
}

// The path drops data and then dies, so that the engine's proof fails and the library's silence is up
// right after it. The other way round, a path that was silent passes checks again and no data.
func TestOneLossAsksForOneRestart(t *testing.T) {
	for _, silenceFirst := range []bool{false, true} {
		t.Run(fmt.Sprint("silence first ", silenceFirst), func(t *testing.T) {
			parallel(t)
			var toRelay atomic.Int32
			wall := walled(t)
			h := newHarness(t, harnessOpts{cp: restartCP, fakeClock: true})
			b := h.establish(browserOpts{res: trmA, net: wall, browserICE: countedRelayServer(t, "udp", &toRelay), mangleAnswer: withoutCandidates})
			wall.open.Store(true)
			waitFor(t, func() bool { return h.direct(b) }, "the direct path")
			hc := h.engine.conn(b.cid)
			silence := func() {
				wall.open.Store(false)
				waitFor(t, func() bool { return hc.pc.ICEConnectionState() == webrtc.ICEConnectionStateDisconnected }, "the library's silence")
			}
			proof := func() {
				wall.dropsIn.Store(true)
				wall.dropsOut.Store(true)
				wall.open.Store(true)
				waitFor(t, func() bool { return hc.path.keepsOff() }, "the engine's proof")
			}
			first, second := proof, silence
			if silenceFirst {
				first, second = silence, proof
			}
			first()
			waitFor(t, func() bool { return h.losses(b.cid) == 1 }, "the loss")
			told := time.Now()
			second()
			if took := time.Since(told); took < disconnectedEvery && h.losses(b.cid) != 1 {
				t.Errorf("%d losses told within %v", h.losses(b.cid), took)
			}
			if _, wait := hc.path.waiting(); wait != directWait {
				t.Errorf("the wait after one loss is %v", wait)
			}
			// Nobody restarted it: the path is lost still when it can be told again.
			waitFor(t, func() bool { return h.losses(b.cid) == 2 }, "the later loss")
			if took := time.Since(told); took < disconnectedEvery {
				t.Errorf("a second loss told after %v", took)
			}
			before := h.losses(b.cid)
			h.askRestart(b, nil)
			b.pong(b.ping())
			waitFor(t, func() bool { return h.established(b.cid) == 2 && relayed(h.pathOf(b)) }, "the relay after one restart")
			if n := h.losses(b.cid); n != before {
				t.Errorf("%d more losses told during the restart", n-before)
			}
		})
	}
}

// A proof can fail on a path that works, as where many packets are lost. With no relay that carries
// anything, that path is all there is.
func TestAPathThatWorksOutlivesAFailedProofWithNoRelay(t *testing.T) {
	for name, relay := range map[string]struct {
		before int // restarts without one
		dead   bool
	}{"none since the restart before": {before: 1}, "none from this restart on": {}, "one that carries nothing": {dead: true}} {
		t.Run(name, func(t *testing.T) {
			parallel(t)
			var toRelay atomic.Int32
			wall := walled(t)
			h := newHarness(t, harnessOpts{cp: restartCP, fakeClock: true})
			servers, server := relayServer(t, "udp", &toRelay)
			b := h.establish(browserOpts{res: trmA, net: wall, browserICE: servers, mangleAnswer: withoutCandidates})
			if _, reset := b.open(1, terminalSYN(trmA)); reset != nil {
				t.Fatalf("stream refused: %+v", reset)
			}
			wall.open.Store(true)
			direct := func() bool { return h.direct(b) }
			waitFor(t, direct, "the direct path")
			hc := h.engine.conn(b.cid)
			server.dead.Store(relay.dead)
			conf := b.pc.GetConfiguration()
			if !relay.dead {
				conf.ICEServers = nil
			}
			if err := b.pc.SetConfiguration(conf); err != nil {
				t.Fatal(err)
			}
			restart := func() {
				t.Helper()
				hc.mu.Lock()
				hc.restartAt = time.Time{} // as if the last were long ago
				hc.mu.Unlock()
				n := h.established(b.cid)
				h.askRestart(b, nil)
				if relay.dead {
					waitFor(t, func() bool {
						offered := len(h.offers(b.cid)) == n+1
						hc.mu.Lock()
						defer hc.mu.Unlock()
						return offered && hc.remoteDone
					}, "the browser's candidates")
					if !hc.path.hasRelay() {
						t.Fatal("no relay among them")
					}
					h.clock.Advance(silentFor)
				}
				b.pong(b.ping())
				waitFor(t, func() bool { return h.established(b.cid) == n+1 && direct() }, "the direct path after the restart")
			}
			for range relay.before {
				restart()
			}
			hc.path.lostData()
			go hc.onDisconnected()
			restart()
			h.clock.Advance(31 * time.Second)
			b.echoes("still there")
		})
	}
}

// The restart ends once the browser has answered its ping: a probe of the new path before that would
// be judged while the connection is already being mended.
func TestAPathIsNotProvedDuringARestart(t *testing.T) {
	parallel(t)
	h, b, _ := directOnly(t)
	h.askRestart(b, nil)
	ping := b.ping()
	proved := func(within time.Duration) bool {
		for end := time.After(within); ; {
			select {
			case f := <-b.frames:
				if string(f.Payload) == `{"type":"session.ping"}` {
					return true
				}
			case <-end:
				return false
			}
		}
	}
	waitFor(t, func() bool { return h.direct(b) }, "the direct path of the restart")
	if proved(directProof * 3 / 2) {
		t.Error("the path was probed before the restart was over")
	}
	b.pong(ping)
	if !proved(waitLong) {
		t.Error("the path is not probed after the restart")
	}
}

// A loss told too soon after the last is held for seconds. The path can be well again by then, and
// is to be proved meanwhile.
func TestTheProofGoesOnWhileALossIsHeld(t *testing.T) {
	parallel(t)
	h, b, wall := directOnly(t)
	hc := h.engine.conn(b.cid)
	hc.mu.Lock()
	hc.disconnectedAt = time.Now().Add(disconnectedEvery)
	hc.mu.Unlock()
	wall.dropsIn.Store(true)
	waitFor(t, func() bool { _, wait := hc.path.waiting(); return wait > 0 }, "the failed proof")
	wall.dropsIn.Store(false)
	well := time.Now()
	// The one that was lost is repeated, and then the next comes.
	for probes := 0; probes < 2; {
		if f := b.next(); string(f.Payload) == `{"type":"session.ping"}` {
			probes++
		}
	}
	if took := time.Since(well); took > disconnectedEvery {
		t.Errorf("the next proof came %v after the path was well", took)
	}
	if n := h.losses(b.cid); n != 0 {
		t.Errorf("%d losses told of a path that is well again", n)
	}
}

func TestChecksPassOnlyWhereNoneWasMissedSince(t *testing.T) {
	p := newPath()
	p.hears()
	asked := time.Now()
	if p.hears(); !p.checksPassSince(asked) {
		t.Error("two checks right after each other do not pass")
	}
	silent := func() { p.heard.Add(-int64(directProof/2 + time.Millisecond)) }
	if silent(); p.checksPassSince(asked) {
		t.Error("checks pass on a path gone silent")
	}
	if p.hears(); p.checksPassSince(asked) {
		t.Error("checks pass though the path was silent for a part of the time")
	}
	if !p.checksPassSince(time.Now()) {
		t.Error("checks do not pass once the path is heard from again")
	}
}

func (p *path) keepsOff() bool {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return len(p.deaf) > 0
}

func (p *path) hasRelay() bool {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return len(p.relays) > 0
}

func (p *path) waiting() (until, wait time.Duration) {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.until, p.wait
}

func pingOf(f swsp.Frame) string {
	var m struct{ Type, N string }
	if f.StreamID != 0 || json.Unmarshal(f.Payload, &m) != nil || m.Type != "session.ping" {
		return ""
	}
	return m.N
}

// Such a browser's address is known only by its checks. The planted order of the second: the
// relay's candidate comes once its address is already in use.

// directOnly is a terminal on a direct path that the wall can cut, and no other path.
func directOnly(t *testing.T) (*harness, *browser, *walledNet) {
	t.Helper()
	wall := walled(t)
	wall.open.Store(true)
	h := newHarness(t, harnessOpts{cp: restartCP})
	b := h.establish(browserOpts{res: trmA, net: wall})
	if _, reset := b.open(1, terminalSYN(trmA)); reset != nil {
		t.Fatalf("stream refused: %+v", reset)
	}
	b.echoes("direct")
	return h, b, wall
}

func TestASilentPathIsLostAfterTwoSecondsAndGivenUpAfterThirty(t *testing.T) {
	parallel(t)
	h, b, wall := directOnly(t)
	wall.open.Store(false)
	silent := time.Now()
	waitFor(t, func() bool { return h.disconnected(b.cid) }, "the loss, as the machine sees it")
	if d := time.Since(silent); d < 1900*time.Millisecond || d > 3500*time.Millisecond {
		t.Errorf("lost after %v of silence, want 2 s and one look", d)
	}
	for h.engine.conn(b.cid) != nil && time.Since(silent) < 32*time.Second {
		time.Sleep(10 * time.Millisecond)
	}
	if d := time.Since(silent); d < 29500*time.Millisecond || d > 32*time.Second {
		t.Errorf("given up after %v of silence, want 30 s", d)
	}
}

func (h *harness) iceState(b *browser) webrtc.ICEConnectionState {
	hc := h.engine.conn(b.cid)
	if hc == nil {
		return webrtc.ICEConnectionStateClosed
	}
	hc.mu.Lock()
	defer hc.mu.Unlock()
	return hc.pc.ICEConnectionState()
}

func (h *harness) restartAfterLoss(b *browser, wall *walledNet, losses int) (reported time.Time) {
	h.t.Helper()
	waitFor(h.t, func() bool { return h.losses(b.cid) == losses }, fmt.Sprint("the report of loss ", losses))
	reported = time.Now()
	wall.open.Store(true)
	h.askRestart(b, nil)
	b.pong(b.ping())
	waitFor(h.t, func() bool { return h.established(b.cid) == losses+1 }, fmt.Sprint("established after loss ", losses))
	return reported
}

func TestALossSoonAfterAnotherIsReported(t *testing.T) {
	for _, works := range []time.Duration{0, 500 * time.Millisecond, time.Second, 2 * time.Second, 3 * time.Second, 4 * time.Second} {
		t.Run(fmt.Sprint("the path works for ", works), func(t *testing.T) {
			parallel(t)
			h, b, wall := directOnly(t)
			wall.open.Store(false)
			first := h.restartAfterLoss(b, wall, 1)
			time.Sleep(works) // wait-ok: the time the path works
			wall.open.Store(false)
			second := h.restartAfterLoss(b, wall, 2)
			if d := second.Sub(first); d < disconnectedEvery {
				t.Errorf("reported %v after the first, which the control plane drops", d)
			}
			b.echoes("the same connection")
		})
	}
}

// The page and the control plane refuse a second restart within 5 s, whatever the first was for.
func TestALossSoonAfterARestartForAnotherReasonIsReported(t *testing.T) {
	for _, c := range []struct {
		name  string
		first func(h *harness, b *browser)
	}{
		{"signaling came back", func(*harness, *browser) {}},
		{"the engine's own word on a path that passes checks", func(h *harness, b *browser) {
			h.engine.conn(b.cid).onDisconnected()
			waitFor(h.t, func() bool { return h.losses(b.cid) == 1 }, "the first word")
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			parallel(t)
			h, b, wall := directOnly(t)
			c.first(h, b)
			told := h.losses(b.cid)
			restarted := time.Now()
			h.askRestart(b, nil)
			b.pong(b.ping())
			waitFor(t, func() bool { return h.established(b.cid) == 2 }, "established after the restart")
			wall.open.Store(false)
			waitFor(t, func() bool { return h.losses(b.cid) == told+1 }, "the report of the loss")
			if d := time.Since(restarted); d < disconnectedEvery {
				t.Errorf("reported %v after the restart, which refuses another", d)
			}
			wall.open.Store(true)
			h.askRestart(b, nil)
			b.pong(b.ping())
			waitFor(t, func() bool { return h.established(b.cid) == 3 }, "established again")
			b.echoes("the same connection")
		})
	}
}

// No restart is asked for in between, as when the page has none left to ask for.
func TestSilenceSoonAfterAnotherWordIsReported(t *testing.T) {
	parallel(t)
	h, b, wall := directOnly(t)
	h.engine.conn(b.cid).onDisconnected()
	waitFor(t, func() bool { return h.losses(b.cid) == 1 }, "the first word")
	wall.open.Store(false)
	waitFor(t, func() bool { return h.losses(b.cid) == 2 }, "the silence")
}

// The path is back for less than the restart's round trip takes.
func TestALossDuringARestartBeginsAnother(t *testing.T) {
	parallel(t)
	h, b, wall := directOnly(t)
	wall.open.Store(false)
	waitFor(t, func() bool { return h.losses(b.cid) == 1 }, "the first loss")
	wall.open.Store(true)
	h.askRestart(b, nil)
	first := b.ping()
	// The ping comes over a path that the library has not taken yet, and it tells only of the loss of one it has.
	waitFor(t, func() bool { return h.engine.conn(b.cid).pc.ICEConnectionState() == webrtc.ICEConnectionStateConnected }, "the path of the restart")
	wall.open.Store(false)
	waitFor(t, func() bool { return h.losses(b.cid) == 2 }, "the loss during the restart")
	wall.open.Store(true)
	h.askRestart(b, nil)
	again := b.ping()
	if again != first {
		t.Error("the second ping is another, and the browser answers only the first to come")
	}
	b.pong(again)
	waitFor(t, func() bool { return h.established(b.cid) == 2 }, "established after the second restart")
	b.echoes("the same connection")
}

func TestALatePongOfTheFirstRestartDoesNotCompleteTheSecond(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{cp: restartCP})
	b := h.establish(browserOpts{res: trmA})
	h.askRestart(b, nil)
	first := b.ping()
	hc := h.engine.conn(b.cid)
	hc.mu.Lock()
	hc.restartAt = hc.restartAt.Add(-restartEvery)
	hc.mu.Unlock()
	b.o.noAnswer = true
	h.askRestart(b, nil)
	waitFor(t, func() bool { return len(h.offers(b.cid)) == 3 }, "the second restart's offer")
	// Read before the second restart took the path away, and handled after.
	hc.onPong(first)
	// wait-ok: the assertion is that nothing completes it during the wait.
	time.Sleep(300 * time.Millisecond)
	if n := h.established(b.cid); n != 1 {
		t.Fatalf("established %d times: the second restart was not answered", n)
	}
}

// secondLossWaits is a connection whose path was lost twice, the second time too soon to be told.
func secondLossWaits(t *testing.T) (*harness, *browser, *walledNet) {
	t.Helper()
	h, b, wall := directOnly(t)
	state := func(want webrtc.ICEConnectionState) func() bool {
		return func() bool { return h.iceState(b) == want }
	}
	wall.open.Store(false)
	waitFor(t, func() bool { return h.disconnected(b.cid) }, "the first loss")
	wall.open.Store(true)
	waitFor(t, state(webrtc.ICEConnectionStateConnected), "the path again")
	wall.open.Store(false)
	waitFor(t, state(webrtc.ICEConnectionStateDisconnected), "the second loss")
	return h, b, wall
}

func TestALossThatIsOverBeforeItsReportIsNotReported(t *testing.T) {
	parallel(t)
	h, b, wall := secondLossWaits(t)
	wall.open.Store(true)
	time.Sleep(disconnectedAgain) // wait-ok: nothing is to be sent for a time
	if n := h.losses(b.cid); n != 1 {
		t.Errorf("%d losses reported, want the first alone", n)
	}
	b.echoes("never restarted")
}

func TestALossIsNotReportedOnceTheConnectionIsClosed(t *testing.T) {
	parallel(t)
	h, b, _ := secondLossWaits(t)
	h.engine.conn(b.cid).close(closePeer)
	time.Sleep(disconnectedAgain) // wait-ok: nothing is to be sent for a time
	if n := h.losses(b.cid); n != 1 {
		t.Errorf("%d losses reported, want the first alone", n)
	}
}

func TestAStallShorterThanTheSilenceOfALostPathIsNoLoss(t *testing.T) {
	parallel(t)
	h, b, wall := directOnly(t)
	wall.open.Store(false)
	time.Sleep(1500 * time.Millisecond) // wait-ok: the planted stall
	wall.open.Store(true)
	b.echoes("after the stall")
	if h.disconnected(b.cid) {
		t.Error("a path that stalled for 1.5 s counts as lost")
	}
}

// By round trip and kind the library would leave such a browser on a relay close to it. The
// planted order of the second: the relay's candidate comes once its address is already in use.
func TestARelayedConnectionMovesToABrowserHiddenBehindAnMDNSName(t *testing.T) {
	for name, browser := range map[string]struct {
		late time.Duration
		lost bool
	}{"": {}, "its relay's candidate late": {late: time.Second}, "after a lost direct path": {lost: true}} {
		t.Run(name, func(t *testing.T) {
			parallel(t)
			var toRelay atomic.Int32
			wall := walled(t)
			wall.lag = 5 * time.Millisecond
			wall.outward.Store(true)
			last := make(chan struct{})
			h := newHarness(t, harnessOpts{cp: restartCP, fakeClock: true})
			b := h.establish(browserOpts{
				res: trmA, net: wall, browserICE: countedRelayServer(t, "udp", &toRelay), mangleAnswer: withoutCandidates, last: last,
				mangleCandidate: func(c string) string {
					switch f := strings.Fields(c); {
					case candidateType(c) == "relay":
						time.Sleep(browser.late) // wait-ok: the planted order
						return c
					default:
						f[4] = "0a1b2c3d4e5f60718293a4b5c6d7e8f9.local"
						return strings.Join(f, " ")
					}
				},
			})
			relay := func() bool { _, relayed := h.engine.conn(b.cid).path.relayed(); return relayed }
			waitFor(t, relay, "a path over the relay, known as one")
			close(last)
			wall.open.Store(true)
			waitFor(t, func() bool { return !relay() }, "the move to the direct path")
			if !browser.lost {
				return
			}
			wall.outward.Store(false)
			wall.open.Store(false)
			waitFor(t, func() bool { return h.disconnected(b.cid) }, "the loss, as the machine sees it")
			wall.outward.Store(true)
			h.askRestart(b, nil)
			b.pong(b.ping())
			waitFor(t, relay, "the relay again")
			wall.open.Store(true)
			h.clock.Advance(directWait)
			waitFor(t, func() bool { return !relay() }, "the move to the direct path after the wait")
		})
	}
}

// An address is taken for the browser's own when the browser has sent its last candidate without
// naming it. That of the round before says nothing of a restart's.
func TestARestartWaitsForItsOwnLastCandidate(t *testing.T) {
	parallel(t)
	last := make(chan struct{}, 1)
	last <- struct{}{}
	h := newHarness(t, harnessOpts{cp: restartCP})
	b := h.establish(browserOpts{res: trmA, last: last})
	hc := h.engine.conn(b.cid)
	done := func() bool {
		hc.mu.Lock()
		defer hc.mu.Unlock()
		return hc.remoteDone
	}
	waitFor(t, done, "the browser's last candidate")
	h.askRestart(b, nil)
	b.pong(b.ping())
	if done() {
		t.Error("the restart has its last candidate before the browser sent it")
	}
	last <- struct{}{}
	waitFor(t, done, "the restart's last candidate")
	if hc.path.wait != 0 {
		t.Error("a restart of a path that works counts as its loss")
	}
}

// The library checks every pair for as long as the connection lives, and each address of the
// machine makes one with the relay.
func TestOnlyTheChosenPairUsesTheRelay(t *testing.T) {
	parallel(t)
	own, err := listAddresses()
	if err != nil {
		t.Fatal(err)
	}
	var many []*transport.Interface
	for range 20 {
		many = append(many, own...)
	}
	var toRelay atomic.Int32
	h := newHarness(t, harnessOpts{hooks: hooks{listAddresses: func() ([]*transport.Interface, error) { return many, nil }}})
	b := h.establish(browserOpts{res: trmA, net: walled(t), browserICE: countedRelayServer(t, "udp", &toRelay), mangleAnswer: withoutCandidates})
	if p := h.pathOf(b); !relayed(p) {
		t.Fatalf("%s with none but the relay open", p)
	}
	time.Sleep(time.Second) // wait-ok: what the opening sent is to arrive before the count
	before := toRelay.Load()
	time.Sleep(6 * time.Second) // wait-ok: a count over a time
	// A look every 500 ms, and the answers to the browser's of every 2 s.
	if n := toRelay.Load() - before; n < 10 || n > 20 {
		t.Errorf("%d packets to the relay in 6 s of an idle connection, want 10 to 20", n)
	}
}

// Holding a packet back is worth something only if none leaves by another way: a library that
// sent one past WriteToAddrPort would reach the relay again.
func TestEveryPacketToABrowserGoesThroughTheConnectionsNetwork(t *testing.T) {
	parallel(t)
	var mu sync.Mutex
	sent, kinds, past := map[string]bool{}, map[string]int{}, 0
	wall := walled(t)
	wall.open.Store(true)
	wall.arrived = func(b []byte) {
		mu.Lock()
		defer mu.Unlock()
		if !sent[string(b)] {
			past++
		}
		switch {
		case isCheck(b):
			kinds["check"]++
		case stun.IsMessage(b):
			kinds["answer"]++
		default:
			kinds["data"]++
		}
	}
	h := newHarness(t, harnessOpts{hooks: hooks{onSend: func(b []byte, _ netip.AddrPort) {
		mu.Lock()
		defer mu.Unlock()
		sent[string(b)] = true
	}}})
	b := h.establish(browserOpts{res: trmA, net: wall})
	if _, reset := b.open(1, terminalSYN(trmA)); reset != nil {
		t.Fatalf("stream refused: %+v", reset)
	}
	b.echoes("through")
	mu.Lock()
	defer mu.Unlock()
	if past > 0 || kinds["check"] == 0 || kinds["answer"] == 0 || kinds["data"] == 0 {
		t.Errorf("%d packets came past the connection's network; of %v each kind is wanted", past, kinds)
	}
}

func TestWhatIsHeldBack(t *testing.T) {
	at := netip.MustParseAddrPort
	home, other := at("192.168.1.5:5000"), at("172.17.0.1:5001")
	relay, relay2, direct, direct2 := at("203.0.113.9:3478"), at("203.0.113.9:3479"), at("198.51.100.7:6000"), at("198.51.100.7:6001")
	build := func(s ...stun.Setter) []byte {
		return stun.MustBuild(append([]stun.Setter{stun.TransactionID}, s...)...).Raw
	}
	check := build(stun.BindingRequest, stun.NewUsername("a:b"))
	answer := build(stun.BindingSuccess)
	question := build(stun.BindingRequest)
	data := []byte{23, 254, 253}
	for _, c := range []struct {
		name     string
		pair     pathPair
		b        []byte
		from, to netip.AddrPort
		want     bool
	}{
		{"no pair yet: a check to the relay", pathPair{}, check, home, relay, false},
		{"direct: data to the relay", pathPair{local: home, remote: direct}, data, home, relay, true},
		{"direct: an answer to the relay", pathPair{local: home, remote: direct}, answer, home, relay, true},
		{"direct: a check to the relay", pathPair{local: home, remote: direct}, check, home, relay, true},
		{"direct: a check of the pair", pathPair{local: home, remote: direct}, check, home, direct, false},
		{"direct: data of the pair", pathPair{local: home, remote: direct}, data, home, direct, false},
		{"direct: a check of another direct pair", pathPair{local: home, remote: direct}, check, other, direct2, true},
		{"direct: an answer on another direct pair", pathPair{local: home, remote: direct}, answer, other, direct2, false},
		{"direct from a socket not known: a check of the pair", pathPair{remote: direct}, check, home, direct, false},
		{"relayed: data", pathPair{local: home, remote: relay, relay: true}, data, home, relay, false},
		{"relayed: a check of the pair", pathPair{local: home, remote: relay, relay: true}, check, home, relay, false},
		{"relayed: a check of the relay from another address", pathPair{local: home, remote: relay, relay: true}, check, other, relay, true},
		{"relayed: a check of another relay", pathPair{local: home, remote: relay, relay: true}, check, home, relay2, true},
		{"relayed: an answer to another relay", pathPair{local: home, remote: relay, relay: true}, answer, home, relay2, false},
		{"relayed: a check for a direct path", pathPair{local: home, remote: relay, relay: true}, check, other, direct, false},
		{"a relay the library takes for direct: a check for a direct path", pathPair{local: home, remote: relay}, check, home, direct, false},
		{"a relay the library takes for direct: an answer to another relay", pathPair{local: home, remote: relay}, answer, home, relay2, false},
		{"direct: a question to a STUN server", pathPair{local: home, remote: direct}, question, home, direct2, false},
	} {
		p := &path{now: new(fakeClock).Now, pair: c.pair, round: round{relays: map[netip.AddrPort]bool{relay: true, relay2: true}}}
		if got := p.holdsBack(c.b, c.from, c.to); got != c.want {
			t.Errorf("%s: held back %v, want %v", c.name, got, c.want)
		}
	}
	waiting := &path{now: new(fakeClock).Now, pair: pathPair{local: home, remote: relay, relay: true}, until: directWait}
	for _, c := range []struct {
		name string
		b    []byte
		want bool
	}{
		{"a check for a direct path", check, true},
		{"an answer on a direct path", answer, false},
	} {
		if got := waiting.holdsBack(c.b, other, direct); got != c.want {
			t.Errorf("relayed after a lost direct path: %s: held back %v, want %v", c.name, got, c.want)
		}
	}
}

// The planted order: the library takes a relay's address for a direct one, and its candidate comes
// after.
func TestARelaysCandidateShowsThePathToBeRelayed(t *testing.T) {
	relay := "candidate:1 1 udp 16777215 203.0.113.9 3478 typ relay raddr 0.0.0.0 rport 0"
	p := &path{pair: pathPair{remote: candidateAddrPort(relay)}}
	for _, c := range []string{"typ relay", "candidate:1 1 udp 1 203.0.113.9 99999 typ relay", strings.Replace(relay, "3478", "3479", 1)} {
		p.addRelay(candidateAddrPort(c))
		if _, relayed := p.relayed(); relayed {
			t.Errorf("relayed by the candidate %q", c)
		}
	}
	p.addRelay(candidateAddrPort(relay))
	if _, relayed := p.relayed(); !relayed {
		t.Error("not relayed after its candidate")
	}
}

// aPath is a path that direct, relay and none change as the library would.
type aPath struct {
	*path
	clock *fakeClock
}

var (
	pathHome   = netip.MustParseAddrPort("192.168.1.5:5000")
	pathDirect = netip.MustParseAddrPort("198.51.100.7:6000")
	pathRelay  = netip.MustParseAddrPort("203.0.113.9:3478")
)

func newPath() aPath {
	c := &fakeClock{}
	return aPath{&path{now: c.Now, round: round{relays: map[netip.AddrPort]bool{pathRelay: true}}}, c}
}

func (p aPath) direct() { p.take(pathPair{local: pathHome, remote: pathDirect}) }
func (p aPath) relay()  { p.take(pathPair{local: pathHome, remote: pathRelay, relay: true}) }
func (p aPath) none()   { p.take(pathPair{}); p.restarted() }

func (p aPath) looks() bool {
	check := stun.MustBuild(stun.TransactionID, stun.BindingRequest, stun.NewUsername("a:b")).Raw
	return !p.holdsBack(check, pathHome, pathDirect)
}

// lose is a direct path that dies and the restart that comes back on the relay.
func (p aPath) lose() {
	p.disconnected()
	p.none()
	p.relay()
}

// waited is how long after its loss a direct path is looked for again, to the second.
func (p aPath) waited(t *testing.T) time.Duration {
	t.Helper()
	for d := time.Duration(0); d <= time.Hour; d += time.Second {
		if p.looks() {
			return d
		}
		p.clock.Advance(time.Second)
	}
	t.Fatal("no direct path is looked for in an hour")
	return 0
}

func TestOnlyALostDirectPathIsWaitedFor(t *testing.T) {
	p := newPath()
	p.relay()
	p.lose()
	if !p.looks() {
		t.Error("the relay's loss holds back the search for a direct path")
	}
	p.direct()
	p.none()
	p.relay()
	if !p.looks() {
		t.Error("a restart of a path that works holds back the search for a direct path")
	}
	p.direct()
	p.disconnected()
	p.none()
	if !p.looks() {
		t.Error("the restart after a loss does not look for a direct path")
	}
	p.relay()
	if p.looks() {
		t.Error("a direct path is looked for at once after one was lost")
	}
}

func TestARestartAfterLostDataKeepsOffThePath(t *testing.T) {
	check := stun.MustBuild(stun.TransactionID, stun.BindingRequest, stun.NewUsername("a:b")).Raw
	elsewhere := netip.MustParseAddrPort("198.51.100.8:6000")
	p := newPath()
	p.direct()
	p.clock.Advance(time.Minute)
	p.lostData()
	p.none()
	if p.looks() {
		t.Error("the restart takes the path that lost data")
	}
	if p.holdsBack(check, pathHome, elsewhere) {
		t.Error("the restart keeps off a browser that is on another network")
	}
	if p.holdsBack(check, pathHome, pathRelay) {
		t.Error("the restart keeps off the relay")
	}
	p.addRelay(pathRelay)
	p.allNamed()
	if p.looks() {
		t.Error("the restart takes the path that lost data, with a relay to go to")
	}
	p.clock.Advance(silentFor - time.Second)
	p.candidateCame()
	p.clock.Advance(silentFor - time.Second)
	if p.looks() {
		t.Error("the restart takes the path that lost data before the relay had its time")
	}
	p.clock.Advance(time.Second)
	if !p.looks() {
		t.Error("the restart keeps off the only path once the relay had its time")
	}

	p = newPath()
	p.direct()
	p.lostData()
	p.none()
	p.allNamed()
	if !p.looks() {
		t.Error("the restart keeps off the only path once no relay can come")
	}

	p = newPath()
	p.direct()
	p.lostData()
	p.none()
	p.clock.Advance(silentFor)
	if !p.looks() {
		t.Error("the restart waits for as long as a browser asks for a relay in vain")
	}

	p = newPath()
	p.path.relays = nil
	p.direct()
	p.lostData()
	p.none()
	if !p.looks() {
		t.Error("with no relay the restart has no path at all")
	}
}

func TestTheRelaysPairsAreFarAndForgottenAfterARestart(t *testing.T) {
	remote, err := ice.NewCandidateRelay(&ice.CandidateRelayConfig{Network: "udp4", Address: pathRelay.Addr().String(), Port: int(pathRelay.Port()), Component: 1})
	if err != nil {
		t.Fatal(err)
	}
	p := newPath()
	p.relay()
	p.checked(&ice.CandidatePair{Remote: remote})
	if len(p.overRelay) != 1 {
		t.Fatalf("%d pairs over the relay, want 1", len(p.overRelay))
	}
	p.relaysAreFar()
	for pair := range p.overRelay {
		if ns := pair.CurrentRoundTripTime() * float64(time.Second); ns >= 1<<63 {
			t.Errorf("a round trip of %g ns is no duration once the library has turned it back", ns)
		}
	}
	p.none()
	if len(p.overRelay) != 0 {
		t.Error("a pair of before the restart is kept for as long as the connection lives")
	}
}

func TestAWaitRunsOnlyFromALoss(t *testing.T) {
	p := newPath()
	for range 4 {
		p.direct()
		p.lose()
		p.waited(t)
	}
	p.direct()
	p.clock.Advance(10 * time.Second)
	p.none()
	p.relay()
	if got := p.waited(t); got != 0 {
		t.Errorf("after a restart that was no loss: looked for again after %s, want at once", got)
	}
	p.direct()
	p.none()
	p.direct()
	p.lose()
	if got := p.waited(t); got != directWaitMost {
		t.Errorf("the next loss: looked for again after %s, want %s", got, directWaitMost)
	}
}

func TestTheWaitForADirectPathDoublesUpToFiveMinutes(t *testing.T) {
	p := newPath()
	for i, want := range []time.Duration{30, 60, 120, 240, 300, 300, 300} {
		p.direct()
		p.lose()
		if got := p.waited(t); got != want*time.Second {
			t.Errorf("loss %d: looked for again after %s, want %s", i+1, got, want*time.Second)
		}
	}
}

func TestADirectPathThatHeldClearsTheWait(t *testing.T) {
	for _, c := range []struct {
		name string
		held func(aPath)
		want time.Duration
	}{
		{"held for 5 minutes", func(p aPath) { p.clock.Advance(5 * time.Minute) }, 30 * time.Second},
		{"held for a second less", func(p aPath) { p.clock.Advance(5*time.Minute - time.Second) }, 2 * time.Minute},
		{"held for 5 minutes, then restarted by signaling", func(p aPath) {
			p.clock.Advance(5 * time.Minute)
			p.none()
			p.direct()
		}, 30 * time.Second},
		{"lost, back by itself, and held for a second less", func(p aPath) {
			p.clock.Advance(time.Minute)
			p.disconnected()
			p.clock.Advance(5*time.Minute - time.Second)
		}, 4 * time.Minute},
	} {
		p := newPath()
		for range 2 {
			p.direct()
			p.lose()
			p.waited(t)
		}
		p.direct()
		c.held(p)
		p.lose()
		if got := p.waited(t); got != c.want {
			t.Errorf("%s: looked for again after %s, want %s", c.name, got, c.want)
		}
	}
}

// Each loss is a restart, and the control plane gives a connection 6 in 5 minutes.
func TestAPathThatKeepsFailingSpendsFourRestartsInFiveMinutes(t *testing.T) {
	p := newPath()
	losses := 0
	for p.direct(); p.clock.Now() < 5*time.Minute; p.direct() {
		p.clock.Advance(silentFor)
		p.lose()
		losses++
		p.waited(t)
	}
	if losses != 4 {
		t.Errorf("%d losses in 5 minutes, want 4", losses)
	}
}

func TestASecondCheckOfOneLookIsNotSent(t *testing.T) {
	to, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = to.Close() })
	remote := to.LocalAddr().(*net.UDPAddr).AddrPort()
	sent := 0
	n := pathNet{path: &path{pair: pathPair{remote: remote}}, onSend: func([]byte, netip.AddrPort) { sent++ }}
	c, err := n.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	check := []stun.Setter{stun.TransactionID, stun.BindingRequest, stun.NewUsername("a:b")}
	useCandidate := stun.RawAttribute{Type: stun.AttrUseCandidate}
	plain, nomination := stun.MustBuild(check...).Raw, stun.MustBuild(append(check, useCandidate)...).Raw
	for _, step := range []struct {
		name string
		b    []byte
		wait time.Duration
		want int
	}{
		{"a check", plain, 0, 1},
		{"a second one", plain, 0, 1},
		{"data", []byte{23, 254, 253}, 0, 2},
		{"a nomination", nomination, 0, 3},
		{"the next look's", plain, sameLook, 4},
	} {
		time.Sleep(step.wait) // wait-ok: the time between two looks is what is tested
		if _, err := c.WriteTo(step.b, net.UDPAddrFromAddrPort(remote)); err != nil {
			t.Fatal(err)
		}
		if sent != step.want {
			t.Errorf("%s: %d packets sent, want %d", step.name, sent, step.want)
		}
	}
}
