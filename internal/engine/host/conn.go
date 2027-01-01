// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math/big"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/transport/v5"
	"github.com/pion/transport/v5/stdnet"
	"github.com/pion/webrtc/v4"

	"github.com/lem-app/lem/internal/engine/gate"
	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/engine/session"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	maxICEPerConn  = wire.MaxICEPerCID
	otherICEPlaces = wire.OtherICEPlaces
	maxConns       = 64
	// Of them those that list the machine's sessions, so that any number of pages leaves the
	// terminals and apps the rest.
	maxListConns = 16
	// Those of the owner's other machines, beside maxConns, so that they take no place from a person. Of
	// them those of one machine, so that no one machine holds them all, and those it has under one grant:
	// a second, so that a machine that dials again need not wait for the connection it lost.
	maxMachineConns = 16
	maxConnsOfOne   = 8
	maxConnsOfGrant = 2

	// As ICE-controlling agent the host withholds nominating a relay pair so a direct pair can
	// win. A direct pair that works is valid within a few round trips of the browser's
	// candidates arriving; when none does, as for a machine behind NAT that the browser cannot
	// reach, every opening waits this out in full, so it is no longer than that needs: a
	// port-restricted NAT on a slow link takes up to about 2 s to open.
	relayAcceptanceMinWait = 3 * time.Second
	// How soon after one move, or after the start, the library may take another pair. It looks for
	// one with each of its keepalives.
	renominationInterval = 500 * time.Millisecond
	// Each lost direct path stops the output for some seconds and spends a restart, of which the
	// control plane gives a connection few in 5 minutes. So a relayed connection does not move to
	// another until directWait after the loss, doubled with each further one up to directWaitMost.
	// A direct path that has held for directHolds starts this over.
	directWait     = 30 * time.Second
	directWaitMost = 5 * time.Minute
	directHolds    = 5 * time.Minute
	// Two checks of one pair closer than this are of one look. The library looks every 200 ms at
	// the most.
	sameLook = 100 * time.Millisecond
	// How long after the browser's last candidate the host looks for its address learnt from a check.
	nameFor = 3 * time.Second
	// How often, once the browser's last candidate is in, the host looks again for its address
	// learnt from a check: a small part of the library's wait for such an address.
	namePoll = 20 * time.Millisecond
	// A browser's address that a STUN server told of is a direct path: nothing better is worth
	// the library's half second, which every opening of a terminal would wait.
	srflxAcceptanceMinWait = 0
	// One seen before it was signalled may be a relay's, and counts as that only once the
	// candidate arrives: time for that, and no more. On a local network it is all there is of a
	// browser that hides its address behind an mDNS name, so the library's whole second would be
	// waited there each time.
	prflxAcceptanceMinWait = 300 * time.Millisecond
	// A direct pair keeps being checked for longer than the relay is withheld: a port-restricted
	// NAT opens only once its side has sent a check of its own.
	iceMaxBindingRequests = 40
	// A path from which nothing has come for silentFor is lost, and the browser is asked to restart
	// it. pathLook is how often the library checks the path and looks for that silence: a path that
	// works is heard from several times in silentFor, also where a packet is lost.
	silentFor = 2 * time.Second
	pathLook  = 500 * time.Millisecond
	// The library counts this from the end of silentFor: it gives a path up after 30 s in all.
	failedAfter = 28 * time.Second
)

type closeReason struct {
	wire  string
	audit protocol.Reason
	// Set when Lock ended it.
	lock gate.Code
}

var (
	closePeer   = closeReason{wire: "peer", audit: protocol.ReasonLease}
	closeFailed = closeReason{wire: "failed", audit: protocol.ReasonLease}
	closeLease  = closeReason{wire: "lease", audit: protocol.ReasonLease}
)

type hostConn struct {
	a     *Engine
	cid   string
	lease *protocol.ConnectionLease
	relay bool
	// Its permit lists the machine's sessions and opens nothing else.
	lists bool
	// Another machine of the owner's and the grant that lets it in; both empty for a person.
	machine  string
	link     string
	pc       *webrtc.PeerConnection
	dc       *webrtc.DataChannel
	startGen uint64

	mu          sync.Mutex
	offerSent   bool
	offerGoing  bool
	localICE    []string
	remoteSet   bool
	pendingICE  []string
	iceIn       int
	iceOut      int
	certOnce    sync.Once
	established bool
	dcOpen      bool
	sess        *session.Session
	grant       protocol.Grant
	resourceID  string
	guestKeys   []string
	closed      bool
	early       bool

	restarting     bool
	restartAt      time.Time
	pingN          string
	disconnectedAt time.Time

	stunURLs, turnURLs    int
	gathered, remote      candidateCount
	localDone, remoteDone bool
	// The addresses of the browser's signalled candidates, as "ip port".
	signalled map[string]bool
	// Held by nameReflexive around its calls on the peer connection, and by a restart's
	// SetConfiguration and the connection's Close, which pion does not guard against them. Taken
	// before mu, never inside it.
	pcUse sync.Mutex
	path  path
	ifs   atomic.Pointer[[]*transport.Interface]

	asGuest bool

	// What the gate let the browser in on, once it did, and whether the browser reads a lock_code.
	admission   gate.Admission
	admitted    bool
	readsLock   bool
	stopRecheck func() bool

	tier      int
	relayWait chan bool
	done      chan struct{}
}

