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
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The whole path: permit, offer with HP (verified by the browser as
// lem-protocol.js would), answer, DTLS, the certificate check,
// session.hello first, an admitted terminal stream, data both ways.
func TestConnectTerminalEndToEnd(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{})
	b := h.establish(browserOpts{res: trmA})
	resp, reset := b.open(1, terminalSYN(trmA))
	if reset != nil || !resp.IsSYN() || len(resp.Payload) != 0 {
		t.Fatalf("stream refused: %+v %s", reset, resp.Payload)
	}
	// [0 stdin][bytes] in, [1 stdout][bytes] out (term.js's framing).
	b.send(1, swsp.FlagDAT, append([]byte{0}, "echo me"...))
	if f := b.next(); f.StreamID != 1 || string(f.Payload) != "\x01echo me" {
		t.Fatalf("echo: stream %d %q", f.StreamID, f.Payload)
	}
	// [4][cols u16 LE][rows u16 LE] is a resize.
	b.send(1, swsp.FlagDAT, []byte{4, 132, 0, 50, 0})
	waitFor(t, func() bool {
		h.res.mu.Lock()
		defer h.res.mu.Unlock()
		return len(h.res.resizes) == 1 && h.res.resizes[0] == [2]uint16{132, 50}
	}, "resize to 132x50")
	// The browser's FIN ends the attachment; the host answers with its
	// own FIN carrying the exit trailer.
	b.send(1, swsp.FlagFIN, nil)
	if f := b.next(); f.StreamID != 1 || !f.IsFIN() || string(f.Payload) != `{"exit_code":0}` {
		t.Fatalf("after FIN: stream %d flags %d %q", f.StreamID, f.Flags, f.Payload)
	}
	got := h.sent(b.cid)
	if got[0] != "offer" || !slices.Contains(got, "established") {
		t.Fatalf("engine messages for the connection: %v", got)
	}
	if h.srds.Load() != 1 {
		t.Fatalf("SetRemoteDescription ran %d times", h.srds.Load())
	}
	h.res.mu.Lock()
	defer h.res.mu.Unlock()
	if c := h.res.opens[0]; c.ref != (protocol.Ref{Kind: protocol.KindTerminal, ID: trmA}) || c.cols != 80 || c.rows != 24 {
		t.Fatalf("façade call %+v", c)
	}
}

// Nothing a
// peer sends before session.hello reaches a session; the peer gets one
// stream-0 error saying why and the connection ends, rather than hanging.
// Sent here after the host's data channel opened but while its
// certificate check is still running, so a session attached before the
// check would answer instead.
func TestStreamBeforeCertificateCheckIsNotAdmitted(t *testing.T) {
	t.Parallel()
	release := make(chan struct{})
	h := newHarness(t, harnessOpts{hooks: hooks{beforeCertCheck: func() { <-release }}})
	b := h.newBrowser(browserOpts{res: trmA, onOpen: func(b *browser) {
		go func() {
			time.Sleep(100 * time.Millisecond)
			b.connect()
			b.send(9, swsp.FlagSYN, []byte(terminalSYN(trmA)))
			// The check then passes inside the grace before the close: the
			// session must still not start.
			time.Sleep(100 * time.Millisecond)
			close(release)
		}()
	}})
	b.waitOpen()
	expectEarlyFrameRefusal(t, h, b)
}

// The fork's runtime sends connect the moment the data channel opens; under
// the rule that is a protocol error, and it is reported, not hung on.
func TestFrameBeforeSessionHelloClosesLoudly(t *testing.T) {
	t.Parallel()
	// The short stall keeps the order fixed: connect leaves before the
	// host could have sent session.hello.
	h := newHarness(t, harnessOpts{hooks: hooks{beforeCertCheck: func() { time.Sleep(200 * time.Millisecond) }}})
	b := h.newBrowser(browserOpts{res: trmA, onOpen: func(b *browser) { b.connect() }})
	b.waitOpen()
	expectEarlyFrameRefusal(t, h, b)
}

