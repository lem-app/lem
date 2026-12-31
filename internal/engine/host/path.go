// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"math"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/stun/v3"
	"github.com/pion/transport/v5"
	"github.com/pion/webrtc/v4"
)

// path is the pair a connection's packets take, and what its sockets hold back because of it. To
// move from a relay to a direct pair the library checks every pair it knows for as long as the
// connection lives, the relay's among them, from every address of the machine. Only the checks
// that can still find a direct path are worth sending.
type path struct {
	// Held while follow asks the library, which can wait for a write that waits for mu.
	following sync.Mutex

	now    func() time.Duration
	mu     sync.RWMutex
	pair   pathPair
	relays map[netip.AddrPort]bool
	// The pairs over a relay that the browser has checked, by both ends.
	overRelay map[[2]netip.AddrPort]*ice.CandidatePair
	// When the pair was taken or, if later, last stopped answering.
	since time.Duration
	// The wait that the last loss of a direct path began, and when it is over.
	wait, until time.Duration
}

var diagnose func(string, ...any)

type pathPair struct {
	local, remote netip.AddrPort
	relay         bool
}

// A relay's checks can come before its candidate, and the library takes their address for a direct
// one until then.
func (p *path) addRelay(a netip.AddrPort) {
	if !a.IsValid() {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.relays == nil {
		p.relays = map[netip.AddrPort]bool{}
	}
	p.relays[a] = true
}

// follow takes the pair as the library has it now, not as an event told of it: a restart takes the
// pair away, and an event from before it must not bring the old one back.
func (p *path) follow(pc *webrtc.PeerConnection) {
	p.following.Lock()
	defer p.following.Unlock()
	pair, err := pc.SCTP().Transport().ICETransport().GetSelectedCandidatePair()
	var now pathPair
	if err == nil && pair != nil {
		now.remote = addrPort(pair.Remote.Address, pair.Remote.Port)
		now.relay = pair.Local.Typ == webrtc.ICECandidateTypeRelay || pair.Remote.Typ == webrtc.ICECandidateTypeRelay
		// The library does not say which socket a server-reflexive candidate sends from.
		if pair.Local.Typ == webrtc.ICECandidateTypeHost {
			now.local = addrPort(pair.Local.Address, pair.Local.Port)
		}
	}
	p.take(now)
}

func (p *path) take(pair pathPair) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if pair == p.pair {
		return
	}
	p.forgive()
	p.pair, p.since = pair, p.now()
	if !pair.remote.IsValid() {
		clear(p.overRelay)
	}
}

// checked is told of each check that comes from the browser, on the library's own goroutine.
func (p *path) checked(pair *ice.CandidatePair) {
	local := addrPort(pair.Local.Address(), uint16(pair.Local.Port()))
	remote := addrPort(pair.Remote.Address(), uint16(pair.Remote.Port()))
	p.mu.Lock()
	defer p.mu.Unlock()
	if diagnose != nil {
		diagnose("handler: %v -> %v, types %v/%v, a relay's %v", local, remote, pair.Local.Type(), pair.Remote.Type(), p.relays[remote])
	}
	if pair.Remote.Type() != ice.CandidateTypeRelay && !p.relays[remote] {
		return
	}
	if p.overRelay == nil {
		p.overRelay = map[[2]netip.AddrPort]*ice.CandidatePair{}
	}
	p.overRelay[[2]netip.AddrPort{local, remote}] = pair
}

// The library weighs a pair by the types of its two ends and by its round trip, so that a relay
// close by outweighs a direct path between two NATs (github.com/pion/ice/issues/1033). It looks for
// a better pair right after its check of the one in use: told then that every relay is far away, it
// takes any direct one that answers.
func (p *path) relaysAreFar() {
	p.mu.RLock()
	defer p.mu.RUnlock()
	if diagnose != nil {
		diagnose("far: %d pairs over a relay, the pair in use %+v", len(p.overRelay), p.pair)
	}
	for _, pair := range p.overRelay {
		pair.UpdateRoundTripTime(math.MaxInt64)
	}
}