// byOwner is false for a guest and for a machine alike: what is the owner's own is neither's.
func (hc *hostConn) byOwner() bool {
	g, _ := hc.lease.Grant()
	return !hc.asGuest && g.Via == ""
}

// The permit is verified before any PeerConnection exists, so a refused permit gathers nothing.
func (a *Engine) onConnectionRequest(m *wire.ConnectionRequest) {
	cert, fp, err := newCertificate()
	if err != nil {
		a.logf("connection %s: certificate: %v", m.CID, err)
		a.sendConnError(m.CID, protocol.ReasonLease)
		return
	}
	if a.cfg.hooks.bindOtherFingerprint {
		_, fp, _ = newCertificate()
	}
	lease, err := a.verifier.VerifyConnection([]byte(m.Permit), protocol.ConnBinding{
		CID: m.CID, LocalFP: fp, Transport: protocol.Transport(m.Transport),
	})
	if err != nil {
		var re *protocol.RejectError
		reason := protocol.ReasonMalformed
		if errors.As(err, &re) {
			reason = re.Reason
			a.logf("connection %s: permit refused: %s (%s)", m.CID, re.Reason, re.Detail)
		}
		a.sendConnError(m.CID, reason)
		return
	}
	_, scope, via := lease.Asked()
	hc := &hostConn{a: a, cid: m.CID, lease: lease, relay: lease.Transport() == protocol.TransportRelay, startGen: a.policyGen.Load(),
		lists: hasAction(scope.Actions, protocol.ActSessionsList), done: make(chan struct{}), path: path{now: a.cfg.Clock.Now}}
	if hasAction(scope.Actions, protocol.ActServiceConnect) {
		hc.machine, hc.link = lease.Requester(), via
	}

	limit := maxConns
	if a.cfg.hooks.maxConns > 0 {
		limit = a.cfg.hooks.maxConns
	}
	a.mu.Lock()
	lists, machines := a.listConns(), a.machineConns(hc.machine, hc.link)
	n := len(a.conns) - machines.all
	full := n >= limit || hc.lists && lists >= maxListConns
	if hc.link != "" {
		full = machines.all >= maxMachineConns || machines.ofOne >= maxConnsOfOne || machines.ofGrant >= maxConnsOfGrant
	}
	if full || a.conns[m.CID] != nil {
		a.mu.Unlock()
		a.logf("connection %s: refused: %d connections open or pending (at most %d), %d of them lists of sessions (at most %d), and beside them %d machines' (at most %d), %d of the one that asks (at most %d) and %d under its grant (at most %d), or the cid in use",
			m.CID, n, limit, lists, maxListConns, machines.all, maxMachineConns, machines.ofOne, maxConnsOfOne, machines.ofGrant, maxConnsOfGrant)
		lease.Close()
		a.sendConnError(m.CID, protocol.ReasonLease)
		return
	}
	a.conns[m.CID] = hc
	a.mu.Unlock()

	// Off the control read loop: start may wait for a relay candidate, and a revoke or
	// lease.extend must not wait behind it.
	go hc.watch()
	go func() {
		if err := hc.start(cert, fp, m.ICEServers); err != nil {
			a.logf("connection %s: %v", m.CID, err)
			hc.fail()
		}
	}()
}

// listConns is called with a.mu held.
func (a *Engine) listConns() (n int) {
	for _, c := range a.conns {
		if c.lists {
			n++
		}
	}
	return n
}

type machineConns struct{ all, ofOne, ofGrant int }

// machineConns is called with a.mu held. A grant to the whole network is many machines', so what is under a
// grant is counted for each of them.
func (a *Engine) machineConns(machine, link string) (n machineConns) {
	for _, c := range a.conns {
		if c.link == "" {
			continue
		}
		n.all++
		if c.machine == machine {
			n.ofOne++
			if c.link == link {
				n.ofGrant++
			}
		}
	}
	return n
}

// If the lease ended, watch closes it with the true reason instead.
func (hc *hostConn) fail() {
	if hc.ended() != nil {
		return
	}
	hc.close(closeFailed)
}

// Each TURN URL costs one of the user's relay allocations, so UDP goes first and
// TCP and TLS only when UDP gives no relay candidate.
func (hc *hostConn) start(cert webrtc.Certificate, fp protocol.Fingerprint, servers []wire.ICEServer) error {
	hc.mu.Lock()
	for _, s := range servers {
		for _, u := range s.URLs {
			if strings.HasPrefix(u, "stun:") || strings.HasPrefix(u, "stuns:") {
				hc.stunURLs++
			} else {
				hc.turnURLs++
			}
		}
	}
	hc.mu.Unlock()
	tiers := [][]wire.ICEServer{servers}
	if hc.relay {
		if first, fallback, ok := wire.RelayTiers(servers); ok {
			tiers = [][]wire.ICEServer{first, fallback}
		}
	}
	var pc *webrtc.PeerConnection
	var sdp string
	for i, tier := range tiers {
		var err error
		if pc, err = hc.newPeerConnection(cert, tier); err != nil {
			return err
		}
		hc.mu.Lock()
		hc.tier = 0
		if len(tiers) > 1 {
			hc.tier = i + 1
		}
		hc.mu.Unlock()
		if sdp, err = hc.setOffer(pc, fp, false); err != nil {
			return err
		}
		if i == len(tiers)-1 {
			break
		}
		got, err := hc.awaitRelay()
		if err != nil {
			return err
		}
		if got {
			break
		}
		hc.a.logf("connection %s: no relay candidate over UDP within %s; gathering over TCP and TLS", hc.cid, hc.relayFallbackAfter())
		hc.retire(pc)
	}
	hc.watchStates(pc)
	return hc.sendOffer(sdp)
}