func expectEarlyFrameRefusal(t *testing.T, h *harness, b *browser) {
	t.Helper()
	f := b.next()
	if f.StreamID != 0 || string(f.Payload) != string(earlyFrameError) {
		t.Fatalf("first frame: stream %d %s", f.StreamID, f.Payload)
	}
	if end := h.waitClosed(b.cid); end != "error:lease" && end != "closed:failed" {
		t.Fatalf("ended with %s", end)
	}
	select {
	case f := <-b.frames:
		t.Fatalf("a frame after the refusal: stream %d %s", f.StreamID, f.Payload)
	case <-time.After(300 * time.Millisecond):
	}
	if n := h.res.openCount(); n != 0 {
		t.Fatalf("%d stream(s) opened", n)
	}
}

// A race: if HandleAnswer called SetRemoteDescription before the
// verification state existed, a fast DTLS would open the channel first and
// the host would close it. Every check runs before SetRemoteDescription, so
// even a 3 s stall right after it cannot fail the connection.
func TestHandshakeOrderingSurvivesAStallAfterSetRemote(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{hooks: hooks{afterSetRemote: func() { time.Sleep(3 * time.Second) }}})
	b := h.establish(browserOpts{res: trmA})
	if _, reset := b.open(1, terminalSYN(trmA)); reset != nil {
		t.Fatalf("refused: %+v", reset)
	}
}

// A connection.request with an invalid permit creates no
// PeerConnection and gathers no candidate; only connection.error leaves,
// with the reason for the CP's audit.
func TestInvalidPermitCreatesNoPeerConnection(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{})
	_, der, _ := newCertificateDER()
	fp := protocol.CertificateFingerprint(der)
	mint := func(res string, mut func(*protocol.ConnectionClaims)) func() (string, string) {
		return func() (string, string) {
			p, cid, _ := h.cp.connPermit(t, fp, res, mut)
			return p, cid
		}
	}
	otherKey := func() (string, string) { // signed by a key that is not an anchor
		h.cp.mu.Lock()
		saved := h.cp.signKey
		_, h.cp.signKey, _ = ed25519.GenerateKey(nil)
		h.cp.mu.Unlock()
		defer func() { h.cp.mu.Lock(); h.cp.signKey = saved; h.cp.mu.Unlock() }()
		return mint(trmA, nil)()
	}
	otherKid := func() (string, string) {
		h.cp.mu.Lock()
		saved := h.cp.kid
		h.cp.kid = "k-unknown"
		h.cp.mu.Unlock()
		defer func() { h.cp.mu.Lock(); h.cp.kid = saved; h.cp.mu.Unlock() }()
		return mint(trmA, nil)()
	}
	cases := []struct {
		name   string
		permit func() (string, string)
		reason string
	}{
		{"garbage", func() (string, string) { return "a.b.c", rand16() }, "malformed"},
		{"signature", otherKey, "signature"},
		{"unknown kid", otherKid, "header"},
		{"other machine", mint(trmA, func(c *protocol.ConnectionClaims) { c.Audience = "lem:machine:m_other" }), "binding"},
		{"nonexistent resource", mint(appB, nil), "resource"},
		{"other tenant", mint(trmA, func(c *protocol.ConnectionClaims) { c.Tenant = "t_other" }), "binding"},
		{"stale key version", mint(trmA, func(c *protocol.ConnectionClaims) { c.KeyVersion = 2 }), "binding"},
		{"cid mismatch", func() (string, string) { p, _ := mint(trmA, nil)(); return p, rand16() }, "binding"},
		{"other subject", mint(trmA, func(c *protocol.ConnectionClaims) { c.Subject = "u_mallory" }), "principal"},
		{"old epoch", func() (string, string) {
			if err := h.res.store.RaiseEpoch(3); err != nil {
				t.Fatal(err)
			}
			return mint(trmA, nil)() // the fake CP still mints pev 0
		}, "epoch"},
	}
	for _, c := range cases {
		name := c.name
		permit, cid := c.permit()
		h.request(cid, permit, "", nil)
		e := h.expectConnError(cid)
		if e.Reason != c.reason || e.Code != "rejected" {
			t.Errorf("%s: connection.error %+v, want reason %s", name, e, c.reason)
		}
		if got := h.sent(cid); len(got) != 1 {
			t.Errorf("%s: engine sent %v for the cid, want only the error", name, got)
		}
	}
	if n := h.pcs.Load(); n != 0 {
		t.Fatalf("%d PeerConnection(s) created for refused permits", n)
	}
}

