// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"net"
	"strings"
	"time"

	"github.com/pion/stun/v3"
	"github.com/pion/webrtc/v4"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	// A second shorter than the control plane's pacing (5 s and 10 s), so a restart it accepted
	// is never refused here, which would end the connection.
	restartEvery      = 4 * time.Second
	restartInFlight   = 9 * time.Second
	disconnectedEvery = 5 * time.Second
	// The control plane and the page refuse what arrives within 5 s of the last: the same second, so
	// that a word delayed less on its way than the last is not refused.
	disconnectedAgain = disconnectedEvery + (disconnectedEvery - restartEvery)
)

var errRestartRefused = errors.New("not an established connection free to restart")

// A refused restart ends the connection: the browser reconnects and nothing is left half restarted.
func (a *Engine) onRestart(m *wire.ConnectionRestart) {
	hc := a.conn(m.CID)
	if hc == nil {
		a.logf("connection.restart for %s: no such connection", m.CID)
		a.sendConnError(m.CID, protocol.ReasonLease)
		return
	}
	if reason, err := hc.restart(m.ICEServers); err != nil {
		a.logf("connection %s: restart refused (%s)", m.CID, reason)
		select {
		case <-hc.lease.Done():
		default:
			hc.close(closeFailed)
		}
	}
}

// The lease is not extended; the certificate and the ICE transport policy stay (relay only stays relay only).
func (hc *hostConn) restart(servers []wire.ICEServer) (string, error) {
	now := time.Now()
	hc.mu.Lock()
	reason := ""
	switch {
	case !hc.established || hc.sess == nil || hc.closed || hc.pc == nil:
		reason = "not_established"
	case hc.restarting && !hc.remoteSet && now.Sub(hc.restartAt) < restartInFlight:
		reason = "in_flight"
	case now.Sub(hc.restartAt) < restartEvery:
		reason = "too_soon"
	}
	pc := hc.pc
	hc.mu.Unlock()
	if reason != "" {
		return reason, errRestartRefused
	}
	if err := hc.lease.BeginRestart(); err != nil {
		return "lease", err
	}
	// UDP first, TCP and TLS only without a UDP relay candidate in time: a restart often follows
	// a move to a network that drops UDP.
	tiers := [][]wire.ICEServer{servers}
	if hc.relay {
		if first, fallback, ok := wire.RelayTiers(servers); ok {
			tiers = [][]wire.ICEServer{first, fallback}
		}
	}
	hc.mu.Lock()
	hc.restarting, hc.restartAt = true, now
	hc.offerSent, hc.offerGoing, hc.localICE, hc.remoteSet, hc.pendingICE = false, false, nil, false, nil
	hc.iceIn, hc.iceOut, hc.remoteDone = 0, 0, false
	hc.mu.Unlock()
	hc.a.logf("connection %s: restart begun", hc.cid)
	go func() {
		if err := hc.restartGather(pc, tiers); err != nil {
			hc.a.logf("connection %s: restart: %v", hc.cid, err)
			hc.fail()
		}
	}()
	return "", nil
}

// pion cannot roll back a local offer, so the tier is chosen with a STUN Binding probe before the offer.
func (hc *hostConn) restartGather(pc *webrtc.PeerConnection, tiers [][]wire.ICEServer) error {
	servers, tier := tiers[0], 0
	if len(tiers) > 1 {
		servers, tier = tiers[0], 1
		if !udpAnswers(servers, hc.relayFallbackAfter(), hc.done) {
			hc.a.logf("connection %s: restart: the relay did not answer over UDP within %s; gathering over TCP and TLS", hc.cid, hc.relayFallbackAfter())
			servers, tier = tiers[1], 2
		}
		if err := hc.ended(); err != nil {
			return err
		}
	}
	conf := pc.GetConfiguration()
	conf.ICEServers = nil
	for _, s := range servers {
		conf.ICEServers = append(conf.ICEServers, webrtc.ICEServer{URLs: s.URLs, Username: s.Username, Credential: s.Credential})
	}
	if hc.relay {
		conf.ICETransportPolicy = webrtc.ICETransportPolicyRelay
	}
	hc.pcUse.Lock()
	err := pc.SetConfiguration(conf)
	hc.pcUse.Unlock()
	if err != nil {
		return err
	}
	hc.mu.Lock()
	hc.tier = tier
	hc.mu.Unlock()
	if err := hc.takeAddresses(); err != nil {
		return err
	}
	sdp, err := hc.setOffer(pc, hc.lease.HostProof().HostFingerprint, true)
	if err != nil {
		return err
	}
	hc.followPath(pc)
	hc.path.restarted()
	if err := hc.sendOffer(sdp); err != nil {
		return err
	}
	hc.a.logf("connection %s: restart offer sent (tier %d)", hc.cid, tier)
	return nil
}

