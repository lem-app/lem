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
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"sync"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"

	"github.com/lem-app/lem/internal/engine/auth"
	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/engine/session"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	// maxICEPerConn caps trickled candidates per cid in each direction
	// (docs/protocol/messages.md, "ICE candidates").
	maxICEPerConn = 100
	// maxConns bounds live and pending connections.
	maxConns = 64

	// relayAcceptanceMinWait and iceMaxBindingRequests keep the fork's
	// tuning (upstream internal/peer/connection.go): the host is the
	// ICE-controlling agent and withholds nominating a relay pair for 8 s
	// so a direct pair can win, and keeps checking a direct pair at least
	// that long (~1 check per 200 ms). Neither applies with trn=relay.
	relayAcceptanceMinWait = 8 * time.Second
	iceMaxBindingRequests  = 40
)

// closeReason is why a connection ended: wire is connection.closed's
// reason (established connections), audit is connection.error's reason
// (handshakes), for the CP's audit only.
type closeReason struct {
	wire  string
	audit protocol.Reason
}

var (
	closePeer   = closeReason{wire: "peer", audit: protocol.ReasonLease}
	closeFailed = closeReason{wire: "failed", audit: protocol.ReasonLease}
	closeLease  = closeReason{wire: "lease", audit: protocol.ReasonLease}
)

// hostConn is one connection from connection.request to its end.
type hostConn struct {
	a        *Engine
	cid      string
	lease    *protocol.ConnectionLease
	relay    bool
	pc       *webrtc.PeerConnection
	dc       *webrtc.DataChannel
	startGen uint64

	mu          sync.Mutex
	offerSent   bool
	offerGoing  bool     // the offer's send began: an answer may come
	localICE    []string // candidates gathered before the offer left
	remoteSet   bool
	pendingICE  []string
	iceIn       int
	iceOut      int
	certOnce    sync.Once
	established bool
	dcOpen      bool
	sess        *session.Session
	grant       protocol.Grant
	resourceID  string   // the resource whose budget this connection holds (newSession)
	guestKeys   []string // the guest budgets this connection holds (newSession)
	closed      bool
	early       bool // the peer sent before session.hello: closing

	// An ICE restart (restart.go): restarting from restartAt
	// until its round trip; pingN, once the restart's answer was taken,
	// is the session.ping its session.pong must echo. disconnectedAt is
	// when connection.disconnected was last sent.
	restarting     bool
	restartAt      time.Time
	pingN          string
	disconnectedAt time.Time

	// What a connection that never established logs (logUnestablished):
	// the ICE servers it was given, and the candidates of each type it
	// gathered and was sent, and whether each side ended its candidates.
	// Counts only.
	stunURLs, turnURLs    int
	gathered, remote      candidateCount
	localDone, remoteDone bool

	// asGuest makes a test's connection, which has no lease, a guest's.
	asGuest bool

	// Relay only, in tiers: tier is the tier of the
	// servers the PeerConnection gathers on (0: all at once, 1: UDP, 2:
	// TCP and TLS after UDP gave no relay candidate); a restart chooses
	// again by the same rule. relayWait hears whether the current gather
	// found a relay candidate (true) or ended without one (false).
	// retired are PeerConnections of a tier given up on, kept open for
	// retireGrace so that an allocation the relay grants late is still
	// released (a Refresh with lifetime 0) rather than left to expire;
	// done is closed when the connection ends.
	tier      int
	relayWait chan bool
	retired   []*webrtc.PeerConnection
	done      chan struct{}
}

// guest reports whether the connection is a guest's: its lease is through
// a share (Grant.Via).
func (hc *hostConn) guest() bool {
	g, _ := hc.lease.Grant()
	return hc.asGuest || g.Via != ""
}