const retireGrace = wire.RetireGrace

func (hc *hostConn) retire(pc *webrtc.PeerConnection) {
	grace := retireGrace
	if d := hc.a.cfg.hooks.retireGrace; d > 0 {
		grace = d
	}
	gathered := webrtc.GatheringCompletePromise(pc)
	go func() {
		select {
		case <-gathered:
		case <-time.After(grace):
		}
		_ = pc.Close()
	}()
}

func (hc *hostConn) relayFallbackAfter() time.Duration {
	if d := hc.a.cfg.hooks.relayFallbackAfter; d > 0 {
		return d
	}
	return wire.RelayFallbackAfter
}

var errEnded = errors.New("ended while gathering")

func (hc *hostConn) awaitRelay() (bool, error) {
	hc.mu.Lock()
	ch := hc.relayWait
	hc.mu.Unlock()
	t := time.NewTimer(hc.relayFallbackAfter())
	defer t.Stop()
	select {
	case got := <-ch:
		return got, hc.ended()
	case <-t.C:
		return false, hc.ended()
	case <-hc.lease.Done():
	case <-hc.done:
	}
	return false, errEnded
}

func (hc *hostConn) ended() error {
	select {
	case <-hc.lease.Done():
		return errEnded
	default:
	}
	hc.mu.Lock()
	defer hc.mu.Unlock()
	if hc.closed {
		return errEnded
	}
	return nil
}

func (hc *hostConn) newPeerConnection(cert webrtc.Certificate, servers []wire.ICEServer) (*webrtc.PeerConnection, error) {
	a := hc.a
	se := webrtc.SettingEngine{}
	if err := hc.takeAddresses(); err != nil {
		return nil, err
	}
	listed := listedNet{Net: &stdnet.Net{}, ifs: &hc.ifs}
	if hc.relay {
		se.SetNet(listed)
		se.SetRelayAcceptanceMinWait(0)
	} else {
		se.SetNet(pathNet{listedNet: listed, path: &hc.path, onSend: a.cfg.hooks.onSend})
		se.SetRelayAcceptanceMinWait(relayAcceptanceMinWait)
		if err := se.SetICERenomination(webrtc.WithRenominationInterval(renominationInterval)); err != nil {
			return nil, err
		}
	}
	se.SetSrflxAcceptanceMinWait(srflxAcceptanceMinWait)
	prflxWait := prflxAcceptanceMinWait
	if d := a.cfg.hooks.prflxWait; d > 0 {
		prflxWait = d
	}
	se.SetPrflxAcceptanceMinWait(prflxWait)
	se.SetICEMaxBindingRequests(iceMaxBindingRequests)
	se.SetICETimeouts(silentFor, failedAfter, pathLook)
	// No mDNS socket: nothing on the local network reaches the engine by a well-known port.
	se.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	if a.cfg.hooks.disablePionFingerprintCheck {
		se.DisableCertificateFingerprintVerification(true)
	}
	conf := webrtc.Configuration{Certificates: []webrtc.Certificate{cert}}
	for _, s := range servers {
		conf.ICEServers = append(conf.ICEServers, webrtc.ICEServer{URLs: s.URLs, Username: s.Username, Credential: s.Credential})
	}
	if hc.relay {
		// The signed transport decides: only relay candidates, whatever the unsigned request said.
		conf.ICETransportPolicy = webrtc.ICETransportPolicyRelay
	}
	pc, err := webrtc.NewAPI(webrtc.WithSettingEngine(se)).NewPeerConnection(conf)
	if err != nil {
		return nil, fmt.Errorf("peer connection: %w", err)
	}
	if h := a.cfg.hooks.onNewPeerConnection; h != nil {
		h()
	}
	dc, err := pc.CreateDataChannel("http", nil)
	if err != nil {
		_ = pc.Close()
		return nil, fmt.Errorf("data channel: %w", err)
	}
	hc.mu.Lock()
	if hc.closed {
		hc.mu.Unlock()
		go func() { _ = pc.Close() }()
		return nil, errEnded
	}
	hc.pc, hc.dc = pc, dc
	hc.relayWait = make(chan bool, 1)
	hc.offerSent, hc.offerGoing, hc.localICE, hc.iceOut, hc.localDone = false, false, nil, 0, false
	hc.mu.Unlock()
	dc.OnOpen(func() {
		if hc.current(pc) {
			hc.onDCOpen()
		}
	})
	dc.OnClose(func() {
		if hc.current(pc) {
			hc.close(closePeer)
		}
	})
	dc.OnMessage(func(msg webrtc.DataChannelMessage) {
		if hc.current(pc) {
			hc.onDCMessage(msg.Data)
		}
	})
	pc.OnICECandidate(func(c *webrtc.ICECandidate) { hc.onLocalCandidate(pc, c) })
	pc.SCTP().Transport().ICETransport().OnSelectedCandidatePairChange(func(*webrtc.ICECandidatePair) {
		hc.path.follow(pc)
		go hc.nameWhileRelayed()
	})
	return pc, nil
}

