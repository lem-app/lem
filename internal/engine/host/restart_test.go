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
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The ICE restart on the host: a real restart between two pion
// peers keeps the session and its streams, and each of the host's
// controls holds.

func restartCP(cp *fakeCP) { cp.helloAckProto = wire.VersionRestart }

// askRestart is the control plane's connection.restart for b.
func (h *harness) askRestart(b *browser, ice []wire.ICEServer) {
	if ice == nil {
		ice = []wire.ICEServer{}
	}
	h.session().send(&wire.ConnectionRestart{Envelope: env(), CID: b.cid, ICEServers: ice})
}

// established counts the connection.established the host sent for cid.
func (h *harness) established(cid string) int {
	n := 0
	for _, s := range h.sent(cid) {
		if s == "established" {
			n++
		}
	}
	return n
}

// offers returns the offers the host sent for cid, in order.
func (h *harness) offers(cid string) []*wire.ConnectionOffer {
	h.mu.Lock()
	defer h.mu.Unlock()
	var out []*wire.ConnectionOffer
	for _, v := range h.log {
		if m, ok := v.(*wire.ConnectionOffer); ok && m.CID == cid {
			out = append(out, m)
		}
	}
	return out
}

// ping waits for the host's stream-0 session.ping and returns its n.
func (b *browser) ping() string {
	b.h.t.Helper()
	for {
		f := b.next()
		if f.StreamID != 0 || controlType(f) != "session.ping" {
			continue
		}
		var m struct {
			Type string `json:"type"`
			N    string `json:"n"`
		}
		if err := json.Unmarshal(f.Payload, &m); err != nil || len(m.N) != 22 {
			b.h.t.Fatalf("session.ping %s", f.Payload)
		}
		return m.N
	}
}

func (b *browser) pong(n string) {
	msg, _ := json.Marshal(map[string]string{"type": "session.pong", "n": n})
	b.send(0, swsp.FlagSYN|swsp.FlagFIN, msg)
}

var ufragLine = regexp.MustCompile(`a=ice-ufrag:(\S+)`)

// A restart between two pion peers: the same data channel and terminal
// stream carry on, a second offer carries the same fingerprint with new
// ICE credentials, and the host reports established again only after the
// stream-0 round trip.
func TestRestartKeepsTheSession(t *testing.T) {
	h := newHarness(t, harnessOpts{cp: restartCP})
	b := h.establish(browserOpts{res: trmA})
	if resp, reset := b.open(1, terminalSYN(trmA)); reset != nil || !resp.IsSYN() {
		t.Fatalf("stream refused: %+v", reset)
	}
	b.send(1, swsp.FlagDAT, append([]byte{0}, "before"...))
	if f := b.nextOn(1); string(f.Payload) != "\x01before" {
		t.Fatalf("echo %q", f.Payload)
	}

	h.askRestart(b, nil)
	n := b.ping()
	if h.established(b.cid) != 1 {
		t.Fatal("SECURE: established again before the round trip")
	}
	b.pong(n)
	waitFor(t, func() bool { return h.established(b.cid) == 2 }, "established after the restart")

	offers := h.offers(b.cid)
	if len(offers) != 2 {
		t.Fatalf("%d offers", len(offers))
	}
	fp0, err0 := protocol.ParseSDPFingerprint(offers[0].SDP)
	fp1, err1 := protocol.ParseSDPFingerprint(offers[1].SDP)
	if err0 != nil || err1 != nil || !fp0.Equal(fp1) {
		t.Fatalf("SECURE: the restart's offer changed the certificate: %v %v", err0, err1)
	}
	u0, u1 := ufragLine.FindStringSubmatch(offers[0].SDP), ufragLine.FindStringSubmatch(offers[1].SDP)
	if u0 == nil || u1 == nil || u0[1] == u1[1] {
		t.Fatalf("the restart's offer kept its ICE credentials: %v %v", u0, u1)
	}
	b.send(1, swsp.FlagDAT, append([]byte{0}, "after"...))
	if f := b.nextOn(1); string(f.Payload) != "\x01after" {
		t.Fatalf("echo after the restart %q", f.Payload)
	}
	if h.res.openCount() != 1 {
		t.Fatalf("the terminal was opened %d times", h.res.openCount())
	}
}