// A replayed permit, whether resent for its own cid or after a
// connection used it, is refused (the jti/cid cache).
func TestReplayedPermitIsRefused(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{})
	b := h.establish(browserOpts{res: trmA})
	h.request(b.cid, b.permit, "", nil)
	if e := h.expectConnError(b.cid); e.Reason != "replay" {
		t.Fatalf("replay: %+v", e)
	}
	if n := h.pcs.Load(); n != 1 {
		t.Fatalf("%d PeerConnections, want only the first", n)
	}
}

// The answer's fingerprint
// must be the permit's cnf, checked before SetRemoteDescription.
func TestAnswerFingerprintNotThePermitsIsRefusedBeforeSetRemote(t *testing.T) {
	t.Parallel()
	_, otherDER, _ := newCertificateDER()
	other := protocol.CertificateFingerprint(otherDER)
	cases := map[string]browserOpts{
		"signaling substitutes fp_B":       {res: trmA, mangleAnswer: func(sdp string) string { return replaceFingerprint(sdp, other) }},
		"permit names another certificate": {res: trmA, permitFP: &other},
		"two fingerprint values": {res: trmA, mangleAnswer: func(sdp string) string {
			return strings.Replace(sdp, "a=fingerprint:", "a=fingerprint:sha-256 "+hexFP(other)+"\r\na=fingerprint:", 1)
		}},
	}
	for name, o := range cases {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t, harnessOpts{})
			b := h.newBrowser(o)
			if e := h.expectConnError(b.cid); e.Reason != "lease" {
				t.Fatalf("connection.error %+v", e)
			}
			if n := h.srds.Load(); n != 0 {
				t.Fatal("SetRemoteDescription ran for a refused answer")
			}
			if slices.Contains(h.sent(b.cid), "established") {
				t.Fatal("established")
			}
		})
	}
}

// The answer advertises P.cnf but DTLS presents another certificate;
// with pion's own fingerprint check disabled by the test hook, only the
// post-DTLS check stands, and it must close the connection.
func TestPeerCertificateMismatchAfterDTLSCloses(t *testing.T) {
	t.Parallel()
	_, permitDER, _ := newCertificateDER()
	cnf := protocol.CertificateFingerprint(permitDER)
	h := newHarness(t, harnessOpts{hooks: hooks{disablePionFingerprintCheck: true}})
	b := h.newBrowser(browserOpts{res: trmA, permitFP: &cnf, mangleAnswer: func(sdp string) string { return replaceFingerprint(sdp, cnf) }})
	if e := h.expectConnError(b.cid); e.Reason != "lease" {
		t.Fatalf("connection.error %+v", e)
	}
	if h.srds.Load() != 1 {
		t.Fatal("the answer should have passed AcceptAnswer")
	}
	if slices.Contains(h.sent(b.cid), "established") {
		t.Fatal("a connection with the wrong certificate was established")
	}
	if h.res.openCount() != 0 {
		t.Fatal("a stream was admitted")
	}
}

// The browser's fingerprint check, through the same Go check the frame's
// lem-protocol.js mirrors: signaling replacing fp_H in the offer makes the
// browser abort before answering.
func TestSubstitutedHostFingerprintAbortsTheBrowser(t *testing.T) {
	t.Parallel()
	_, der, _ := newCertificateDER()
	other := protocol.CertificateFingerprint(der)
	h := newHarness(t, harnessOpts{})
	b := h.newBrowser(browserOpts{res: trmA, mangleOffer: func(sdp string) string { return replaceFingerprint(sdp, other) }})
	select {
	case err := <-b.verifyErr:
		if err != protocol.ErrHostProof {
			t.Fatalf("got %v", err)
		}
	case <-time.After(waitLong):
		t.Fatal("the browser accepted a substituted host fingerprint")
	}
}