// takeAddresses lists the machine's addresses as they are now for the gathering that follows. A
// relayed connection offers none, so it does not wait for them.
func (hc *hostConn) takeAddresses() error {
	if hc.relay {
		return nil
	}
	ifs, err := hc.a.addresses.get(hc.lease.Done(), hc.done)
	if err != nil {
		return err
	}
	hc.ifs.Store(&ifs)
	return nil
}

func (hc *hostConn) current(pc *webrtc.PeerConnection) bool {
	hc.mu.Lock()
	defer hc.mu.Unlock()
	return hc.pc == pc
}

func (hc *hostConn) watchStates(pc *webrtc.PeerConnection) {
	pc.OnConnectionStateChange(func(s webrtc.PeerConnectionState) {
		switch s {
		case webrtc.PeerConnectionStateFailed:
			hc.close(closeFailed)
		case webrtc.PeerConnectionStateClosed:
			hc.close(closePeer)
		}
	})
	pc.SCTP().Transport().OnStateChange(func(s webrtc.DTLSTransportState) {
		// pion runs this with the DTLS transport's lock held.
		if s == webrtc.DTLSTransportStateConnected {
			go hc.checkCertificate()
		}
	})
	pc.OnICEConnectionStateChange(func(s webrtc.ICEConnectionState) {
		hc.mu.Lock()
		est := hc.established && !hc.closed
		hc.mu.Unlock()
		if est {
			switch s {
			case webrtc.ICEConnectionStateDisconnected, webrtc.ICEConnectionStateFailed,
				webrtc.ICEConnectionStateConnected, webrtc.ICEConnectionStateChecking:
				hc.a.logf("connection %s: ice %s", hc.cid, s)
			}
		}
		if s == webrtc.ICEConnectionStateDisconnected {
			hc.path.disconnected()
			go hc.onDisconnected()
		}
	})
}

func (hc *hostConn) setOffer(pc *webrtc.PeerConnection, fp protocol.Fingerprint, restart bool) (string, error) {
	var opts *webrtc.OfferOptions
	if restart {
		opts = &webrtc.OfferOptions{ICERestart: true}
	}
	offer, err := pc.CreateOffer(opts)
	if err != nil {
		return "", fmt.Errorf("offer: %w", err)
	}
	if got, err := protocol.ParseSDPFingerprint(offer.SDP); err != nil || !got.Equal(fp) {
		return "", errors.New("offer does not carry the generated certificate's fingerprint")
	}
	if err := pc.SetLocalDescription(offer); err != nil {
		return "", fmt.Errorf("local description: %w", err)
	}
	return offer.SDP, nil
}

func (hc *hostConn) sendOffer(sdp string) error {
	a := hc.a
	if h := a.cfg.hooks.beforeOffer; h != nil {
		h()
	}
	if err := hc.ended(); err != nil {
		return err
	}
	proof, err := hc.lease.HostProof().Encode()
	if err != nil {
		return err
	}
	// Marked before the write: the answer is read on the control loop and may come back first.
	hc.mu.Lock()
	hc.offerGoing = true
	hc.mu.Unlock()
	a.send(&wire.ConnectionOffer{
		Envelope: env(), CID: hc.cid, SDP: sdp,
		HP: protocol.EncodeBase64URL(a.cfg.Key.Sign(proof)),
	})
	if h := a.cfg.hooks.afterOfferWrite; h != nil {
		h()
	}
	// Candidates found before the offer left were held, so the offer is the first message.
	hc.mu.Lock()
	hc.offerSent = true
	held := hc.localICE
	hc.localICE = nil
	hc.mu.Unlock()
	for _, c := range held {
		a.send(&wire.ConnectionICE{Envelope: env(), CID: hc.cid, Candidate: c})
	}
	return nil
}

func (hc *hostConn) watch() {
	<-hc.lease.Done()
	if h := hc.a.cfg.hooks.watchWoke; h != nil {
		h()
	}
	hc.mu.Lock()
	est, g := hc.established, hc.grant
	hc.mu.Unlock()
	pol := hc.a.cfg.Policy
	switch {
	case est && (pol.Revoked(g.PermitID) || g.PolicyEpoch < pol.PolicyEpochMax()):
		hc.close(closeReason{wire: "revoked", audit: protocol.ReasonRevoked})
	case !est && hc.a.policyGen.Load() != hc.startGen:
		hc.close(closeReason{wire: "revoked", audit: protocol.ReasonRevoked})
	default:
		hc.close(closeLease)
	}
}