func udpAnswers(servers []wire.ICEServer, d time.Duration, done <-chan struct{}) bool {
	addr := ""
	for _, s := range servers {
		for _, u := range s.URLs {
			if addr == "" && wire.RelayURLTier(u) == 1 {
				addr = turnHostPort(u)
			}
		}
	}
	if addr == "" {
		return false
	}
	conn, err := net.Dial("udp", addr)
	if err != nil {
		return false
	}
	defer conn.Close()
	req := stun.MustBuild(stun.TransactionID, stun.BindingRequest)
	buf := make([]byte, 1500)
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		select {
		case <-done:
			return false
		default:
		}
		_, _ = conn.Write(req.Raw)
		next := time.Now().Add(250 * time.Millisecond)
		if next.After(deadline) {
			next = deadline
		}
		_ = conn.SetReadDeadline(next)
		for {
			n, err := conn.Read(buf)
			if err != nil {
				if ne, ok := err.(net.Error); !ok || !ne.Timeout() {
					time.Sleep(time.Until(next))
				}
				break
			}
			res := &stun.Message{Raw: append([]byte(nil), buf[:n]...)}
			if res.Decode() == nil && res.Type == stun.BindingSuccess && res.TransactionID == req.TransactionID {
				return true
			}
		}
	}
	return false
}

func turnHostPort(u string) string {
	_, rest, _ := strings.Cut(u, ":")
	rest, _, _ = strings.Cut(rest, "?")
	if _, _, err := net.SplitHostPort(rest); err == nil {
		return rest
	}
	return net.JoinHostPort(strings.Trim(rest, "[]"), "3478")
}

// Only the session.pong says the association carries data again. The ping of a restart that another
// took the place of still comes, before the new one, and the browser answers one of the two: they
// are the same.
func (hc *hostConn) ping() {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		hc.close(closeFailed)
		return
	}
	hc.mu.Lock()
	if hc.pingN == "" {
		hc.pingN = protocol.EncodeBase64URL(b[:])
	}
	n := hc.pingN
	s := hc.sess
	hc.mu.Unlock()
	msg, _ := json.Marshal(struct {
		Type string `json:"type"`
		N    string `json:"n"`
	}{"session.ping", n})
	if s == nil || s.SendControl(msg) != nil {
		hc.close(closeFailed)
	}
}

// A cheap filter only: the strict decode follows, and members may come in any order.
var pongMark = []byte(`"session.pong"`)

func pongOf(data []byte) (string, bool) {
	f, err := swsp.ParseFrame(data)
	if err != nil || f.StreamID != 0 || !f.IsSYN() || !bytes.Contains(f.Payload, pongMark) {
		return "", false
	}
	var m struct {
		Type string `json:"type"`
		N    string `json:"n"`
	}
	dec := json.NewDecoder(bytes.NewReader(f.Payload))
	dec.DisallowUnknownFields()
	if dec.Decode(&m) != nil || m.Type != "session.pong" || m.N == "" {
		return "", false
	}
	if _, err := dec.Token(); err != io.EOF {
		return "", false
	}
	return m.N, true
}

// Only a pong echoing the in-flight ping counts; the checks run off pion's callback.
func (hc *hostConn) onPong(n string) {
	hc.mu.Lock()
	ok := hc.restarting && hc.pingN != "" && n == hc.pingN
	round, answered := hc.restartAt, hc.remoteSet
	if ok {
		hc.pingN = ""
	}
	hc.mu.Unlock()
	if ok && answered {
		go hc.restarted(round)
	}
}

func (hc *hostConn) sameRound(round time.Time) bool {
	hc.mu.Lock()
	defer hc.mu.Unlock()
	return hc.restarting && !hc.closed && hc.restartAt.Equal(round)
}