// Every SYN is admitted against the connection's one resource and
// action; anything else gets the same not_found reset bytes. view mode is
// unsupported in the alpha, and a provider's step-6 code passes through.
func TestStreamAdmission(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{cp: sharingCP}) // view mode needs version 2 (TestSharingDarkOnVersionOneSession)
	b := h.establish(browserOpts{res: trmA})
	refused := []string{
		terminalSYN(trmB), // another terminal that exists
		`{"type":"http","resource":"` + appA + `","method":"GET","pathname":"/"}`,       // app under a terminal permit
		`{"type":"websocket","resource":"` + trmA + `","pathname":"/"}`,                 // terminal ID as an app
		`{"type":"shell","resource":"` + trmA + `"}`,                                    // fork stream type
		`{"type":"file","op":"get","path":"/etc/passwd"}`,                               // no resource at all
		`{"resource":"` + trmA + `","mode":"control"}`,                                  // no type (fork default http)
		`{"type":"terminal","resource":"` + trmA + `","Resource":"` + trmB + `"}`,       // case-folded duplicate
		`{"type":"terminal","Resource":"x","resource":"` + trmA + `","mode":"control"}`, // a lax parse would admit this one
		`{"Type":"http","type":"terminal","resource":"` + trmA + `","mode":"control"}`,
		`{"type":"terminal","resource":"` + trmA + `","mode":"control","mode":"control"}`,
		`{"type":"terminal","resource":"` + trmA + `","mode":"admin"}`,     // unknown mode
		`{"type":"terminal","resource":["` + trmA + `"],"mode":"control"}`, // not a string
		`not json`,
	}
	var first []byte
	for i, syn := range refused {
		f, reset := b.open(uint32(10+i), syn)
		if reset == nil || reset.Code != "not_found" || reset.Message != "not found" {
			t.Fatalf("SYN %s: %+v %s", syn, reset, f.Payload)
		}
		// Identical bytes apart from the stream number.
		norm := []byte(strings.Replace(string(f.Payload), `"stream_id":`+itoa(10+i), `"stream_id":N`, 1))
		if first == nil {
			first = norm
		} else if string(norm) != string(first) {
			t.Fatalf("refusals differ: %s vs %s", norm, first)
		}
	}
	// view is admitted by the owner's terminal.attach, and
	// reaches the resource side as view; any other mode is not_found.
	if _, reset := b.open(40, `{"type":"terminal","resource":"`+trmA+`","mode":"view"}`); reset != nil {
		t.Fatalf("view mode: %+v", reset)
	}
	h.res.mu.Lock()
	last := h.res.opens[len(h.res.opens)-1]
	h.res.mu.Unlock()
	if last.mode != AttachView {
		t.Fatalf("view mode reached the resource side as %q", last.mode)
	}
	if _, reset := b.open(49, `{"type":"terminal","resource":"`+trmA+`","mode":"admin"}`); reset == nil || reset.Code != "not_found" {
		t.Fatalf("mode admin: %+v", reset)
	}
	h.res.mu.Lock()
	h.res.openErr = resource.Errorf(resource.ErrUnavailable, "terminal session is not running", "detail that must not leave")
	h.res.mu.Unlock()
	if f, reset := b.open(41, terminalSYN(trmA)); reset == nil || reset.Code != "unavailable" || reset.Message != "unavailable" ||
		strings.Contains(string(f.Payload), "detail") || strings.Contains(string(f.Payload), "running") {
		t.Fatalf("provider code: %+v %s", reset, f.Payload)
	}
	// The resource side's own not_found refusal is the same uniform reset.
	h.res.mu.Lock()
	h.res.openErr = resource.NotFound()
	h.res.mu.Unlock()
	if f, reset := b.open(43, terminalSYN(trmA)); reset == nil ||
		strings.Replace(string(f.Payload), `"stream_id":43`, `"stream_id":N`, 1) != string(first) {
		t.Fatalf("resource-side not_found: %+v %s, want %s", reset, f.Payload, first)
	}
	h.res.mu.Lock()
	h.res.openErr = nil
	delete(h.res.exists, protocol.Ref{Kind: protocol.KindTerminal, ID: trmA})
	h.res.mu.Unlock()
	if _, reset := b.open(42, terminalSYN(trmA)); reset == nil || reset.Code != "not_found" {
		t.Fatalf("deleted resource: %+v", reset)
	}
	if n := h.res.openCount(); n != 3 {
		t.Fatalf("façade opened %d streams, want 3 (the view one, the unavailable and the not_found one)", n)
	}
}