// The lease checks run before SetRemoteDescription. peer is a requesting machine's proof.
func (a *Engine) onAnswer(m *wire.ConnectionAnswer, peer *protocol.PeerSignature) {
	hc := a.conn(m.CID)
	if hc == nil {
		a.logf("connection.answer for %s: no pending connection", m.CID)
		return
	}
	hc.mu.Lock()
	pc, restart, sent := hc.pc, hc.restarting, hc.offerGoing
	hc.mu.Unlock()
	if pc == nil || !sent {
		// An answer can only answer an offer that left.
		a.logf("connection %s: an answer before the offer", m.CID)
		hc.close(closeLease)
		return
	}
	var err error
	switch {
	case !restart:
		err = hc.lease.AcceptAnswer(m.SDP, peer)
	case peer != nil:
		err = errors.New("a machine's proof with a restart's answer, which owes none")
	default:
		err = hc.lease.AcceptRestartAnswer(m.SDP)
	}
	if err != nil {
		a.logf("connection %s: answer refused: %v", m.CID, err)
		hc.close(closeLease)
		return
	}
	// A restart keeps both certificates, so it is the browser let in before.
	if !restart {
		if err := hc.judge(m.Lock); err != nil {
			a.logf("connection %s: answer refused: %v", m.CID, err)
			hc.close(lockClose(err))
			return
		}
	}
	if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: m.SDP}); err != nil {
		a.logf("connection %s: remote description: %v", m.CID, err)
		hc.close(closeFailed)
		return
	}
	if a.cfg.hooks.afterSetRemote != nil {
		a.cfg.hooks.afterSetRemote()
	}
	hc.mu.Lock()
	hc.remoteSet = true
	queued := hc.pendingICE
	hc.pendingICE = nil
	hc.mu.Unlock()
	for _, c := range queued {
		hc.addRemote(c)
	}
	hc.mu.Lock()
	done := hc.remoteDone
	hc.mu.Unlock()
	if done {
		go hc.nameReflexive()
	}
	if restart {
		hc.ping()
	}
}

func (a *Engine) onRemoteICE(m *wire.ConnectionICE) {
	hc := a.conn(m.CID)
	if hc == nil {
		return
	}
	hc.mu.Lock()
	hc.iceIn++
	over := hc.iceIn > maxICEPerConn
	set := hc.remoteSet
	if !over && !set && m.Candidate != "" {
		hc.pendingICE = append(hc.pendingICE, m.Candidate)
	}
	switch {
	case over:
	case m.Candidate != "":
		hc.remote.add(candidateType(m.Candidate))
		if hc.signalled == nil {
			hc.signalled = map[string]bool{}
		}
		hc.signalled[candidateAddress(m.Candidate)] = true
		if candidateType(m.Candidate) == "relay" {
			hc.path.addRelay(candidateAddrPort(m.Candidate))
		}
	default:
		hc.remoteDone = true
	}
	hc.mu.Unlock()
	switch {
	case over:
		a.logf("connection %s: more than %d candidates", m.CID, maxICEPerConn)
		hc.close(closeFailed)
	case set && m.Candidate != "":
		hc.addRemote(m.Candidate)
	case set:
		go hc.nameReflexive()
	}
}

// A browser that hides its own address behind an mDNS name, which the engine does not resolve, is
// known by the address its checks come from: peer-reflexive, which the library holds back for
// prflxAcceptanceMinWait in case it is a relay's whose candidate is still on its way. Once the
// browser has sent its last candidate none is: the relay's address is among its signalled ones.
// That is checked here against what the browser signalled, not against the library's own list,
// which takes in a signalled candidate only some time after it is added. What is left reaches the
// browser directly, and is given back as a host candidate at the priority its checks asked for,
// so the path is taken at once instead of after the wait. Nothing is learnt that the checks had
// not shown, and no relay is taken for a direct path. The browser's checks can come after its last
// candidate (on a busy machine they do), so the host keeps looking for an address learnt from them
// until a path is taken, which the library's own wait settles in any case.
func (hc *hostConn) nameReflexive() {
	tick := time.NewTicker(namePoll)
	defer tick.Stop()
	until := time.Now().Add(nameFor)
	named := map[string]bool{}
	for hc.nameReflexiveOnce(named) && time.Now().Before(until) {
		<-tick.C
	}
}

// One look, under pcUse: a restart or Close begun since the last is waited for and seen here,
// and none begins while it looks. False once there is nothing more to name.
func (hc *hostConn) nameReflexiveOnce(named map[string]bool) bool {
	hc.pcUse.Lock()
	defer hc.pcUse.Unlock()
	hc.mu.Lock()
	pc, first := hc.pc, !hc.established && !hc.restarting && !hc.closed
	hc.mu.Unlock()
	if hc.relay || !first || pc == nil {
		return false
	}
	hc.nameLearnt(pc, named)
	return true
}