// onConnectionRequest handles a connection request on the host, up to the offer. The
// permit is verified before any PeerConnection exists, so a refused
// permit gathers no candidate and sends nothing but connection.error.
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
	hc := &hostConn{a: a, cid: m.CID, lease: lease, relay: lease.Transport() == protocol.TransportRelay, startGen: a.policyGen.Load(),
		done: make(chan struct{})}

	limit := maxConns
	if a.cfg.hooks.maxConns > 0 {
		limit = a.cfg.hooks.maxConns
	}
	a.mu.Lock()
	if n := len(a.conns); n >= limit || a.conns[m.CID] != nil {
		a.mu.Unlock()
		a.logf("connection %s: refused: %d connections open or pending (at most %d), or the cid in use", m.CID, n, limit)
		lease.Close()
		a.sendConnError(m.CID, protocol.ReasonLease)
		return
	}
	a.conns[m.CID] = hc
	a.mu.Unlock()

	// Off the control channel's read loop:
	// relay only, start waits up to wire.RelayFallbackAfter for a relay
	// candidate, and nothing (a revoke, a lease.extend, another
	// connection's answer) may wait behind it. watch runs from the start,
	// so a revoke or a lease's end during the wait ends the connection.
	go hc.watch()
	go func() {
		if err := hc.start(cert, fp, m.ICEServers); err != nil {
			a.logf("connection %s: %v", m.CID, err)
			hc.fail()
		}
	}()
}

// fail closes the connection as failed, unless its lease ended or it is
// closed already: then watch closes it, or has, with the true reason
// (revoked or lease), whichever goroutine noticed first.
func (hc *hostConn) fail() {
	if hc.ended() != nil {
		return
	}
	hc.close(closeFailed)
}

// start builds the PeerConnection and sends the offer with HP. Relay
// only, it gathers over UDP first and over TCP and TLS only when UDP gives
// no relay candidate within wire.RelayFallbackAfter: each
// TURN URL an end is given costs one of the user's relay allocations, so
// all at once cost two an end. The offer leaves only once the tier is
// chosen, so the browser only ever sees the one PeerConnection's.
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

// retireGrace is how long a PeerConnection of a tier given up on stays
// open: an Allocate over UDP that took longer than wire.RelayFallbackAfter
// and is granted meanwhile gets its relay candidate and is then released
// when the PeerConnection closes; closed at once, its allocation would hold
// the user's quota until coturn's lifetime ends (up to 600 s).
const retireGrace = 10 * time.Second

// retire keeps pc, given up on, open for retireGrace (or until the
// connection ends), then closes it.
func (hc *hostConn) retire(pc *webrtc.PeerConnection) {
	hc.mu.Lock()
	hc.retired = append(hc.retired, pc)
	hc.mu.Unlock()
	grace := retireGrace
	if d := hc.a.cfg.hooks.retireGrace; d > 0 {
		grace = d
	}
	time.AfterFunc(grace, func() { hc.closeRetired(pc) })
}

// closeRetired closes the retired PeerConnections, all of them when pc is
// nil.
func (hc *hostConn) closeRetired(pc *webrtc.PeerConnection) {
	hc.mu.Lock()
	var out []*webrtc.PeerConnection
	keep := hc.retired[:0]
	for _, r := range hc.retired {
		if pc == nil || r == pc {
			out = append(out, r)
		} else {
			keep = append(keep, r)
		}
	}
	hc.retired = keep
	hc.mu.Unlock()
	for _, r := range out {
		go func(r *webrtc.PeerConnection) { _ = r.Close() }(r)
	}
}

// relayFallbackAfter is wire.RelayFallbackAfter, or a test's.
func (hc *hostConn) relayFallbackAfter() time.Duration {
	if d := hc.a.cfg.hooks.relayFallbackAfter; d > 0 {
		return d
	}
	return wire.RelayFallbackAfter
}

// errEnded: the connection's lease or the connection ended while it
// gathered; nothing more is built or sent for it.
var errEnded = errors.New("ended while gathering")

// awaitRelay reports whether the current gather finds a relay candidate
// within relayFallbackAfter: false when its candidates end without one or
// the time passes, errEnded when the lease or the connection ends first.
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

