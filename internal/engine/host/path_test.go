// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"fmt"
	"net"
	"net/netip"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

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

func (c *walledConn) ReadFrom(b []byte) (int, net.Addr, error) {
	for {
		n, from, err := c.UDPConn.ReadFrom(b)
		time.Sleep(c.wall.lag)
		if err == nil && isCheck(b[:n]) {
			c.wall.checks.Add(1)
		}
		if err == nil && c.wall.arrived != nil {
			c.wall.arrived(b[:n])
		}
		if err != nil || c.wall.open.Load() {
			return n, from, err
		}
	}
}

func (c *walledConn) WriteTo(b []byte, to net.Addr) (int, error) {
	if !c.wall.open.Load() && !c.wall.outward.Load() {
		return len(b), nil
	}
	return c.UDPConn.WriteTo(b, to)
}

// countedRelay counts the packets that come for the browser's relayed addresses.
type countedRelay struct {
	*turn.RelayAddressGeneratorStatic
	in *atomic.Int32
}

func (g *countedRelay) AllocatePacketConn(network string, port int) (net.PacketConn, net.Addr, error) {
	c, a, err := g.RelayAddressGeneratorStatic.AllocatePacketConn(network, port)
	return &countedReads{c, g.in}, a, err
}

type countedReads struct {
	net.PacketConn
	n *atomic.Int32
}

func (c *countedReads) ReadFrom(b []byte) (int, net.Addr, error) {
	n, a, err := c.PacketConn.ReadFrom(b)
	if err == nil {
		c.n.Add(1)
	}
	return n, a, err
}

func countedRelayServer(t *testing.T, transport string, in *atomic.Int32) []webrtc.ICEServer {
	t.Helper()
	conf := turn.ServerConfig{
		Realm: "lem.test",
		AuthHandler: func(u, realm string, _ net.Addr) ([]byte, bool) {
			return turn.GenerateAuthKey(u, realm, "lempass"), true
		},
	}
	relay := &countedRelay{&turn.RelayAddressGeneratorStatic{RelayAddress: net.ParseIP("127.0.0.1"), Address: "127.0.0.1"}, in}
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
	return []webrtc.ICEServer{{URLs: []string{fmt.Sprintf("turn:%s?transport=%s", at, transport)}, Username: "lem", Credential: "lempass"}}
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

// The path works again by the time the restart comes, and the browser types all along.
func TestARestartOfAPathThatOnlyStalledLosesNothing(t *testing.T) {
	parallel(t)
	h, b, wall := directOnly(t)
	typed := 0
	key := func() {
		b.send(1, swsp.FlagDAT, append([]byte{0}, fmt.Sprint("key", typed)...))
		typed++
	}
	wall.open.Store(false)
	for silent := time.Now(); !h.disconnected(b.cid); time.Sleep(50 * time.Millisecond) {
		if time.Since(silent) > waitLong {
			t.Fatal("the stall was not taken for a loss")
		}
		key()
	}
	wall.open.Store(true)
	h.askRestart(b, nil)
	ping := b.ping()
	key()
	b.pong(ping)
	waitFor(t, func() bool { return h.established(b.cid) == 2 }, "established after the restart")
	key()

	got := 0
	take := func(f swsp.Frame) {
		if want := fmt.Sprint("\x01key", got); f.StreamID == 1 && strings.HasPrefix(string(f.Payload), "\x01key") {
			if string(f.Payload) != want {
				t.Fatalf("echo %q, want %q", f.Payload, want)
			}
			got++
		}
	}
	b.mu.Lock()
	seen := b.seen
	b.mu.Unlock()
	for _, f := range seen {
		take(f)
	}
	for got < typed {
		take(b.next())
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
		p := &path{now: new(fakeClock).Now, pair: c.pair, relays: map[netip.AddrPort]bool{relay: true, relay2: true}}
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
	return aPath{&path{now: c.Now, relays: map[netip.AddrPort]bool{pathRelay: true}}, c}
}

func (p aPath) direct() { p.take(pathPair{local: pathHome, remote: pathDirect}) }
func (p aPath) relay()  { p.take(pathPair{local: pathHome, remote: pathRelay, relay: true}) }
func (p aPath) none()   { p.take(pathPair{}) }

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