// An app permit admits http and websocket streams for that app only, and
// both are framed as the runtime (connection.js) speaks them: the request
// and its body out, {status, headers} and the body back; the WebSocket
// open with its origin passed to the upstream unchanged (the Origin rule
// is the resource side's), the subprotocol back, [type][message] both
// ways, and the upstream's close code in the FIN.
func TestAppPermitAdmitsHTTPAndWebSocket(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{})
	b := h.establish(browserOpts{res: appA})

	// GET, SYN|FIN: no body.
	b.send(1, swsp.FlagSYN|swsp.FlagFIN, []byte(`{"type":"http","resource":"`+appA+`","method":"GET","pathname":"/x?y=1","headers":{"accept":"*/*"}}`))
	meta, body := b.response(1)
	if meta.Status != 200 || body != "hello /x?y=1" {
		t.Fatalf("GET: %+v %q", meta, body)
	}

	// POST with a body in DAT frames, ended by FIN; Origin as the worker
	// sends it for an attributed request.
	b.send(3, swsp.FlagSYN, []byte(`{"type":"http","resource":"`+appA+`","method":"POST","pathname":"/echo","headers":{"origin":"https://own.example","content-type":"text/plain"},"contentLength":10}`))
	b.send(3, swsp.FlagDAT, []byte("hello"))
	b.send(3, swsp.FlagDAT, []byte("world"))
	b.send(3, swsp.FlagFIN, nil)
	meta, body = b.response(3)
	if meta.Status != 200 || body != "helloworld" {
		t.Fatalf("POST: %+v %q", meta, body)
	}
	if c, ok := meta.Headers["Set-Cookie"].([]any); !ok || len(c) != 2 {
		t.Fatalf("two Set-Cookie values must stay a list: %#v", meta.Headers["Set-Cookie"])
	}
	if _, ok := meta.Headers["Connection"]; ok {
		t.Fatal("a hop-by-hop header reached the browser")
	}

	// WebSocket.
	resp, reset := b.open(5, `{"type":"websocket","resource":"`+appA+`","pathname":"/ws","headers":{"origin":"https://own.example","sec-websocket-protocol":"chat.v1, other"}}`)
	if reset != nil || !resp.IsSYN() || string(resp.Payload) != `{"protocol":"chat.v1"}` {
		t.Fatalf("websocket open: %+v %s", reset, resp.Payload)
	}
	b.send(5, swsp.FlagDAT, append([]byte{0}, "ping"...))
	if f := b.nextOn(5); string(f.Payload) != "\x00ping" {
		t.Fatalf("echo: %q", f.Payload)
	}
	big := make([]byte, 3*swsp.MaxChunkSize)
	for i := range big {
		big[i] = byte(i)
	}
	msg := append([]byte{1}, big...)
	for off := 0; off < len(msg); off += swsp.MaxChunkSize {
		end := min(off+swsp.MaxChunkSize, len(msg))
		flags := uint16(swsp.FlagDAT)
		if end < len(msg) {
			flags |= swsp.FlagMORE
		}
		b.send(5, flags, msg[off:end])
	}
	var got []byte
	for {
		f := b.nextOn(5)
		got = append(got, f.Payload...)
		if !f.IsMORE() {
			break
		}
	}
	if !bytes.Equal(got, msg) {
		t.Fatalf("a %d-byte binary message came back as %d bytes", len(msg), len(got))
	}
	b.send(5, swsp.FlagDAT, append([]byte{0}, "bye"...))
	if f := b.nextOn(5); !f.IsFIN() || string(f.Payload) != `{"code":4001,"reason":"bye"}` {
		t.Fatalf("close: flags %d %q", f.Flags, f.Payload)
	}
	for _, o := range h.res.up.seen() {
		if o != "" && o != "https://own.example" {
			t.Fatalf("the upstream saw Origin %q: the transport must pass it through", o)
		}
	}
	if seen := h.res.up.seen(); len(seen) != 3 || seen[1] != "https://own.example" || seen[2] != "https://own.example" {
		t.Fatalf("Origins at the upstream: %q", seen)
	}
	if _, reset := b.open(9, terminalSYN(trmA)); reset == nil || reset.Code != "not_found" {
		t.Fatalf("terminal under an app permit: %+v", reset)
	}
}