// ended is errEnded once the lease no longer grants or the connection
// closed.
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

// newPeerConnection builds a PeerConnection on servers, with the data
// channel, and makes it the connection's: one built before it (a tier
// that gave no relay candidate) no longer counts, nor do its candidates.
// Its state callbacks are set once it is chosen (watchStates).
func (hc *hostConn) newPeerConnection(cert webrtc.Certificate, servers []wire.ICEServer) (*webrtc.PeerConnection, error) {
	a := hc.a
	se := webrtc.SettingEngine{}
	if hc.relay {
		se.SetRelayAcceptanceMinWait(0) // nothing direct to wait for
	} else {
		se.SetRelayAcceptanceMinWait(relayAcceptanceMinWait)
	}
	se.SetICEMaxBindingRequests(iceMaxBindingRequests)
	// No mDNS socket: nothing on the local network reaches the engine by a
	// well-known port. A browser's .local host candidates are then skipped,
	// and the pair is found from the engine's own host candidates, the
	// browser's address learnt as peer-reflexive. That needs the browser's
	// checks to reach the engine: on a machine whose firewall drops
	// unsolicited inbound UDP, a connection on the same network goes
	// through the router or the relay instead.
	se.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	if a.cfg.hooks.disablePionFingerprintCheck {
		se.DisableCertificateFingerprintVerification(true)
	}
	conf := webrtc.Configuration{Certificates: []webrtc.Certificate{cert}}
	for _, s := range servers {
		conf.ICEServers = append(conf.ICEServers, webrtc.ICEServer{URLs: s.URLs, Username: s.Username, Credential: s.Credential})
	}
	if hc.relay {
		// The signed transport: only relay candidates are gathered,
		// whatever the unsigned request said.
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
	return pc, nil
}

// current reports whether pc is the connection's PeerConnection.
func (hc *hostConn) current(pc *webrtc.PeerConnection) bool {
	hc.mu.Lock()
	defer hc.mu.Unlock()
	return hc.pc == pc
}

// watchStates sets the chosen PeerConnection's state callbacks.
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
		// pion runs this with the DTLS transport's lock held, and the
		// check reads the remote certificate under that lock.
		if s == webrtc.DTLSTransportStateConnected {
			go hc.checkCertificate()
		}
	})
	pc.OnICEConnectionStateChange(func(s webrtc.ICEConnectionState) {
		// An established connection's ICE changes are rare and say why a
		// restart came or did not: the state alone in the log.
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
			go hc.onDisconnected()
		}
	})
}

// setOffer creates the offer, checks that it carries fp, the certificate
// HP signs, and sets it: gathering starts.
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

// sendOffer sends the offer with HP, then the candidates gathered since
// it was set.
func (hc *hostConn) sendOffer(sdp string) error {
	a := hc.a
	if h := a.cfg.hooks.beforeOffer; h != nil {
		h()
	}
	if err := hc.ended(); err != nil {
		return err // no offer for a lease that ended
	}
	proof, err := hc.lease.HostProof().Encode()
	if err != nil {
		return err
	}
	// Marked before the write: the answer is read on the
	// control loop, and may come back before this goroutine runs again.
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
	// Gathering started at SetLocalDescription; candidates found before
	// the offer left were held so that the offer is the first message.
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

// watch closes the connection when its lease ends: expiry (no
// lease.extend), the 30 s handshake deadline, revocation or an epoch
// raise.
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

// onAnswer handles the answer: the lease checks (deadline,
// fp_B by the strict grammar equal to P.cnf, revocation) run first, and
// only then SetRemoteDescription.
func (a *Engine) onAnswer(m *wire.ConnectionAnswer) {
	hc := a.conn(m.CID)
	if hc == nil {
		a.logf("connection.answer for %s: no pending connection", m.CID)
		return
	}
	hc.mu.Lock()
	pc, restart, sent := hc.pc, hc.restarting, hc.offerGoing
	hc.mu.Unlock()
	if pc == nil || !sent {
		// The offer is made off the control loop (start, restartGather):
		// an answer can only answer one that left.
		a.logf("connection %s: an answer before the offer", m.CID)
		hc.close(closeLease)
		return
	}
	accept := hc.lease.AcceptAnswer
	if restart {
		// The restart's answer: fp_B is still cnf.
		accept = hc.lease.AcceptRestartAnswer
	}
	if err := accept(m.SDP); err != nil {
		a.logf("connection %s: answer refused: %v", m.CID, err)
		hc.close(closeLease)
		return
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
	if restart {
		hc.ping()
	}
}

// onRemoteICE adds a browser candidate, at most 100 per cid; candidates
// that arrive before the answer wait for it.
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
	default:
		hc.remoteDone = true // the browser's end of candidates
	}
	hc.mu.Unlock()
	switch {
	case over:
		a.logf("connection %s: more than %d candidates", m.CID, maxICEPerConn)
		hc.close(closeFailed)
	case set && m.Candidate != "":
		hc.addRemote(m.Candidate)
	}
}

