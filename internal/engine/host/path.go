// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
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

	now  func() time.Duration
	mu   sync.RWMutex
	pair pathPair
	round
	// When the pair was taken or, if later, last stopped answering.
	since time.Duration
	// The wait that the last loss of a direct path began, and when it is over.
	wait, until time.Duration
	// The browser's addresses that checks reached and data did not, until then. The restart that
	// follows such a loss would take the path again. Without a relay it has no other.
	deaf map[netip.Addr]bool
	// When a check, or the answer to one, last came from the pair in use, and since when they have
	// come without a gap.
	heard, unbroken atomic.Int64
}

// round is what the browser has sent since the last restart.
type round struct {
	relays map[netip.AddrPort]bool
	// All its candidates are in: a relay not among them is not coming.
	named bool
	// When it began or, if later, the last of them came.
	news time.Duration
	// The pairs over a relay that it has checked.
	overRelay map[*ice.CandidatePair]bool
}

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

func (p *path) candidateCame() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.news = p.now()
}

func (p *path) allNamed() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.named = true
}

func (p *path) restarted() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.round = round{news: p.now()}
}

// follow takes the pair as the library has it now, not as an event told of it: a restart takes the
// pair away, and an event from before it must not bring the old one back.
func (p *path) follow(pc *webrtc.PeerConnection) (changed bool) {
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
	return p.take(now)
}

func (p *path) take(pair pathPair) (changed bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if pair == p.pair {
		return false
	}
	p.forgive()
	p.pair, p.since = pair, p.now()
	return true
}

// checked is told of each check that comes from the browser but the one that made the library know
// the pair, on the library's own goroutine.
func (p *path) checked(pair *ice.CandidatePair) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.relays[addrPort(pair.Remote.Address(), uint16(pair.Remote.Port()))] {
		return
	}
	if p.overRelay == nil {
		p.overRelay = map[*ice.CandidatePair]bool{}
	}
	p.overRelay[pair] = true
}

// The library weighs a pair by the types of its two ends and by its round trip, so that a relay
// close by outweighs a direct path between two NATs (github.com/pion/ice/issues/1033). It looks for
// a better pair right after its check of the one in use: told then that every relay is far away, it
// takes any direct one that answers.
func (p *path) relaysAreFar() {
	p.mu.RLock()
	defer p.mu.RUnlock()
	for pair := range p.overRelay {
		pair.UpdateRoundTripTime(farAway)
	}
}

// disconnected notes a direct path that died. A restart alone says nothing of the path: signaling
// that came back asks for one too.
//
// During the wait that a loss began, a direct path in use is the lost one still.
func (p *path) disconnected() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.direct() || p.now() < p.until {
		return
	}
	p.forgive()
	p.since, p.wait = p.now(), min(max(2*p.wait, directWait), directWaitMost)
	p.until = p.since + p.wait
}

// lostData notes a direct path that carries checks and no data.
func (p *path) lostData() {
	p.mu.Lock()
	if p.direct() && len(p.relays) > 0 {
		if p.deaf == nil || p.now() >= p.until {
			p.deaf = map[netip.Addr]bool{}
		}
		p.deaf[p.pair.remote.Addr()] = true
	}
	p.mu.Unlock()
	p.disconnected()
}

func (p *path) hears() {
	now := time.Now().UnixNano()
	if now-p.heard.Swap(now) > int64(directProof/2) {
		p.unbroken.Store(now)
	}
}

// checksPassSince says whether checks have come without a gap from then until now.
func (p *path) checksPassSince(then time.Time) bool {
	return p.unbroken.Load() <= then.UnixNano() && time.Since(time.Unix(0, p.heard.Load())) <= directProof/2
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
	if ofPair {
		return false
	}
	if !p.pair.remote.IsValid() {
		return p.now() < p.until && p.deaf[to.Addr()] && p.relayMayCome() && !p.relays[to] && isCheck(b)
	}
	direct := p.direct()
	if isCheck(b) {
		return direct || p.relays[to] || p.now() < p.until
	}
	return direct && p.relays[to]
}

// relayMayCome says whether a relay can still take over in a restart that has no path yet. One that
// works is a path well before silentFor.
func (p *path) relayMayCome() bool {
	return (len(p.relays) > 0 || !p.named) && p.now()-p.news < silentFor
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
	n, from, err := c.ReadFromUDPAddrPort(b)
	if err == nil && stun.IsMessage(b[:n]) {
		if pair, _ := c.net.path.relayed(); pair.remote == plain(from) {
			c.net.path.hears()
		}
	}
	return n, from, err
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

func (hc *hostConn) followPath(pc *webrtc.PeerConnection) {
	if !hc.path.follow(pc) {
		return
	}
	if pair, relayed := hc.path.relayed(); pair.remote.IsValid() && !relayed && !hc.relay {
		go hc.proveDirect(pair)
	}
}

// proveDirect has the browser acknowledge something in each directProof for as long as the pair is
// in use, and asks for a restart when it does not though checks passed all the while. A path that was
// silent for a part of that time may be well again before the lost data is repeated.
func (hc *hostConn) proveDirect(pair pathPair) {
	tick := time.NewTicker(directProof)
	defer tick.Stop()
	// The pair was chosen by a check that passed.
	hc.path.hears()
	var asked time.Time
	acknowledged := uint64(0)
	for {
		hc.mu.Lock()
		s := hc.sess
		// A restart has a proof of its own.
		ready := s != nil && !hc.restarting
		hc.mu.Unlock()
		if ready {
			now, all := s.Acknowledged()
			if !asked.IsZero() && !all && now == acknowledged && hc.path.checksPassSince(asked) {
				hc.a.logf("connection %s: nothing acknowledged on the direct path for %s", hc.cid, directProof)
				hc.path.lostData()
				go hc.onDisconnected()
			}
			if all {
				s.Probe()
			}
			acknowledged = now
		}
		asked = time.Time{}
		if ready {
			asked = time.Now()
		}
		select {
		case <-hc.done:
			return
		case <-tick.C:
		}
		if now, _ := hc.path.relayed(); now != pair {
			return
		}
	}
}