// The ICE cap: more than 100 candidates for one cid closes it.
func TestICECandidateCap(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{})
	b := h.newBrowser(browserOpts{res: trmA, noAnswer: true})
	h.expect(func(v any) bool { m, ok := v.(*wire.ConnectionOffer); return ok && m.CID == b.cid }, "offer")
	for i := 0; i <= maxICEPerConn; i++ {
		h.session().send(&wire.ConnectionICE{Envelope: env(), CID: b.cid, Candidate: "candidate:1 1 udp 1 192.0.2.1 9 typ host"})
	}
	if e := h.expectConnError(b.cid); e.Reason != "lease" {
		t.Fatalf("%+v", e)
	}
}

// trn=relay in the permit while the request says auto: pion gathers
// relay candidates only, and no host or srflx candidate leaves the host.
func TestSignedRelayTransportGathersRelayOnly(t *testing.T) {
	t.Parallel()
	var gathered []string
	var gmu sync.Mutex
	var count atomic.Int32
	h := newHarness(t, harnessOpts{turn: true, hooks: hooks{onGathered: func(c *webrtc.ICECandidate) {
		count.Add(1)
		gmu.Lock()
		gathered = append(gathered, c.Typ.String())
		gmu.Unlock()
	}}})
	b := h.newBrowser(browserOpts{res: trmA, transport: "auto", permitMut: func(c *protocol.ConnectionClaims) {
		c.Transport = protocol.TransportRelay
	}})
	h.expectEstablished(b.cid)
	b.handshake()
	gmu.Lock()
	defer gmu.Unlock()
	for _, typ := range gathered {
		if typ != "relay" {
			t.Fatalf("gathered a %s candidate under trn=relay", typ)
		}
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, v := range h.log {
		if m, ok := v.(*wire.ConnectionICE); ok && m.CID == b.cid && m.Candidate != "" && !strings.Contains(m.Candidate, "typ relay") {
			t.Fatalf("sent a non-relay candidate: %s", m.Candidate)
		}
	}
	if count.Load() == 0 {
		t.Fatal("no relay candidate was gathered")
	}
}

// The filter on its own (tested alone): a non-relay
// candidate under trn=relay never leaves, even if pion produced one.
func TestRelayFilterDropsNonRelayCandidates(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{})
	hc := &hostConn{a: h.engine, cid: rand16(), relay: true, offerSent: true}
	hc.onLocalCandidate(nil, &webrtc.ICECandidate{Typ: webrtc.ICECandidateTypeHost, Protocol: webrtc.ICEProtocolUDP, Address: "192.0.2.1", Port: 9, Component: 1, Foundation: "1"})
	hc.onLocalCandidate(nil, &webrtc.ICECandidate{Typ: webrtc.ICECandidateTypeSrflx, Protocol: webrtc.ICEProtocolUDP, Address: "192.0.2.1", Port: 9, Component: 1, Foundation: "1"})
	time.Sleep(200 * time.Millisecond)
	if got := h.sent(hc.cid); len(got) != 0 {
		t.Fatalf("sent %v", got)
	}
}

var fpLine = regexp.MustCompile(`a=fingerprint:sha-256 [0-9A-Fa-f:]+`)

func hexFP(fp protocol.Fingerprint) string {
	var b strings.Builder
	for i, x := range fp {
		if i > 0 {
			b.WriteByte(':')
		}
		b.WriteString(strings.ToUpper(string("0123456789abcdef"[x>>4]) + string("0123456789abcdef"[x&15])))
	}
	return b.String()
}