// SECURE: ICE alone never reports a restart done: a pong with
// another n, or none, and the host stays silent; the restart's own n
// ends it.
func TestRestartNeedsTheRoundTrip(t *testing.T) {
	h := newHarness(t, harnessOpts{cp: restartCP})
	b := h.establish(browserOpts{res: trmA})
	h.askRestart(b, nil)
	n := b.ping()
	b.pong(strings.Repeat("A", 22))
	time.Sleep(time.Second)
	if h.established(b.cid) != 1 {
		t.Fatal("SECURE: established after a pong with another n")
	}
	b.pong(n)
	waitFor(t, func() bool { return h.established(b.cid) == 2 }, "established after the right pong")
	b.pong(n)
	time.Sleep(300 * time.Millisecond)
	if h.established(b.cid) != 2 {
		t.Fatal("SECURE: a second pong reported established again")
	}
}

// SECURE: a restart's answer whose fingerprint is not cnf ends the
// connection before it is applied.
func TestRestartAnswerWithAnotherFingerprintEnds(t *testing.T) {
	h := newHarness(t, harnessOpts{cp: restartCP})
	_, otherDER := mustCert(t)
	other := protocol.CertificateFingerprint(otherDER)
	var answers atomic.Int32
	b := h.establish(browserOpts{res: trmA, mangleAnswer: func(sdp string) string {
		if answers.Add(1) == 1 {
			return sdp
		}
		return replaceFingerprint(sdp, other)
	}})
	srds := h.srds.Load()
	h.askRestart(b, nil)
	if got := h.waitClosed(b.cid); got != "closed:lease" {
		t.Fatalf("SECURE: a restart answer with another fingerprint: %s", got)
	}
	if h.srds.Load() != srds {
		t.Fatal("SECURE: the answer with another fingerprint was applied")
	}
}

// SECURE: the host restarts only an established connection with
// no restart in flight and none in the last 5 s; any other restart ends
// the connection, and no offer is made for it.
func TestRestartRefusedEndsTheConnection(t *testing.T) {
	t.Run("in its handshake", func(t *testing.T) {
		h := newHarness(t, harnessOpts{cp: restartCP})
		b := h.newBrowser(browserOpts{res: trmA, noAnswer: true})
		h.find(func(v any) bool { m, ok := v.(*wire.ConnectionOffer); return ok && m.CID == b.cid }, "the offer")
		h.askRestart(b, nil)
		if got := h.waitClosed(b.cid); !strings.HasPrefix(got, "error:") {
			t.Fatalf("a restart in the handshake: %s", got)
		}
		if n := len(h.offers(b.cid)); n != 1 {
			t.Fatalf("SECURE: %d offers for a connection in its handshake", n)
		}
	})
	t.Run("in flight", func(t *testing.T) {
		h := newHarness(t, harnessOpts{cp: restartCP})
		b := h.establish(browserOpts{res: trmA})
		h.askRestart(b, nil)
		b.ping()
		h.askRestart(b, nil)
		if got := h.waitClosed(b.cid); got != "closed:failed" {
			t.Fatalf("SECURE: a second restart in flight: %s", got)
		}
		if n := len(h.offers(b.cid)); n != 2 {
			t.Fatalf("SECURE: %d offers", n)
		}
	})
	t.Run("within 5 s", func(t *testing.T) {
		h := newHarness(t, harnessOpts{cp: restartCP})
		b := h.establish(browserOpts{res: trmA})
		h.askRestart(b, nil)
		b.pong(b.ping())
		waitFor(t, func() bool { return h.established(b.cid) == 2 }, "the first restart")
		h.askRestart(b, nil)
		if got := h.waitClosed(b.cid); got != "closed:failed" {
			t.Fatalf("SECURE: a restart within 5 s of the last: %s", got)
		}
	})
	t.Run("an unknown connection", func(t *testing.T) {
		h := newHarness(t, harnessOpts{cp: restartCP})
		cid := rand16()
		h.session().send(&wire.ConnectionRestart{Envelope: env(), CID: cid, ICEServers: []wire.ICEServer{}})
		h.expectConnError(cid)
	})
}

// The control plane paces restarts 5 s apart from its acceptance; the
// host counts from their arrival, which jitter can bring closer. A restart
// 4.5 s after the last must still be taken, not end the connection.
func TestRestartPacedInsideTheControlPlanes(t *testing.T) {
	h := newHarness(t, harnessOpts{cp: restartCP})
	b := h.establish(browserOpts{res: trmA})
	start := time.Now()
	h.askRestart(b, nil)
	b.pong(b.ping())
	waitFor(t, func() bool { return h.established(b.cid) == 2 }, "the first restart")
	time.Sleep(time.Until(start.Add(4500 * time.Millisecond)))
	h.askRestart(b, nil)
	b.pong(b.ping())
	waitFor(t, func() bool { return h.established(b.cid) == 3 }, "a restart 4.5 s after the last")
}