// disconnected notes a direct path that died. A restart alone says nothing of the path: signaling
// that came back asks for one too.
func (p *path) disconnected() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.direct() {
		return
	}
	p.forgive()
	p.since, p.wait = p.now(), min(max(2*p.wait, directWait), directWaitMost)
	p.until = p.since + p.wait
}

func (p *path) forgive() {
	if p.direct() && p.now()-p.since >= directHolds {
		p.wait = 0
	}
}

func (p *path) onRelay() bool { return p.pair.relay || p.relays[p.pair.remote] }

func (p *path) direct() bool { return p.pair.remote.IsValid() && !p.onRelay() }

func (p *path) relayed() (pathPair, bool) {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.pair, p.onRelay()
}

func (p *path) holdsBack(b []byte, from, to netip.AddrPort) bool {
	p.mu.RLock()
	defer p.mu.RUnlock()
	ofPair := to == p.pair.remote && (from == p.pair.local || !p.pair.local.IsValid())
	if !p.pair.remote.IsValid() || ofPair {
		return false
	}
	direct := p.direct()
	if isCheck(b) {
		return direct || p.relays[to] || p.now() < p.until
	}
	return direct && p.relays[to]
}

// A question to a STUN server names no user.
func isCheck(b []byte) bool {
	if !stun.IsMessage(b) {
		return false
	}
	m := stun.Message{Raw: b}
	return m.Decode() == nil && m.Type == stun.BindingRequest && m.Contains(stun.AttrUsername)
}

func nominates(b []byte) bool {
	m := stun.Message{Raw: b}
	return m.Decode() == nil && m.Contains(stun.AttrUseCandidate)
}

func addrPort(ip string, port uint16) netip.AddrPort {
	a, _ := netip.ParseAddr(ip)
	return plain(netip.AddrPortFrom(a, port))
}

func plain(a netip.AddrPort) netip.AddrPort {
	return netip.AddrPortFrom(a.Addr().Unmap().WithZone(""), a.Port())
}

// pathNet gives the library the sockets of its candidates.
type pathNet struct {
	listedNet
	path   *path
	onSend func(b []byte, to netip.AddrPort)
}

func (n pathNet) ListenUDP(network string, a *net.UDPAddr) (transport.UDPConn, error) {
	c, err := net.ListenUDP(network, a)
	if err != nil {
		return nil, err
	}
	return &pathConn{UDPConn: c, net: n, local: plain(c.LocalAddr().(*net.UDPAddr).AddrPort())}, nil
}

type pathConn struct {
	*net.UDPConn
	net     pathNet
	local   netip.AddrPort
	checked atomic.Int64
}

func (c *pathConn) ReadFromAddrPort(b []byte) (int, netip.AddrPort, error) {
	return c.ReadFromUDPAddrPort(b)
}

func (c *pathConn) WriteToAddrPort(b []byte, to netip.AddrPort) (int, error) {
	if c.net.path.holdsBack(b, c.local, plain(to)) || c.checksAgain(b, plain(to)) {
		return len(b), nil
	}
	if c.net.onSend != nil {
		c.net.onSend(b, to)
	}
	return c.WriteToUDPAddrPort(b, to)
}

// With renomination on, the library checks the chosen pair twice each time it looks: once to keep it
// alive, once among all pairs.
func (c *pathConn) checksAgain(b []byte, to netip.AddrPort) bool {
	if pair, _ := c.net.path.relayed(); to != pair.remote || !isCheck(b) || nominates(b) {
		return false
	}
	now := time.Now().UnixNano()
	if now-c.checked.Load() < int64(sameLook) {
		return true
	}
	c.checked.Store(now)
	c.net.path.relaysAreFar()
	return false
}

func (c *pathConn) WriteTo(b []byte, to net.Addr) (int, error) {
	u, ok := to.(*net.UDPAddr)
	if !ok {
		return 0, net.InvalidAddrError("not a UDP address")
	}
	return c.WriteToAddrPort(b, u.AddrPort())
}