func replaceFingerprint(sdp string, fp protocol.Fingerprint) string {
	return fpLine.ReplaceAllString(sdp, "a=fingerprint:sha-256 "+hexFP(fp))
}

func itoa(i int) string {
	b, _ := json.Marshal(i)
	return string(b)
}

// A browser hides its host addresses behind mDNS names, which the engine
// does not resolve. The pair is found the other way round: the browser
// checks the engine's host candidates, and the engine learns the
// browser's address as peer-reflexive. The connection is direct.
func TestBrowserMDNSHostCandidatesConnectDirectly(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{})
	var hidden atomic.Int32
	hide := func(c string) string {
		f := strings.Fields(c)
		if len(f) < 8 || f[7] != "host" {
			return c
		}
		name := make([]byte, 16)
		_, _ = rand.Read(name)
		f[4] = hex.EncodeToString(name) + ".local"
		hidden.Add(1)
		return strings.Join(f, " ")
	}
	// Candidates in the answer itself are hidden too, so the real address
	// never reaches the engine whatever pion puts in the answer.
	hideInSDP := func(sdp string) string {
		lines := strings.Split(sdp, "\r\n")
		for i, l := range lines {
			if c, ok := strings.CutPrefix(l, "a="); ok && strings.HasPrefix(c, "candidate:") {
				lines[i] = "a=" + hide(c)
			}
		}
		return strings.Join(lines, "\r\n")
	}
	b := h.establish(browserOpts{res: trmA, mangleCandidate: hide, mangleAnswer: hideInSDP})
	if hidden.Load() == 0 {
		t.Fatal("the browser sent no host candidate to hide")
	}
	if _, reset := b.open(1, terminalSYN(trmA)); reset != nil {
		t.Fatalf("terminal over a connection found through mDNS candidates: %+v", reset)
	}
	h.mu.Lock()
	hc := h.engine.conn(b.cid)
	h.mu.Unlock()
	hc.mu.Lock()
	pc := hc.pc
	hc.mu.Unlock()
	pair, err := pc.SCTP().Transport().ICETransport().GetSelectedCandidatePair()
	if err != nil || pair == nil {
		t.Fatalf("no selected pair: %v", err)
	}
	if pair.Local.Typ != webrtc.ICECandidateTypeHost || pair.Remote.Typ != webrtc.ICECandidateTypePrflx {
		t.Fatalf("want the engine's host candidate paired with the browser's peer-reflexive address, got %s with %s", pair.Local, pair.Remote)
	}
}

// The engine opens no mDNS or other multicast socket: nothing on the
// local network can reach it by a well-known port, and it answers no
// multicast query. A PeerConnection on pion's defaults first shows that
// such a socket can be opened here and is seen; then the engine's
// connection, with no browser behind it, opens sockets and none of them.
func TestEngineOpensNoMDNSSocket(t *testing.T) {
	// Serial: it reads the process's sockets, which other tests' engines add to.
	if _, err := os.Stat("/proc/self/net/udp"); err != nil {
		t.Skip("reads the process's sockets from /proc")
	}
	h := newHarness(t, harnessOpts{})
	if !defaultPeerConnectionOpensMDNS(t) {
		t.Skip("a PeerConnection on pion's defaults opened no socket on port 5353 here (taken in this network namespace?): nothing to compare the engine with")
	}
	before := procSockets(t)
	_, der, _ := newCertificateDER()
	permit, cid, _ := h.cp.connPermit(t, protocol.CertificateFingerprint(der), trmA, nil)
	h.request(cid, permit, "", nil)
	h.expect(func(v any) bool { m, ok := v.(*wire.ConnectionOffer); return ok && m.CID == cid }, "offer")
	opened := 0
	for inode, s := range procSockets(t) {
		if _, ok := before[inode]; ok || !s.udp() {
			continue
		}
		opened++
		if s.port == 5353 || s.multicast {
			t.Errorf("want no mDNS or multicast socket, the engine opened %s", s)
		}
	}
	if opened == 0 {
		t.Fatal("the engine's connection opened no UDP socket that this test could see: the check saw nothing")
	}
}