// A revoked connection ends at once (connection.closed revoked), and a
// restart asked right after it makes no offer. The two reports may come
// in either order: close forgets the connection before it reports it
// closed, so the restart can find no connection (connection.error lease)
// first, or a closing one whose lease no longer grants (nothing sent).
// Either way the control plane forgets the connection on the first, and
// a browser only ever gets its uniform code for an error. (Not a test of
// BeginRestart, which never decides here: TestRestartOnlyWhenTheLeaseGrants
// is.)
func TestRestartAfterRevocationFindsNoConnection(t *testing.T) {
	h := newHarness(t, harnessOpts{cp: restartCP})
	b := h.establish(browserOpts{res: trmA})
	h.session().send(&wire.PolicyRevoke{Envelope: env(), Epoch: 0, PermitIDs: []string{b.jti}})
	h.askRestart(b, nil)
	waitFor(t, func() bool {
		for _, s := range h.sent(b.cid) {
			if s == "closed:revoked" {
				return true
			}
		}
		return false
	}, "the revocation's connection.closed")
	time.Sleep(300 * time.Millisecond)
	for _, s := range h.sent(b.cid) {
		if (strings.HasPrefix(s, "closed:") || strings.HasPrefix(s, "error:")) && s != "closed:revoked" && s != "error:lease" {
			t.Fatalf("a revoked connection reported %s: %v", s, h.sent(b.cid))
		}
	}
	if n := len(h.offers(b.cid)); n != 1 {
		t.Fatalf("SECURE: a revoked connection made %d offers", n)
	}
}

// SECURE (the re-check after the round trip): a connection that must
// run relayed and whose restarted pair is not is ended, and the host never
// reports it established again. The hook demands a relayed pair after a
// restart only, so the connection is established direct first.
func TestRestartedPairMustBeRelayedWhenRequired(t *testing.T) {
	h := newHarness(t, harnessOpts{cp: restartCP, hooks: hooks{restartRequireRelayPair: true}})
	b := h.establish(browserOpts{res: trmA})
	h.askRestart(b, nil)
	b.pong(b.ping())
	if got := h.waitClosed(b.cid); got != "closed:failed" {
		t.Fatalf("SECURE: a restarted direct pair where a relayed one is required: %s", got)
	}
	if n := h.established(b.cid); n != 1 {
		t.Fatalf("SECURE: established %d times", n)
	}
}

// SECURE (the re-check after the round trip): a peer certificate that
// is not cnf after a restart ends the connection before it is reported
// established. DTLS is not renegotiated by a restart, so the hook stands
// in for a stack that would.
func TestRestartedCertificateMustBeCnf(t *testing.T) {
	_, other := mustCert(t)
	h := newHarness(t, harnessOpts{cp: restartCP, hooks: hooks{restartRemoteCert: func([]byte) []byte { return other }}})
	b := h.establish(browserOpts{res: trmA})
	h.askRestart(b, nil)
	b.pong(b.ping())
	if got := h.waitClosed(b.cid); got != "closed:lease" {
		t.Fatalf("SECURE: another certificate after a restart: %s", got)
	}
	if n := h.established(b.cid); n != 1 {
		t.Fatalf("SECURE: established %d times", n)
	}
}

