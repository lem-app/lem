// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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

func TestConnectTerminalEndToEnd(t *testing.T) {
	parallel(t)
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

// Sent after the host's data channel opened but while its certificate check runs,
// so a session attached before the check would answer.
func TestStreamBeforeCertificateCheckIsNotAdmitted(t *testing.T) {
	parallel(t)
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

// The fork's runtime sends connect as the data channel opens: a protocol error,
// reported rather than hung on.
func TestFrameBeforeSessionHelloClosesLoudly(t *testing.T) {
	parallel(t)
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

// If HandleAnswer called SetRemoteDescription before the verification state
// existed, a fast DTLS would open the channel first and the host would close it.
func TestHandshakeOrderingSurvivesAStallAfterSetRemote(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{hooks: hooks{afterSetRemote: func() { time.Sleep(3 * time.Second) }}})
	b := h.establish(browserOpts{res: trmA})
	if _, reset := b.open(1, terminalSYN(trmA)); reset != nil {
		t.Fatalf("refused: %+v", reset)
	}
}

func TestInvalidPermitCreatesNoPeerConnection(t *testing.T) {
	parallel(t)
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
		{"a machine's, for a service", mint("svc_01ARZ3NDEKTSV4RRFFQ69G5FAV", func(c *protocol.ConnectionClaims) {
			c.Version, c.Action, c.SessionID = protocol.PermitVersionMachine, protocol.ActServiceConnect, ""
			c.Grant, c.RequesterMachine, c.RequesterKeyVersion = "mgr_01ARZ3NDEKTSV4RRFFQ69G5FAV", "m_other", 1
		}), "resource"},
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

func TestReplayedPermitIsRefused(t *testing.T) {
	parallel(t)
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

func TestAnswerFingerprintNotThePermitsIsRefusedBeforeSetRemote(t *testing.T) {
	parallel(t)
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

// pion's own fingerprint check is disabled by the test hook, so only the
// post-DTLS check stands.
func TestPeerCertificateMismatchAfterDTLSCloses(t *testing.T) {
	parallel(t)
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

func TestSubstitutedHostFingerprintAbortsTheBrowser(t *testing.T) {
	parallel(t)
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

// Every refusal gets the same not_found reset bytes.
func TestStreamAdmission(t *testing.T) {
	parallel(t)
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
		norm := []byte(strings.Replace(string(f.Payload), `"stream_id":`+itoa(10+i), `"stream_id":N`, 1))
		if first == nil {
			first = norm
		} else if string(norm) != string(first) {
			t.Fatalf("refusals differ: %s vs %s", norm, first)
		}
	}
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

func TestAppPermitAdmitsHTTPAndWebSocket(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	b := h.establish(browserOpts{res: appA})

	b.send(1, swsp.FlagSYN|swsp.FlagFIN, []byte(`{"type":"http","resource":"`+appA+`","method":"GET","pathname":"/x?y=1","headers":{"accept":"*/*"}}`))
	meta, body := b.response(1)
	if meta.Status != 200 || body != "hello /x?y=1" {
		t.Fatalf("GET: %+v %q", meta, body)
	}

	// Origin as the worker sends it for an attributed request.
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

func TestICECandidateCap(t *testing.T) {
	parallel(t)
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

func TestSignedRelayTransportGathersRelayOnly(t *testing.T) {
	parallel(t)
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

func TestRelayFilterDropsNonRelayCandidates(t *testing.T) {
	parallel(t)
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

// The engine does not resolve the browser's mDNS host names; it learns the
// browser's address as peer-reflexive.
func TestBrowserMDNSHostCandidatesConnectDirectly(t *testing.T) {
	parallel(t)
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
	// Once the browser's last candidate is in, the address its checks came from is given back as
	// a host candidate, so the pair can show either type: what matters is that the address was
	// learnt from the checks, not from a name.
	learnt := pair.Remote.Typ == webrtc.ICECandidateTypePrflx ||
		(pair.Remote.Typ == webrtc.ICECandidateTypeHost && !strings.HasSuffix(pair.Remote.Address, ".local"))
	if pair.Local.Typ != webrtc.ICECandidateTypeHost || !learnt {
		t.Fatalf("want the engine's host candidate paired with the browser's address learnt from its checks, got %s with %s", pair.Local, pair.Remote)
	}
}

// A PeerConnection on pion's defaults first shows such a socket can be opened and
// seen here.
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
	// Gathering runs on after the offer leaves; its end-of-candidates comes once
	// every socket it opens is open.
	h.expect(func(v any) bool { m, ok := v.(*wire.ConnectionICE); return ok && m.CID == cid && m.Candidate == "" },
		"the end of the engine's candidates")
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

type procSocket struct {
	table     string // tcp, tcp6, udp or udp6
	local     string // as the table has it
	port      int
	listen    bool
	multicast bool
}

func (s procSocket) udp() bool { return strings.HasPrefix(s.table, "udp") }

func (s procSocket) String() string {
	return fmt.Sprintf("%s %s (port %d, listen %v, multicast %v)", s.table, s.local, s.port, s.listen, s.multicast)
}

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