// defaultPeerConnectionOpensMDNS reports whether a PeerConnection on
// pion's default settings opens a socket on port 5353 that procSockets
// sees. It is closed again, and its socket gone, before it returns.
func defaultPeerConnectionOpensMDNS(t *testing.T) bool {
	t.Helper()
	mdns := func() bool {
		for _, s := range procSockets(t) {
			if s.udp() && s.port == 5353 {
				return true
			}
		}
		return false
	}
	if mdns() {
		t.Fatal("a socket on port 5353 was open before the control PeerConnection")
	}
	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pc.CreateDataChannel("control", nil); err != nil {
		t.Fatal(err)
	}
	offer, err := pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	gathered := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	<-gathered
	seen := mdns()
	_ = pc.Close()
	waitUntil(t, "the control PeerConnection's port 5353 closed", func() bool { return !mdns() })
	return seen
}

// The engine opens no TCP listener: it is reached only through the
// control plane it dials and the connections it offers, never by a port
// open on the machine. Its PeerConnection here is the only one in the
// process: the request comes with no browser behind it.
func TestEngineOpensNoTCPListener(t *testing.T) {
	// Serial: it reads the process's sockets, which other tests' engines add to.
	if _, err := os.Stat("/proc/self/net/tcp"); err != nil {
		t.Skip("reads the process's sockets from /proc")
	}
	h := newHarness(t, harnessOpts{})
	before := procSockets(t)
	_, der, _ := newCertificateDER()
	permit, cid, _ := h.cp.connPermit(t, protocol.CertificateFingerprint(der), trmA, nil)
	h.request(cid, permit, "", nil)
	h.expect(func(v any) bool { m, ok := v.(*wire.ConnectionOffer); return ok && m.CID == cid }, "offer")
	for inode, s := range procSockets(t) {
		if _, ok := before[inode]; ok {
			continue
		}
		if s.listen {
			t.Errorf("want no TCP listener, the engine opened %s", s)
		}
	}
}

// procSocket is one of this process's sockets, from /proc/self/net.
type procSocket struct {
	table     string // tcp, tcp6, udp or udp6
	local     string // as the table has it
	port      int
	listen    bool // a TCP socket in LISTEN
	multicast bool // bound to a multicast address
}

func (s procSocket) udp() bool { return strings.HasPrefix(s.table, "udp") }

func (s procSocket) String() string {
	return fmt.Sprintf("%s %s (port %d, listen %v, multicast %v)", s.table, s.local, s.port, s.listen, s.multicast)
}

// procSockets returns the sockets this process holds, by inode.
func procSockets(t *testing.T) map[string]procSocket {
	t.Helper()
	own := map[string]bool{}
	fds, err := os.ReadDir("/proc/self/fd")
	if err != nil {
		t.Fatal(err)
	}
	for _, fd := range fds {
		l, err := os.Readlink(filepath.Join("/proc/self/fd", fd.Name()))
		if err == nil && strings.HasPrefix(l, "socket:[") {
			own[strings.TrimSuffix(strings.TrimPrefix(l, "socket:["), "]")] = true
		}
	}
	out := map[string]procSocket{}
	for _, table := range []string{"tcp", "tcp6", "udp", "udp6"} {
		b, err := os.ReadFile("/proc/self/net/" + table)
		if err != nil {
			t.Fatal(err)
		}
		for _, line := range strings.Split(string(b), "\n")[1:] {
			f := strings.Fields(line)
			if len(f) < 10 || !own[f[9]] {
				continue
			}
			addr, portHex, _ := strings.Cut(f[1], ":")
			port, _ := strconv.ParseUint(portHex, 16, 16)
			// The address's first byte is the last of its first
			// little-endian word.
			first, _ := strconv.ParseUint(addr[6:8], 16, 8)
			mc := first >= 224 && first <= 239
			if len(addr) == 32 {
				mc = first == 0xff
			}
			out[f[9]] = procSocket{table: table, local: f[1], port: int(port),
				listen: strings.HasPrefix(table, "tcp") && f[3] == "0A", multicast: mc}
		}
	}
	return out
}