// A relayed connection moves to a direct path however late one works. The library moves at once
// to a pair of host candidates, but weighs a peer-reflexive one against the relay by round trip
// and can stay.
func (hc *hostConn) nameWhileRelayed() {
	pair, relayed := hc.path.relayed()
	if hc.relay || !relayed {
		return
	}
	tick := time.NewTicker(renominationInterval)
	defer tick.Stop()
	named := map[string]bool{}
	for {
		select {
		case <-hc.done:
			return
		case <-tick.C:
		}
		if now, _ := hc.path.relayed(); now != pair {
			return
		}
		hc.pcUse.Lock()
		hc.mu.Lock()
		pc, ready := hc.pc, hc.remoteDone && !hc.closed
		hc.mu.Unlock()
		if ready {
			hc.nameLearnt(pc, named)
		}
		hc.pcUse.Unlock()
	}
}

// Under pcUse.
func (hc *hostConn) nameLearnt(pc *webrtc.PeerConnection, named map[string]bool) {
	hc.mu.Lock()
	signalled := maps.Clone(hc.signalled)
	hc.mu.Unlock()
	for _, c := range unsignalledReflexive(pc.GetStats(), signalled) {
		key := addressKey(c.IP, strconv.Itoa(int(c.Port)))
		if named[key] {
			continue
		}
		named[key] = true
		mid, idx := wire.ICEMid, uint16(wire.ICEMLineIndex)
		cand := fmt.Sprintf("candidate:prflx 1 udp %d %s %d typ host", uint32(c.Priority), c.IP, c.Port)
		if err := pc.AddICECandidate(webrtc.ICECandidateInit{Candidate: cand, SDPMid: &mid, SDPMLineIndex: &idx}); err != nil {
			hc.a.logf("connection %s: candidate: %v", hc.cid, err)
		}
	}
}

// The browser's peer-reflexive UDP candidates at none of the addresses it signalled.
func unsignalledReflexive(stats webrtc.StatsReport, signalled map[string]bool) []webrtc.ICECandidateStats {
	var out []webrtc.ICECandidateStats
	for _, s := range stats {
		c, ok := s.(webrtc.ICECandidateStats)
		if !ok || c.Type != webrtc.StatsTypeRemoteCandidate || c.CandidateType != webrtc.ICECandidateTypePrflx || c.Protocol != "udp" {
			continue
		}
		if signalled[addressKey(c.IP, strconv.Itoa(int(c.Port)))] {
			continue
		}
		out = append(out, c)
	}
	return out
}

func (hc *hostConn) addRemote(candidate string) {
	mid, idx := wire.ICEMid, uint16(wire.ICEMLineIndex)
	if err := hc.pc.AddICECandidate(webrtc.ICECandidateInit{Candidate: candidate, SDPMid: &mid, SDPMLineIndex: &idx}); err != nil {
		hc.a.logf("connection %s: candidate: %v", hc.cid, err)
	}
}

// With trn=relay any non-relay candidate is dropped here too.
func (hc *hostConn) onLocalCandidate(pc *webrtc.PeerConnection, c *webrtc.ICECandidate) {
	hc.mu.Lock()
	if hc.pc != pc {
		hc.mu.Unlock()
		return
	}
	if c != nil {
		hc.gathered.add(c.Typ.String())
	} else {
		hc.localDone = true
	}
	if hc.relayWait != nil && (c == nil || c.Typ == webrtc.ICECandidateTypeRelay) {
		select {
		case hc.relayWait <- c != nil:
		default:
		}
	}
	hc.mu.Unlock()
	if h := hc.a.cfg.hooks.onGathered; h != nil && c != nil {
		h(c)
	}
	cand := ""
	if c != nil {
		if hc.relay && c.Typ != webrtc.ICECandidateTypeRelay {
			hc.a.logf("connection %s: dropping a %s candidate under trn=relay", hc.cid, c.Typ)
			return
		}
		cand = c.ToJSON().Candidate
		if !strings.HasPrefix(cand, "candidate:") {
			cand = "candidate:" + cand
		}
	}
	hc.mu.Lock()
	// The last place is for the end of the candidates.
	places := maxICEPerConn
	switch {
	case c == nil:
	case c.Typ == webrtc.ICECandidateTypeHost:
		places -= otherICEPlaces
	default:
		places--
	}
	over := hc.iceOut >= places
	if !over {
		hc.iceOut++
	}
	hold := !hc.offerSent
	if hold && !over {
		hc.localICE = append(hc.localICE, cand)
	}
	hc.mu.Unlock()
	if over || hold {
		return
	}
	hc.a.send(&wire.ConnectionICE{Envelope: env(), CID: hc.cid, Candidate: cand})
}

// The presented certificate must hash to P.cnf, independently of pion's own fingerprint
// check; with trn=relay the selected pair must be a relay pair.
func (hc *hostConn) checkCertificate() {
	hc.certOnce.Do(func() {
		if h := hc.a.cfg.hooks.beforeCertCheck; h != nil {
			h()
		}
		der := hc.pc.SCTP().Transport().GetRemoteCertificate()
		if err := hc.lease.CheckPeerCertificate(der); err != nil {
			hc.a.logf("connection %s: %v", hc.cid, err)
			hc.close(closeLease)
			return
		}
		if (hc.relay || hc.a.cfg.hooks.requireRelayPair) && !selectedPairIsRelay(hc.pc) {
			hc.a.logf("connection %s: trn=relay but the selected pair is not relayed", hc.cid)
			hc.close(closeFailed)
			return
		}
		g, ok := hc.lease.Grant()
		if !ok {
			hc.close(closeLease)
			return
		}
		// The lock may have changed during the handshake, and a connection nobody judged has
		// nothing to hold on to.
		if hc.recheck(); hc.ended() != nil {
			return
		}
		hc.mu.Lock()
		hc.established, hc.grant = true, g
		hc.mu.Unlock()
		hc.a.logf("connection %s: established: %s", hc.cid, pairTypes(hc.pc))
		hc.a.send(&wire.ConnectionEstablished{Envelope: env(), CID: hc.cid})
		hc.attach()
	})
}

