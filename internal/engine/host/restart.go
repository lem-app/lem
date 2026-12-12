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

// The ICE restart (ADR-0017): the host restarts an established
// connection's ICE with fresh servers when the control plane says so; the
// DTLS and SCTP associations, the data channel and the session stay.
const (
	// restartEvery is the least time between two restarts of a connection,
	// restartInFlight how long one counts as in flight without its round
	// trip (R9). The control plane paces restarts (5 s and 10 s, from its
	// acceptance); the host's bounds are a second shorter, so that a
	// restart the control plane accepted is never refused here, which
	// would end the connection, because the two arrived closer together
	// than they were accepted.
	restartEvery    = 4 * time.Second
	restartInFlight = 9 * time.Second
	// disconnectedEvery: at most one connection.disconnected per
	// connection in this long (R9).
	disconnectedEvery = 5 * time.Second
)

var errRestartRefused = errors.New("not an established connection free to restart")

// onRestart is control connection.restart (v5). A restart the host
// refuses ends the connection: the browser then reconnects, and nothing is
// left half restarted.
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
			// The lease no longer grants: watch ends the connection, with
			// the reason (revoked or lease).
		default:
			hc.close(closeFailed)
		}
	}
}

// restart is the host's half of a restart (R3, R6, R8, R9): only an
// established connection with a session, no restart in flight and none in
// the last restartEvery, whose lease grants now; the lease is not
// extended. The fresh servers replace the old ones; the certificate and
// the ICE transport policy stay (relay only stays relay only, and the
// candidate filter still applies). The offer carries the same fp_H, and a
// fresh HP over it.
//
// A refusal's reason is a fixed code for the log: not_established,
// in_flight, too_soon or lease.
func (hc *hostConn) restart(servers []wire.ICEServer) (string, error) {
	now := time.Now()
	hc.mu.Lock()
	reason := ""
	switch {
	case !hc.established || hc.sess == nil || hc.closed || hc.pc == nil:
		reason = "not_established"
	case hc.restarting && now.Sub(hc.restartAt) < restartInFlight:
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
	// Relay only in tiers (ADR-0015 §7.7): a restart chooses its tier
	// again by the start's rule, UDP first, TCP and TLS only if UDP gives
	// no relay candidate within wire.RelayFallbackAfter (a restart often
	// follows a move to another network, which may drop UDP). Both tries
	// are this one restart's: only the last offer leaves. Off the control
	// loop, as the start is.
	tiers := [][]wire.ICEServer{servers}
	if hc.relay {
		if first, fallback, ok := wire.RelayTiers(servers); ok {
			tiers = [][]wire.ICEServer{first, fallback}
		}
	}
	hc.mu.Lock()
	hc.restarting, hc.restartAt, hc.pingN = true, now, ""
	// A round of its own: one offer, one answer, 100 candidates each way;
	// remote candidates wait for the answer, local ones for the offer.
	hc.offerSent, hc.offerGoing, hc.localICE, hc.remoteSet, hc.pendingICE = false, false, nil, false, nil
	hc.iceIn, hc.iceOut = 0, 0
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

// restartGather chooses the restart's tier, sets its servers and sends
// the restart's offer. A PeerConnection cannot take back an offer it set
// (pion has no local rollback), so the tier is chosen before the offer:
// over UDP when the relay of the first tier answers a STUN Binding request
// over UDP within wire.RelayFallbackAfter (no allocation, no credential),
// otherwise over TCP and TLS. One gather, one offer, as many allocations
// at rest as the start.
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
	if err := pc.SetConfiguration(conf); err != nil {
		return err
	}
	hc.mu.Lock()
	hc.tier = tier
	hc.mu.Unlock()
	sdp, err := hc.setOffer(pc, hc.lease.HostProof().HostFingerprint, true)
	if err != nil {
		return err
	}
	if err := hc.sendOffer(sdp); err != nil {
		return err
	}
	hc.a.logf("connection %s: restart offer sent (tier %d)", hc.cid, tier)
	return nil
}

// udpAnswers reports whether the relay of the first turn: URL over UDP in
// servers answers a STUN Binding request over UDP within d, sent every
// 250 ms; false at once when done closes.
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
					time.Sleep(time.Until(next)) // refused: wait out the round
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

// turnHostPort is a turn: URL's host:port (3478 when it names none).
func turnHostPort(u string) string {
	_, rest, _ := strings.Cut(u, ":")
	rest, _, _ = strings.Cut(rest, "?")
	if _, _, err := net.SplitHostPort(rest); err == nil {
		return rest
	}
	return net.JoinHostPort(strings.Trim(rest, "[]"), "3478")
}

// ping sends the restart's session.ping on stream 0, once its answer was
// taken: only its session.pong says the association carries data again.
func (hc *hostConn) ping() {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		hc.close(closeFailed)
		return
	}
	n := protocol.EncodeBase64URL(b[:])
	hc.mu.Lock()
	hc.pingN = n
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

// pongMark is in every stream-0 SYN payload pongOf takes: a cheap filter
// before the strict decode (members in any order).
var pongMark = []byte(`"session.pong"`)

// pongOf reports whether data is a stream-0 session.pong, and its n: an
// SWSP control frame (SYN) whose payload is exactly {"type":
// "session.pong","n":<string>}. Anything else goes to the session as
// before.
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
	if _, err := dec.Token(); err != io.EOF { // nothing after the object
		return "", false
	}
	return m.N, true
}