// SECURE: a relay-only connection restarts relay-only: with the fresh
// relay servers it gathers relay candidates alone, sends no other, and its
// restarted pair is relayed.
func TestRestartKeepsRelayOnly(t *testing.T) {
	var gmu sync.Mutex
	var after []string
	var restarting atomic.Bool
	h := newHarness(t, harnessOpts{cp: restartCP, turn: true, hooks: hooks{onGathered: func(c *webrtc.ICECandidate) {
		if restarting.Load() {
			gmu.Lock()
			after = append(after, c.Typ.String())
			gmu.Unlock()
		}
	}}})
	b := h.establish(browserOpts{res: trmA, transport: "relay", permitMut: func(c *protocol.ConnectionClaims) {
		c.Transport = protocol.TransportRelay
	}})
	restarting.Store(true)
	h.askRestart(b, []wire.ICEServer{{URLs: []string{h.turnURL}, Username: "lem", Credential: "lempass"}})
	b.pong(b.ping())
	waitFor(t, func() bool { return h.established(b.cid) == 2 }, "established after the restart")
	gmu.Lock()
	defer gmu.Unlock()
	if len(after) == 0 {
		t.Fatal("no candidate gathered in the restart")
	}
	for _, typ := range after {
		if typ != "relay" {
			t.Fatalf("SECURE: gathered a %s candidate in a relay-only restart", typ)
		}
	}
	hc := h.engine.conn(b.cid)
	if hc == nil {
		t.Fatal("the connection is gone")
	}
	hc.mu.Lock()
	pc := hc.pc
	hc.mu.Unlock()
	if !selectedPairIsRelay(pc) {
		t.Fatal("SECURE: the restarted pair is not relayed")
	}
}