func selectedPairIsRelay(pc *webrtc.PeerConnection) bool {
	pair, err := pc.SCTP().Transport().ICETransport().GetSelectedCandidatePair()
	return err == nil && pair != nil && pair.Local != nil && pair.Local.Typ == webrtc.ICECandidateTypeRelay
}

func (hc *hostConn) onDCOpen() {
	hc.mu.Lock()
	hc.dcOpen = true
	hc.mu.Unlock()
	// attach refuses until the check has passed, so the order of these two lines does not matter.
	go hc.checkCertificate()
	hc.attach()
}

// Frames that arrive before the certificate check passed are dropped.
func (hc *hostConn) attach() {
	hc.mu.Lock()
	if !hc.established || !hc.dcOpen || hc.sess != nil || hc.closed || hc.early {
		hc.mu.Unlock()
		return
	}
	s := hc.newSession()
	hc.sess = s
	hc.mu.Unlock()
	hello, _ := json.Marshal(struct {
		Type string `json:"type"`
		CID  string `json:"cid"`
	}{"session.hello", hc.cid})
	if err := s.SendControl(hello); err != nil {
		hc.close(closeFailed)
	}
}

func pathIsRelayed(pc *webrtc.PeerConnection) bool {
	pair, err := pc.SCTP().Transport().ICETransport().GetSelectedCandidatePair()
	return err == nil && pair != nil &&
		(pair.Local.Typ == webrtc.ICECandidateTypeRelay || pair.Remote.Typ == webrtc.ICECandidateTypeRelay)
}

// A terminal connection is outside the engine-wide budget, so app traffic never refuses
// a terminal's stream or input.
func (hc *hostConn) newSession() *session.Session {
	s := session.New(hc.dc, false)
	s.Admit = hc.admit
	pc := hc.pc
	s.Relayed = func() bool { return pathIsRelayed(pc) }
	if hc.lists {
		s.LimitStreams(1)
	}
	if len(hc.grant.Scopes) == 1 {
		ref := hc.grant.Scopes[0].Resource
		s.Resource = hc.a.resourceBudget(ref.ID)
		hc.resourceID = ref.ID
		app := ref.Kind == protocol.KindApp
		if app {
			s.Engine = hc.a.streams
		}
		if hc.link != "" {
			s.Guest, hc.guestKeys = hc.a.machineBudgets(ref.ID, hc.grant.Principal.Machine)
		} else if hc.grant.Via != "" || hc.asGuest {
			// Guests also count against the guest budgets, so they never take the owner's whole
			// budget, of an app or of a terminal. hc.grant, not the lease's Grant: hc.mu is held.
			var keys []string
			s.Guest, keys = hc.a.guestBudgets(ref.ID, hc.grant.Principal.Subject, app)
			hc.guestKeys = keys
		}
	}
	return s
}

const earlyFrameGrace = 250 * time.Millisecond

var earlyFrameError = []byte(`{"type":"error","message":"protocol: frame before session.hello"}`)

func (hc *hostConn) onDCMessage(data []byte) {
	hc.mu.Lock()
	s, dc := hc.sess, hc.dc
	first := s == nil && !hc.early
	if s == nil {
		hc.early = true
	}
	hc.mu.Unlock()
	if s != nil {
		if n, ok := pongOf(data); ok {
			hc.onPong(n)
			return
		}
		s.HandleMessage(data)
		return
	}
	if !first {
		return
	}
	hc.a.logf("connection %s: the peer sent a frame before session.hello; closing", hc.cid)
	_ = dc.Send(swsp.BuildFrame(0, swsp.FlagSYN|swsp.FlagFIN, earlyFrameError))
	time.AfterFunc(earlyFrameGrace, func() { hc.close(closeFailed) })
}