// Only the round this pong belongs to is judged and reported, never a later one.
func (hc *hostConn) restarted(round time.Time) {
	der := hc.pc.SCTP().Transport().GetRemoteCertificate()
	if f := hc.a.cfg.hooks.restartRemoteCert; f != nil {
		der = f(der)
	}
	if err := hc.lease.CheckRestartCertificate(der); err != nil {
		hc.a.logf("connection %s: after a restart: %v", hc.cid, err)
		hc.close(closeLease)
		return
	}
	words := ""
	if hc.relay || hc.a.cfg.hooks.requireRelayPair || hc.a.cfg.hooks.restartRequireRelayPair {
		// pion nominates the new pair a round trip after it is valid, so the pong can come first:
		// wait, bounded, for a pair; none in time fails closed.
		pair := hc.awaitRestartedPair()
		words = pairWords(pair, nil)
		// A connection that ended, or a round begun since, comes before this round's verdict.
		if hc.ended() != nil {
			hc.a.logf("connection %s: restart abandoned (ended)", hc.cid)
			return
		}
		if !hc.sameRound(round) {
			hc.a.logf("connection %s: restart abandoned (superseded)", hc.cid)
			return
		}
		if pair == nil || pair.Local.Typ != webrtc.ICECandidateTypeRelay {
			hc.a.logf("connection %s: trn=relay but the restarted pair is not relayed (%s)", hc.cid, words)
			hc.close(closeFailed)
			return
		}
	}
	if _, ok := hc.lease.Grant(); !ok {
		hc.close(closeLease)
		return
	}
	hc.mu.Lock()
	done := hc.restarting && !hc.closed && hc.restartAt.Equal(round)
	if done {
		hc.restarting = false
	}
	hc.mu.Unlock()
	if done {
		if words == "" {
			// 'auto': nothing waits for the pair; pion nominates it only after its relay acceptance wait when every pair is relayed.
			words = pairTypes(hc.pc)
		}
		hc.a.logf("connection %s: restart done: %s", hc.cid, words)
		hc.a.send(&wire.ConnectionEstablished{Envelope: env(), CID: hc.cid})
	}
}

// Well inside the restart's 10 s completion deadline, of which the round trip itself takes 1-3 s.
const (
	restartPairWait = 3 * time.Second
	restartPairPoll = 50 * time.Millisecond
)

func (hc *hostConn) awaitRestartedPair() *webrtc.ICECandidatePair {
	deadline := time.Now().Add(restartPairWait)
	for {
		pair, err := hc.pc.SCTP().Transport().ICETransport().GetSelectedCandidatePair()
		if f := hc.a.cfg.hooks.restartSelectedPair; f != nil {
			pair, err = f(pair, err)
		}
		if err == nil && pair != nil && pair.Local != nil && pair.Remote != nil {
			return pair
		}
		if !time.Now().Before(deadline) {
			return nil
		}
		select {
		case <-hc.done:
			return nil
		case <-time.After(restartPairPoll):
		}
	}
}

// Types only, never an address.
func pairTypes(pc *webrtc.PeerConnection) string {
	return pairWords(pc.SCTP().Transport().ICETransport().GetSelectedCandidatePair())
}

// pion's errors quote the candidate line, address included, so they are never printed.
func pairWords(pair *webrtc.ICECandidatePair, err error) string {
	switch {
	case err != nil:
		return "no selected pair (error)"
	case pair == nil:
		return "no selected pair"
	case pair.Local == nil || pair.Remote == nil:
		return "a pair without its candidates"
	}
	return "pair " + pair.Local.Typ.String() + "/" + pair.Remote.Typ.String()
}

// onDisconnected asks the browser for a restart, whoever noticed that the path is lost. One that
// comes too soon after the last waits, since pion tells of each loss once, and is dropped if pion no
// longer calls the path lost by then.
func (hc *hostConn) onDisconnected() {
	for waited := false; ; waited = true {
		now := time.Now()
		hc.mu.Lock()
		last := hc.disconnectedAt
		if hc.restartAt.After(last) {
			last = hc.restartAt
		}
		wait := last.Add(disconnectedAgain).Sub(now)
		lost := hc.established && !hc.closed &&
			(!waited || hc.pc.ICEConnectionState() == webrtc.ICEConnectionStateDisconnected)
		tell := lost && wait <= 0 && !(hc.restarting && !hc.remoteSet && now.Sub(hc.restartAt) < restartInFlight)
		if tell {
			hc.disconnectedAt = now
		}
		hc.mu.Unlock()
		if tell && hc.a.controlVersion() >= wire.VersionRestart {
			hc.a.send(&wire.ConnectionDisconnected{Envelope: env(), CID: hc.cid})
		}
		if !lost || wait <= 0 {
			return
		}
		time.Sleep(wait)
	}
}

func (a *Engine) controlVersion() int {
	a.mu.Lock()
	c := a.ctrl
	a.mu.Unlock()
	if c == nil {
		return 0
	}
	return c.version()
}