// The host's connection.disconnected: once in 5 s, for an established
// connection, and only on a session at version 5.
func TestDisconnectedWord(t *testing.T) {
	count := func(h *harness, cid string) int {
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
	h := newHarness(t, harnessOpts{cp: restartCP})
	b := h.establish(browserOpts{res: trmA})
	hc := h.engine.conn(b.cid)
	hc.onDisconnected()
	hc.onDisconnected()
	waitFor(t, func() bool { return count(h, b.cid) == 1 }, "connection.disconnected")
	time.Sleep(200 * time.Millisecond)
	if n := count(h, b.cid); n != 1 {
		t.Fatalf("%d connection.disconnected within 5 s", n)
	}

	h4 := newHarness(t, harnessOpts{cp: func(cp *fakeCP) { cp.helloAckProto = wire.VersionAppSharing }})
	b4 := h4.establish(browserOpts{res: trmA})
	h4.engine.conn(b4.cid).onDisconnected()
	time.Sleep(300 * time.Millisecond)
	if n := count(h4, b4.cid); n != 0 {
		t.Fatalf("connection.disconnected on a version 4 session: %d", n)
	}
	if h4.session().code.Load() != 0 {
		t.Fatal("the version 4 session closed")
	}
}

// pongOf takes only a stream-0 SYN of exactly {type, n}.
func TestPongOf(t *testing.T) {
	ok := swsp.BuildFrame(0, swsp.FlagSYN|swsp.FlagFIN, []byte(`{"type":"session.pong","n":"abc"}`))
	if n, is := pongOf(ok); !is || n != "abc" {
		t.Fatalf("pong: %q %v", n, is)
	}
	swapped := swsp.BuildFrame(0, swsp.FlagSYN|swsp.FlagFIN, []byte(`{"n":"abc","type":"session.pong"}`))
	if n, is := pongOf(swapped); !is || n != "abc" {
		t.Fatalf("pong, members swapped: %q %v", n, is)
	}
	for _, bad := range [][]byte{
		swsp.BuildFrame(1, swsp.FlagSYN, []byte(`{"type":"session.pong","n":"abc"}`)),
		swsp.BuildFrame(0, swsp.FlagDAT, []byte(`{"type":"session.pong","n":"abc"}`)),
		swsp.BuildFrame(0, swsp.FlagSYN, []byte(`{"type":"session.pong","n":"abc","x":1}`)),
		swsp.BuildFrame(0, swsp.FlagSYN, []byte(`{"type":"session.pong","n":""}`)),
		swsp.BuildFrame(0, swsp.FlagSYN, []byte(`{"type":"session.pong","n":"abc"}{}`)),
		swsp.BuildFrame(0, swsp.FlagSYN, []byte(`{"type":"session.pong","n":"abc"}}`)),
		swsp.BuildFrame(0, swsp.FlagSYN, []byte(`{"type":"window_update","stream_id":1,"max_bytes":1}`)),
	} {
		if _, is := pongOf(bad); is {
			t.Fatalf("taken as a pong: %x", bad)
		}
	}
}

// The pair's words in the log are candidate types or a fixed word, never
// pion's error: pion's candidate parse errors quote the whole candidate
// (ice candidate_base.go: "%w: %v in %s" with the raw line), so a remote
// candidate that fails its round trip would put an address in the log.
func TestPairWordsNeverPrintAnAddress(t *testing.T) {
	raw := "candidate:1 1 udp 2130706431 203.0.113.7 notaport typ srflx raddr 198.51.100.9 rport 4242"
	err := fmt.Errorf("%w: %v in %s", errors.New("failed to parse port"), errors.New(`strconv.ParseUint: parsing "notaport": invalid syntax`), raw)
	got := pairWords(nil, err)
	if got != "no selected pair (error)" {
		t.Fatalf("SECURE: pairWords with pion's error = %q, want the fixed word", got)
	}
	for _, leak := range []string{"203.0.113.7", "198.51.100.9", "4242", "notaport", "candidate:"} {
		if strings.Contains(got, leak) {
			t.Fatalf("SECURE: the pair's log words %q carry %q from pion's error", got, leak)
		}
	}
	if got := pairWords(nil, nil); got != "no selected pair" {
		t.Fatalf("pairWords(nil, nil) = %q", got)
	}
	pair := &webrtc.ICECandidatePair{
		Local:  &webrtc.ICECandidate{Typ: webrtc.ICECandidateTypeRelay, Address: "203.0.113.7", Port: 4242},
		Remote: &webrtc.ICECandidate{Typ: webrtc.ICECandidateTypePrflx, Address: "198.51.100.9", Port: 4243},
	}
	if got := pairWords(pair, nil); got != "pair relay/prflx" {
		t.Fatalf("SECURE: pairWords of a pair = %q, want the types alone", got)
	}
}

// lateRelayPair is the relayed-pair wait's view of pion's selected pair after a restart: no
// pair until after has passed since its first read, then pair (nil: none
// ever). The connection under test is direct, so what the check judges is
// only what the hook gives.
func lateRelayPair(after time.Duration, pair *webrtc.ICECandidatePair) pairRead {
	var mu sync.Mutex
	var first time.Time
	return func(*webrtc.ICECandidatePair, error) (*webrtc.ICECandidatePair, error) {
		mu.Lock()
		defer mu.Unlock()
		if first.IsZero() {
			first = time.Now()
		}
		if pair == nil || time.Since(first) < after {
			return nil, nil
		}
		return pair, nil
	}
}

func pairOf(local, remote webrtc.ICECandidateType) *webrtc.ICECandidatePair {
	return &webrtc.ICECandidatePair{Local: &webrtc.ICECandidate{Typ: local}, Remote: &webrtc.ICECandidate{Typ: remote}}
}

// The relayed-pair wait with a pair nominated after the round trip came back (pion nominates
// about a round trip after the pair is valid, and data flows before): the
// check waits for it, within restartPairWait, and a relayed one is
// accepted.
func TestRestartedPairNominatedLateIsAccepted(t *testing.T) {
	h := newHarness(t, harnessOpts{cp: restartCP, hooks: hooks{
		restartRequireRelayPair: true,
		restartSelectedPair:     lateRelayPair(restartPairWait/3, pairOf(webrtc.ICECandidateTypeRelay, webrtc.ICECandidateTypeRelay)),
	}})
	b := h.establish(browserOpts{res: trmA})
	h.askRestart(b, nil)
	b.pong(b.ping())
	waitFor(t, func() bool { return h.established(b.cid) == 2 }, "established after a late nomination")
	for _, s := range h.sent(b.cid) {
		if strings.HasPrefix(s, "closed:") {
			t.Fatalf("a relayed pair nominated late ended the connection: %s", s)
		}
	}
}

// SECURE: the wait never makes a pair that is not relayed pass: one
// nominated late whose local candidate is not a relay one ends the
// connection, which is never reported established again.
func TestRestartedPairNominatedLateNotRelayedIsRefused(t *testing.T) {
	h := newHarness(t, harnessOpts{cp: restartCP, hooks: hooks{
		restartRequireRelayPair: true,
		restartSelectedPair:     lateRelayPair(restartPairWait/3, pairOf(webrtc.ICECandidateTypeHost, webrtc.ICECandidateTypeRelay)),
	}})
	b := h.establish(browserOpts{res: trmA})
	h.askRestart(b, nil)
	b.pong(b.ping())
	if got := h.waitClosed(b.cid); got != "closed:failed" {
		t.Fatalf("SECURE: a late pair that is not relayed: %s", got)
	}
	if n := h.established(b.cid); n != 1 {
		t.Fatalf("SECURE: established %d times", n)
	}
}

// SECURE: no selected pair by the end of the wait fails closed: the
// connection ends, not before the wait is out, and is never reported
// established again.
func TestRestartedPairNoneByTheDeadlineIsRefused(t *testing.T) {
	h := newHarness(t, harnessOpts{cp: restartCP, hooks: hooks{
		restartRequireRelayPair: true,
		restartSelectedPair:     lateRelayPair(0, nil),
	}})
	b := h.establish(browserOpts{res: trmA})
	h.askRestart(b, nil)
	n := b.ping()
	start := time.Now()
	b.pong(n)
	if got := h.waitClosed(b.cid); got != "closed:failed" {
		t.Fatalf("SECURE: no selected pair after a relay-only restart: %s", got)
	}
	if d := time.Since(start); d < restartPairWait-200*time.Millisecond {
		t.Fatalf("ended %v after the pong: the wait for a pair was not kept", d)
	}
	if n := h.established(b.cid); n != 1 {
		t.Fatalf("SECURE: established %d times", n)
	}
}

// lockedBuf is a log the engine writes while the test reads it.
type lockedBuf struct {
	mu sync.Mutex
	b  strings.Builder
}

func (l *lockedBuf) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuf) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