func (hc *hostConn) close(r closeReason) {
	hc.mu.Lock()
	if hc.closed {
		hc.mu.Unlock()
		return
	}
	hc.closed = true
	s, pc, est, res, gk := hc.sess, hc.pc, hc.established, hc.resourceID, hc.guestKeys
	stopRecheck, code := hc.stopRecheck, ""
	// Established, it may be between a restart's offers.
	reachable := est || hc.offerGoing
	if hc.readsLock {
		code = string(r.lock)
	}
	if hc.done != nil {
		close(hc.done)
	}
	hc.mu.Unlock()
	if stopRecheck != nil {
		stopRecheck()
	}

	hc.lease.Close()
	if s != nil {
		s.Close()
	}
	if res != "" {
		hc.a.releaseResourceBudget(res)
	}
	for _, k := range gk {
		hc.a.releaseResourceBudget(k)
	}
	if !est {
		hc.logUnestablished(r, pc)
	} else {
		hc.a.logf("connection %s: ended (%s)", hc.cid, r.wire)
	}
	switch {
	case pc == nil:
	case !reachable:
		hc.retire(pc)
	default:
		go func() { // never from inside a pion callback's stack
			hc.pcUse.Lock()
			defer hc.pcUse.Unlock()
			_ = pc.Close()
		}()
	}
	a := hc.a
	a.mu.Lock()
	if a.conns[hc.cid] == hc {
		delete(a.conns, hc.cid)
	}
	a.mu.Unlock()
	if est {
		a.sendClosed(&wire.ConnectionClosed{Envelope: env(), CID: hc.cid, Reason: r.wire, Lock: code})
	} else {
		a.send(&wire.EngineConnectionError{Envelope: env(), CID: hc.cid, Code: "rejected", Reason: string(r.audit), Lock: code})
	}
}

// Counts only: no address of either end or of a server.
func (hc *hostConn) logUnestablished(r closeReason, pc *webrtc.PeerConnection) {
	state := "not started"
	if pc != nil {
		state = pc.ICEConnectionState().String()
	}
	hc.mu.Lock()
	stun, turn, local, remote := hc.stunURLs, hc.turnURLs, hc.gathered, hc.remote
	done := hc.localDone && hc.remoteDone
	hc.mu.Unlock()
	hint := ""
	if done && local.reflexive() == 0 && remote.reflexive() == 0 {
		hint = "; no STUN or relay candidate on either side, so no path unless both ends share a network"
	}
	hc.a.logf("connection %s: not established (%s): ice %s; servers stun=%d turn=%d; gathered %s; received %s%s",
		hc.cid, closeWhy(r), state, stun, turn, local, remote, hint)
}

func closeWhy(r closeReason) string {
	switch r.wire {
	case "failed":
		return "ICE or DTLS failed"
	case "lease":
		return "the handshake deadline or the lease"
	case "peer":
		return "closed by the peer"
	}
	return r.wire
}

type candidateCount struct{ host, srflx, prflx, relay int }

func (c *candidateCount) add(typ string) {
	switch typ {
	case "host":
		c.host++
	case "srflx":
		c.srflx++
	case "prflx":
		c.prflx++
	case "relay":
		c.relay++
	}
}

func (c candidateCount) reflexive() int { return c.srflx + c.relay }

func (c candidateCount) String() string {
	return fmt.Sprintf("host=%d srflx=%d prflx=%d relay=%d", c.host, c.srflx, c.prflx, c.relay)
}

// The candidate's connection address and port, as addressKey gives them; "" for one that has none.
func candidateAddress(candidate string) string {
	f := strings.Fields(candidate)
	if len(f) < 6 {
		return ""
	}
	return addressKey(f[4], f[5])
}

func candidateAddrPort(candidate string) netip.AddrPort {
	f := strings.Fields(candidate)
	if len(f) < 6 {
		return netip.AddrPort{}
	}
	a, _ := netip.ParseAddrPort(net.JoinHostPort(f[4], f[5]))
	return plain(a)
}

// One spelling for an address however it was written, as "ip port".
func addressKey(ip, port string) string {
	if a, err := netip.ParseAddr(ip); err == nil {
		ip = a.Unmap().String()
	}
	return ip + " " + port
}

func candidateType(candidate string) string {
	f := strings.Fields(candidate)
	for i := 0; i+1 < len(f); i++ {
		if f[i] == "typ" {
			return f[i+1]
		}
	}
	return ""
}

func (a *Engine) sendConnError(cid string, reason protocol.Reason) {
	a.send(&wire.EngineConnectionError{Envelope: env(), CID: cid, Code: "rejected", Reason: string(reason)})
}

func (a *Engine) conn(cid string) *hostConn {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.conns[cid]
}

func (a *Engine) closeAll(r closeReason) {
	a.mu.Lock()
	cs := make([]*hostConn, 0, len(a.conns))
	for _, c := range a.conns {
		cs = append(cs, c)
	}
	a.mu.Unlock()
	for _, c := range cs {
		c.close(r)
	}
}

// fp_H is part of the permit binding, so it exists before any PeerConnection.
func newCertificate() (webrtc.Certificate, protocol.Fingerprint, error) {
	cert, der, err := newCertificateDER()
	if err != nil {
		return webrtc.Certificate{}, protocol.Fingerprint{}, err
	}
	return cert, protocol.CertificateFingerprint(der), nil
}

func newCertificateDER() (webrtc.Certificate, []byte, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return webrtc.Certificate{}, nil, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 127))
	if err != nil {
		return webrtc.Certificate{}, nil, err
	}
	now := time.Now()
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: "lem-host"},
		NotBefore:    now.Add(-time.Hour),
		NotAfter:     now.Add(24 * time.Hour),
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return webrtc.Certificate{}, nil, err
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		return webrtc.Certificate{}, nil, err
	}
	return webrtc.CertificateFromX509(key, cert), der, nil
}