// onPong takes the restart's session.pong (R11): only one that echoes the
// ping of the restart in flight; any other is dropped. Then the checks of
// establishment run again, off pion's callback.
func (hc *hostConn) onPong(n string) {
	hc.mu.Lock()
	ok := hc.restarting && hc.pingN != "" && n == hc.pingN
	round := hc.restartAt
	if ok {
		hc.pingN = ""
	}
	hc.mu.Unlock()
	if ok {
		go hc.restarted(round)
	}
}

// sameRound reports whether the restart begun at round is still the one
// in flight: no later round began since, and the connection is open.
func (hc *hostConn) sameRound(round time.Time) bool {
	hc.mu.Lock()
	defer hc.mu.Unlock()
	return hc.restarting && !hc.closed && hc.restartAt.Equal(round)
}

// restarted ends a restart whose round trip came back (R3, R8): the peer's
// certificate is still cnf, a relay-only connection's pair is still
// relayed, and the lease still grants. Only then does the control plane
// hear connection.established. round is when the restart whose pong this
// is began: only that round is judged and reported, never a later one.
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
		// R8. A restart clears pion's selected pair, and pion (the
		// controlling side) nominates the new one a round trip after it is valid,
		// while data already flows over the best valid pair: the round trip
		// can come back first. So the check waits, bounded, for a pair, and
		// judges that one; none by then fails closed, as a pair whose local
		// candidate is not a relay one does.
		pair := hc.awaitRestartedPair()
		words = pairWords(pair, nil)
		// What happened during the wait comes first: a connection that
		// ended (a revocation, the lease) has its own reason, and a round
		// begun since is that round's to judge.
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
			// 'auto': nothing waits for the pair, which pion nominates only
			// after its relay acceptance wait when every pair is relayed.
			words = pairTypes(hc.pc)
		}
		hc.a.logf("connection %s: restart done: %s", hc.cid, words)
		hc.a.send(&wire.ConnectionEstablished{Envelope: env(), CID: hc.cid})
	}
}

// restartPairWait bounds R8's wait for a selected pair after a restart's
// round trip: a few nominations' round trips, and well inside the
// restart's completion deadline (the dashboard's 10 s from the control
// plane's acceptance, ADR-0017 §2), of which the round trip itself
// usually takes 1-3 s. restartPairPoll is how often it looks.
const (
	restartPairWait = 3 * time.Second
	restartPairPoll = 50 * time.Millisecond
)

// awaitRestartedPair is the selected pair with both its candidates, once
// pion has one, within restartPairWait; nil if none by then or the
// connection ended.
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

// pairTypes is the selected candidate pair's types for the log, local
// then remote ("pair relay/prflx"): types only, never an address.
func pairTypes(pc *webrtc.PeerConnection) string {
	return pairWords(pc.SCTP().Transport().ICETransport().GetSelectedCandidatePair())
}

// pairWords is pairTypes' words from what pion returned. pion's error can
// carry a whole candidate (its parse errors quote the candidate line,
// address and port included), so it is never printed: a fixed word only.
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

// onDisconnected sends connection.disconnected (v5) when an established
// connection's ICE went disconnected: the browser's word to ask for a
// restart. At most once in disconnectedEvery, never during a restart, and
// only on a session that negotiated the restart's version.
func (hc *hostConn) onDisconnected() {
	now := time.Now()
	hc.mu.Lock()
	ok := hc.established && !hc.closed &&
		!(hc.restarting && now.Sub(hc.restartAt) < restartInFlight) &&
		now.Sub(hc.disconnectedAt) >= disconnectedEvery
	if ok {
		hc.disconnectedAt = now
	}
	hc.mu.Unlock()
	if ok && hc.a.controlVersion() >= wire.VersionRestart {
		hc.a.send(&wire.ConnectionDisconnected{Envelope: env(), CID: hc.cid})
	}
}

// controlVersion is the version the control session negotiated, 0 with
// none.
func (a *Engine) controlVersion() int {
	a.mu.Lock()
	c := a.ctrl
	a.mu.Unlock()
	if c == nil {
		return 0
	}
	return c.version()
}