// A connection revoked during the wait for a relayed pair ends as revoked, and
// its log says the restart was abandoned because it ended, never that
// its pair was not relayed.
func TestRestartedPairWaitEndedByARevocation(t *testing.T) {
	var logs lockedBuf
	var once sync.Once
	var h *harness
	var b *browser
	h = newHarness(t, harnessOpts{cp: restartCP, logTo: &logs, hooks: hooks{
		restartRequireRelayPair: true,
		restartSelectedPair: func(*webrtc.ICECandidatePair, error) (*webrtc.ICECandidatePair, error) {
			// The first look: the revocation comes during the wait.
			once.Do(func() {
				go h.session().send(&wire.PolicyRevoke{Envelope: env(), Epoch: 0, PermitIDs: []string{b.jti}})
			})
			return nil, nil
		},
	}})
	b = h.establish(browserOpts{res: trmA})
	h.askRestart(b, nil)
	b.pong(b.ping())
	if got := h.waitClosed(b.cid); got != "closed:revoked" {
		t.Fatalf("a connection revoked during the pair wait: %s", got)
	}
	waitFor(t, func() bool { return strings.Contains(logs.String(), "restart abandoned (ended)") }, "the abandoned restart's line")
	if strings.Contains(logs.String(), "not relayed") {
		t.Fatalf("the log says the pair was not relayed for a revoked connection:\n%s", logs.String())
	}
	if n := h.established(b.cid); n != 1 {
		t.Fatalf("SECURE: established %d times", n)
	}
}

// The relayed-pair waiter judges its own round only: when another round began during
// its wait (made here by moving the round's start, as a second restart
// would), it neither reports established nor ends the connection, and
// leaves the restart in flight for the round that is.
func TestRestartedPairWaitDoesNotJudgeALaterRound(t *testing.T) {
	var logs lockedBuf
	var once sync.Once
	var h *harness
	var b *browser
	h = newHarness(t, harnessOpts{cp: restartCP, logTo: &logs, hooks: hooks{
		restartRequireRelayPair: true,
		restartSelectedPair: func(*webrtc.ICECandidatePair, error) (*webrtc.ICECandidatePair, error) {
			once.Do(func() {
				hc := h.engine.conn(b.cid)
				hc.mu.Lock()
				hc.restartAt = hc.restartAt.Add(time.Second)
				hc.mu.Unlock()
			})
			return pairOf(webrtc.ICECandidateTypeRelay, webrtc.ICECandidateTypeRelay), nil
		},
	}})
	b = h.establish(browserOpts{res: trmA})
	h.askRestart(b, nil)
	b.pong(b.ping())
	waitFor(t, func() bool { return strings.Contains(logs.String(), "restart abandoned (superseded)") }, "the superseded restart's line")
	time.Sleep(300 * time.Millisecond)
	if n := h.established(b.cid); n != 1 {
		t.Fatalf("an earlier round's waiter reported a later round established (%d)", n)
	}
	for _, s := range h.sent(b.cid) {
		if strings.HasPrefix(s, "closed:") {
			t.Fatalf("an earlier round's waiter ended the connection: %s", s)
		}
	}
	hc := h.engine.conn(b.cid)
	hc.mu.Lock()
	inFlight := hc.restarting
	hc.mu.Unlock()
	if !inFlight {
		t.Fatal("an earlier round's waiter ended the later round's restart")
	}
}