func (hc *hostConn) addRemote(candidate string) {
	mid, idx := wire.ICEMid, uint16(wire.ICEMLineIndex)
	if err := hc.pc.AddICECandidate(webrtc.ICECandidateInit{Candidate: candidate, SDPMid: &mid, SDPMLineIndex: &idx}); err != nil {
		hc.a.logf("connection %s: candidate: %v", hc.cid, err)
	}
}

// onLocalCandidate trickles host candidates of pc, the connection's
// PeerConnection, at most 100. With trn=relay only relay candidates are
// gathered; any other is dropped here too.
func (hc *hostConn) onLocalCandidate(pc *webrtc.PeerConnection, c *webrtc.ICECandidate) {
	hc.mu.Lock()
	if hc.pc != pc {
		hc.mu.Unlock() // a tier given up on (start)
		return
	}
	if c != nil {
		hc.gathered.add(c.Typ.String())
	} else {
		hc.localDone = true // gathering complete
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
	hc.iceOut++
	over := hc.iceOut > maxICEPerConn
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

// checkCertificate runs after DTLS: the certificate the
// peer actually presented must hash to P.cnf, independently of pion's own
// fingerprint check. Only then does the lease grant anything and the
// session start. With trn=relay the selected pair must be a relay pair.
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
	// The check runs once, whichever event comes first, and off pion's
	// callback. attach refuses until it has passed, so the order of these
	// two lines does not matter; the check calls attach itself.
	go hc.checkCertificate()
	hc.attach()
}

// attach starts the SWSP session once the certificate check passed and
// the data channel is open. Its first stream-0 frame is session.hello.
// Frames that arrive before are dropped: nothing is admitted before the
// certificate check.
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

// newSession is the SWSP session of an established connection, with its
// limits: its resource's budget, shared by every connection
// to that resource, and for an app the engine-wide app budget. A terminal
// connection is outside the engine-wide budget, so app traffic can never
// refuse a terminal's stream or its input.
func (hc *hostConn) newSession() *session.Session {
	s := session.New(hc.dc, auth.New(""), false)
	s.Admit = hc.admit
	if len(hc.grant.Scopes) == 1 {
		ref := hc.grant.Scopes[0].Resource
		s.Resource = hc.a.resourceBudget(ref.ID)
		hc.resourceID = ref.ID // released when the connection closes
		if ref.Kind == protocol.KindApp {
			s.Engine = hc.a.streams
			if hc.grant.Via != "" || hc.asGuest {
				// A guest's streams also count against the guests' own
				// budgets, so guests never take the owner's
				// whole app or engine budget. (hc.grant, not the lease's
				// Grant: hc.mu is held.)
				var keys []string
				s.Guest, keys = hc.a.guestBudgets(ref.ID, hc.grant.Principal.Subject)
				hc.guestKeys = keys // released when the connection closes
			}
		}
	}
	return s
}

// earlyFrameGrace is how long a peer that sent a frame before
// session.hello has to read the error that says so, before the connection
// closes.
const earlyFrameGrace = 250 * time.Millisecond

// earlyFrameError is the stream-0 error a peer gets for sending before
// session.hello: the browser sends nothing until it has received it (the
// data-plane rule beside session.hello in the contract).
var earlyFrameError = []byte(`{"type":"error","message":"protocol: frame before session.hello"}`)

func (hc *hostConn) onDCMessage(data []byte) {
	hc.mu.Lock()
	s, dc := hc.sess, hc.dc
	first := s == nil && !hc.early
	if s == nil {
		hc.early = true // no session will start now
	}
	hc.mu.Unlock()
	if s != nil {
		if n, ok := pongOf(data); ok {
			hc.onPong(n) // the host's own, never the session's
			return
		}
		s.HandleMessage(data)
		return
	}
	if !first {
		return
	}
	// Loud, not a hang: the peer is told why, and the connection ends.
	// Nothing it sent is read.
	hc.a.logf("connection %s: the peer sent a frame before session.hello; closing", hc.cid)
	_ = dc.Send(swsp.BuildFrame(0, swsp.FlagSYN|swsp.FlagFIN, earlyFrameError))
	time.AfterFunc(earlyFrameGrace, func() { hc.close(closeFailed) })
}

// close ends the connection once: the lease, the session (its streams'
// handlers are reset), the PeerConnection, and a report to the CP.
func (hc *hostConn) close(r closeReason) {
	hc.mu.Lock()
	if hc.closed {
		hc.mu.Unlock()
		return
	}
	hc.closed = true
	s, pc, est, res, gk := hc.sess, hc.pc, hc.established, hc.resourceID, hc.guestKeys
	if hc.done != nil {
		close(hc.done)
	}
	hc.mu.Unlock()
	hc.closeRetired(nil)

	hc.lease.Close()
	if s != nil {
		s.Close() // stops every stream, giving back their slots and bytes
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
	if pc != nil {
		go func() { _ = pc.Close() }() // never from inside a pion callback's stack
	}
	a := hc.a
	a.mu.Lock()
	if a.conns[hc.cid] == hc {
		delete(a.conns, hc.cid)
	}
	a.mu.Unlock()
	if est {
		a.sendClosed(&wire.ConnectionClosed{Envelope: env(), CID: hc.cid, Reason: r.wire})
	} else {
		a.sendConnError(hc.cid, r.audit)
	}
}

// logUnestablished is the one line a connection that never established
// leaves in the engine's log (journalctl): why it ended, ICE's state, how
// many STUN and TURN URLs it was given, and how many candidates of each
// type it gathered and was sent. Counts only: no address of either end or
// of a server. When both sides ended their candidates with no
// server-reflexive or relay one on either, no path exists unless both ends
// share a network: the line says so, since that is what a deployment whose
// STUN does not answer looks like. A connection closed while either side
// was still gathering (the tab closed, Try again) gets no such hint.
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

// closeWhy says why a connection that never established ended.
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

// candidateCount counts ICE candidates by type.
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

// reflexive counts what only a STUN or TURN server gives: server-reflexive
// and relay candidates.
func (c candidateCount) reflexive() int { return c.srflx + c.relay }

func (c candidateCount) String() string {
	return fmt.Sprintf("host=%d srflx=%d prflx=%d relay=%d", c.host, c.srflx, c.prflx, c.relay)
}

// candidateType is a candidate line's type ("candidate:1 1 udp 1
// 192.0.2.1 9 typ host" is host), or "".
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

// newCertificate makes the host's DTLS certificate for one connection
// (ECDSA P-256, self-signed) and its fingerprint fp_H, before any
// PeerConnection exists: fp_H is part of the permit binding.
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
