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

// The stream handlers' own controls, each without WebRTC:
// a handler driven directly with a
// recording stream and a scripted upstream.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/session"
	"github.com/lem-app/lem/internal/protocol"
)

// unitStream records what a handler writes; done closes on FIN or reset.
type unitStream struct {
	mu     sync.Mutex
	syns   [][]byte
	dats   [][]byte
	resets []string
	done   chan struct{}
	once   sync.Once
}

func newUnitStream() *unitStream { return &unitStream{done: make(chan struct{})} }

func (s *unitStream) ID() uint32          { return 7 }
func (s *unitStream) ConnectPath() string { return "" }
func (s *unitStream) WriteSYN(p []byte) error {
	s.mu.Lock()
	s.syns = append(s.syns, append([]byte(nil), p...))
	s.mu.Unlock()
	return nil
}
func (s *unitStream) WriteDAT(p []byte) error {
	s.mu.Lock()
	s.dats = append(s.dats, append([]byte(nil), p...))
	s.mu.Unlock()
	return nil
}
func (s *unitStream) WriteFIN([]byte) error            { s.once.Do(func() { close(s.done) }); return nil }
func (s *unitStream) SendRaw(_ uint16, p []byte) error { return s.WriteDAT(p) }
func (s *unitStream) BufferedAmount() uint64           { return 0 }
func (s *unitStream) Reset(code, message string) {
	s.mu.Lock()
	s.resets = append(s.resets, code+" "+message)
	s.mu.Unlock()
	s.once.Do(func() { close(s.done) })
}

func (s *unitStream) wait(t *testing.T) {
	t.Helper()
	select {
	case <-s.done:
	case <-time.After(5 * time.Second):
		t.Fatal("the stream never ended")
	}
}

// response is the status, headers and body the handler sent back.
func (s *unitStream) response(t *testing.T) (int, map[string]any, string) {
	t.Helper()
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.syns) != 1 {
		t.Fatalf("%d response SYNs", len(s.syns))
	}
	var meta struct {
		Status  int            `json:"status"`
		Headers map[string]any `json:"headers"`
	}
	if err := json.Unmarshal(s.syns[0], &meta); err != nil {
		t.Fatal(err)
	}
	var body strings.Builder
	for _, d := range s.dats {
		body.Write(d)
	}
	return meta.Status, meta.Headers, body.String()
}

// unitResources hands out the one upstream or terminal a test scripts.
type unitResources struct {
	Resources
	app    AppUpstream
	term   TerminalStream
	copies []bool // each terminal open's copies
}

func (r *unitResources) OpenAppStream(context.Context, *protocol.ConnectionLease, protocol.Ref) (AppUpstream, error) {
	return r.app, nil
}

func (r *unitResources) OpenTerminalStream(_ context.Context, _ *protocol.ConnectionLease, _ protocol.Ref, _ AttachMode, _, _ uint16, copies bool) (TerminalStream, error) {
	r.copies = append(r.copies, copies)
	return r.term, nil
}

func unitConn(r Resources) *hostConn { return &hostConn{a: &Engine{cfg: Config{Resources: r}}} }

// scriptedUpstream answers with roundTrip and dial, and counts Close; its
// Close does not touch a WebSocket it dialled.
type scriptedUpstream struct {
	roundTrip func(*http.Request) (*http.Response, error)
	dial      func(ctx context.Context, path, query string, h http.Header) (*websocket.Conn, *http.Response, error)
	closed    atomic.Int64
	done      chan struct{}
}

func (u *scriptedUpstream) RoundTrip(r *http.Request) (*http.Response, error) { return u.roundTrip(r) }
func (u *scriptedUpstream) DialWebSocket(ctx context.Context, p, q string, h http.Header) (*websocket.Conn, *http.Response, error) {
	return u.dial(ctx, p, q, h)
}
func (u *scriptedUpstream) Done() <-chan struct{} { return u.done }
func (u *scriptedUpstream) Close() error          { u.closed.Add(1); return nil }

func getSYN(t *testing.T) []byte {
	t.Helper()
	return []byte(`{"type":"http","resource":"app_x","method":"GET","pathname":"/x"}`)
}

// What the browser gets for an upstream failure is fixed text, whatever
// the error says (addresses, listener detail).
func TestUpstreamFailureTextIsFixed(t *testing.T) {
	t.Parallel()
	secret := "dial tcp 127.0.0.1:8080: secret-detail"
	for _, c := range []struct {
		err    error
		status int
		body   string
	}{
		{errors.New(secret), http.StatusBadGateway, "upstream unavailable"},
		{resource.Errorf(resource.ErrPermissionDenied, "origin "+secret, secret), http.StatusForbidden, "origin not allowed"},
		{resource.Errorf(resource.ErrForeignListener, "uid 1000 "+secret, secret), http.StatusBadGateway, "foreign listener"},
	} {
		up := &scriptedUpstream{roundTrip: func(*http.Request) (*http.Response, error) { return nil, c.err }}
		h := &httpHandler{hc: unitConn(&unitResources{app: up})}
		s := newUnitStream()
		if err := h.OnSYN(s, getSYN(t), true); err != nil {
			t.Fatal(err)
		}
		s.wait(t)
		status, _, body := s.response(t)
		if status != c.status || body != c.body {
			t.Fatalf("%v answered %d %q, want %d %q", c.err, status, body, c.status, c.body)
		}
	}
}

// A reset of an HTTP stream cancels its upstream request and closes
// the upstream.
func TestHTTPResetCancelsTheUpstreamRequest(t *testing.T) {
	t.Parallel()
	cancelled := make(chan struct{})
	up := &scriptedUpstream{roundTrip: func(r *http.Request) (*http.Response, error) {
		<-r.Context().Done()
		close(cancelled)
		return nil, r.Context().Err()
	}}
	h := &httpHandler{hc: unitConn(&unitResources{app: up})}
	s := newUnitStream()
	if err := h.OnSYN(s, getSYN(t), true); err != nil {
		t.Fatal(err)
	}
	h.OnReset(s, "cancel", "")
	select {
	case <-cancelled:
	case <-time.After(5 * time.Second):
		t.Fatal("the upstream request outlived its stream's reset")
	}
	if up.closed.Load() == 0 {
		t.Fatal("the upstream was not closed")
	}
}

func answer(status int, hdr http.Header, body string) func(*http.Request) (*http.Response, error) {
	return func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: status, Header: hdr, Body: io.NopCloser(strings.NewReader(body))}, nil
	}
}

// Response headers that do not fit one frame are a fixed 502, not a
// frame the browser cannot take.
func TestResponseHeadersTooLargeAre502(t *testing.T) {
	t.Parallel()
	up := &scriptedUpstream{roundTrip: answer(200, http.Header{"X-Big": {strings.Repeat("a", 40000)}}, "ok")}
	h := &httpHandler{hc: unitConn(&unitResources{app: up})}
	s := newUnitStream()
	if err := h.OnSYN(s, getSYN(t), true); err != nil {
		t.Fatal(err)
	}
	s.wait(t)
	if status, _, body := s.response(t); status != http.StatusBadGateway || body != "response headers too large" {
		t.Fatalf("%d %q", status, body)
	}
}

// None of the RFC 9110 connection-specific headers is relayed
// (Go's transport removes only some itself), and Set-Cookie stays a list.
func TestResponseHopByHopHeadersAreDropped(t *testing.T) {
	t.Parallel()
	hop := []string{"Connection", "Proxy-Connection", "Keep-Alive", "Proxy-Authenticate", "Te", "Trailer", "Transfer-Encoding", "Upgrade"}
	hdr := http.Header{"X-Ok": {"1"}, "Set-Cookie": {"a=1", "b=2"}}
	for _, k := range hop {
		hdr[k] = []string{"x"}
	}
	up := &scriptedUpstream{roundTrip: answer(200, hdr, "ok")}
	h := &httpHandler{hc: unitConn(&unitResources{app: up})}
	s := newUnitStream()
	if err := h.OnSYN(s, getSYN(t), true); err != nil {
		t.Fatal(err)
	}
	s.wait(t)
	status, got, body := s.response(t)
	if status != 200 || body != "ok" || got["X-Ok"] != "1" {
		t.Fatalf("%d %v %q", status, got, body)
	}
	for _, k := range hop {
		if _, ok := got[k]; ok {
			t.Errorf("hop-by-hop %s relayed", k)
		}
	}
	if c, ok := got["Set-Cookie"].([]any); !ok || len(c) != 2 {
		t.Errorf("Set-Cookie %v", got["Set-Cookie"])
	}
}

// wsServer accepts one WebSocket, replying with subprotocol (forced, offered
// or not), and records the messages it gets and when the client went.
type wsServer struct {
	*httptest.Server
	msgs chan [2]any
	gone chan struct{}
}

func newWSServer(t *testing.T, subprotocol string) *wsServer {
	w := &wsServer{msgs: make(chan [2]any, 8), gone: make(chan struct{})}
	up := websocket.Upgrader{}
	w.Server = httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		hdr := http.Header{}
		if subprotocol != "" {
			hdr.Set("Sec-WebSocket-Protocol", subprotocol)
		}
		c, err := up.Upgrade(rw, r, hdr)
		if err != nil {
			return
		}
		defer close(w.gone)
		for {
			mt, p, err := c.ReadMessage()
			if err != nil {
				return
			}
			w.msgs <- [2]any{mt, string(p)}
		}
	}))
	t.Cleanup(w.Close)
	return w
}

func (w *wsServer) dialer() func(ctx context.Context, path, query string, h http.Header) (*websocket.Conn, *http.Response, error) {
	return func(ctx context.Context, path, _ string, h http.Header) (*websocket.Conn, *http.Response, error) {
		var subs []string
		if v := h.Get("Sec-Websocket-Protocol"); v != "" {
			subs = strings.Split(v, ", ")
		}
		d := websocket.Dialer{Subprotocols: subs}
		return d.DialContext(ctx, "ws"+strings.TrimPrefix(w.URL, "http")+path, nil)
	}
}

func wsSYN(offer string) []byte {
	b, _ := json.Marshal(map[string]any{"type": "websocket", "resource": "app_x", "pathname": "/ws",
		"headers": map[string]string{"sec-websocket-protocol": offer}})
	return b
}

func openWS(t *testing.T, w *wsServer, offer string) (*wsHandler, *unitStream, *scriptedUpstream) {
	t.Helper()
	up := &scriptedUpstream{dial: w.dialer(), done: make(chan struct{})}
	h := &wsHandler{hc: unitConn(&unitResources{app: up})}
	s := newUnitStream()
	if err := h.OnSYN(s, wsSYN(offer), false); err != nil {
		t.Fatal(err)
	}
	return h, s, up
}

// A message's first piece names its type, 0 text or 1 binary; any
// other first byte, or none, is refused.
func TestWebSocketFirstPieceTypeByte(t *testing.T) {
	t.Parallel()
	w := newWSServer(t, "")
	h, s, _ := openWS(t, w, "")
	for _, p := range [][]byte{{2, 'x'}, {0xff}, {}} {
		var r *session.Refusal
		if err := h.OnFragment(s, p, false); !errors.As(err, &r) || r.Code != "invalid_argument" {
			t.Fatalf("first piece %v: %v", p, err)
		}
	}
	if err := h.OnFragment(s, []byte{0, 'h', 'i'}, false); err != nil {
		t.Fatal(err)
	}
	if err := h.OnFragment(s, []byte{1, 0xfe}, false); err != nil {
		t.Fatal(err)
	}
	for _, want := range [][2]any{{websocket.TextMessage, "hi"}, {websocket.BinaryMessage, "\xfe"}} {
		select {
		case got := <-w.msgs:
			if got != want {
				t.Fatalf("upstream got %v, want %v", got, want)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("nothing reached the upstream")
		}
	}
}

// The subprotocol echoed to the browser is one it offered, never one the
// upstream chose on its own.
func TestWebSocketSubprotocolEchoedOnlyIfOffered(t *testing.T) {
	t.Parallel()
	for _, c := range []struct{ server, offer, want string }{
		{"chat", "chat, json", "chat"},
		{"evil", "chat", ""},
		{"evil", "", ""},
	} {
		w := newWSServer(t, c.server)
		_, s, _ := openWS(t, w, c.offer)
		var info struct{ Protocol string }
		s.mu.Lock()
		err := json.Unmarshal(s.syns[0], &info)
		s.mu.Unlock()
		if err != nil || info.Protocol != c.want {
			t.Fatalf("server %q, offered %q: echoed %q, want %q", c.server, c.offer, info.Protocol, c.want)
		}
	}
}

// A reset closes the upstream WebSocket itself, whatever the
// upstream's Close does.
func TestWebSocketResetClosesTheSocket(t *testing.T) {
	t.Parallel()
	w := newWSServer(t, "")
	h, s, up := openWS(t, w, "")
	h.OnReset(s, "cancel", "")
	select {
	case <-w.gone:
	case <-time.After(5 * time.Second):
		t.Fatal("the upstream WebSocket outlived its stream's reset")
	}
	if up.closed.Load() == 0 {
		t.Fatal("the upstream was not closed")
	}
}

// resizeTerminal records its resizes.
type resizeTerminal struct {
	echoTerminal
	mu  sync.Mutex
	got [][2]uint16
}

func (r *resizeTerminal) Resize(c, w uint16) {
	r.mu.Lock()
	r.got = append(r.got, [2]uint16{c, w})
	r.mu.Unlock()
}

// A resize sent as data is held to the SYN's bounds, 2 to 1000 cells.
func TestTerminalResizeIsClamped(t *testing.T) {
	t.Parallel()
	ts := &resizeTerminal{}
	h := &terminalHandler{ts: ts}
	for _, p := range [][]byte{{tagResize, 0xff, 0xff, 0xff, 0xff}, {tagResize, 1, 0, 0, 0}, {tagResize, 80, 0, 24, 0}} {
		if err := h.OnDAT(nil, p); err != nil {
			t.Fatal(err)
		}
	}
	want := [][2]uint16{{1000, 1000}, {2, 2}, {80, 24}}
	ts.mu.Lock()
	defer ts.mu.Unlock()
	if len(ts.got) != len(want) {
		t.Fatalf("resizes %v", ts.got)
	}
	for i := range want {
		if ts.got[i] != want[i] {
			t.Fatalf("resize %d reached the PTY as %v, want %v", i, ts.got[i], want[i])
		}
	}
}

// scrollTerminal records its scrolls.
type scrollTerminal struct {
	echoTerminal
	mu  sync.Mutex
	got []int
}

func (r *scrollTerminal) Scroll(n int) {
	r.mu.Lock()
	r.got = append(r.got, n)
	r.mu.Unlock()
}

// Tag 5 is a scroll of the terminal's history, a signed 16-bit line count;
// a frame of any other length is ignored, and a terminal that cannot scroll
// ignores the tag.
func TestTerminalScroll(t *testing.T) {
	t.Parallel()
	ts := &scrollTerminal{}
	h := &terminalHandler{ts: ts}
	for _, p := range [][]byte{{tagScroll, 3, 0}, {tagScroll, 0xfe, 0xff}, {tagScroll, 0, 0}, {tagScroll, 1}, {tagScroll, 1, 0, 0}, {tagScroll, 0xff, 0x7f}, {tagScroll, 0, 0x80}} {
		if err := h.OnDAT(nil, p); err != nil {
			t.Fatal(err)
		}
	}
	want := []int{3, -2, 0, 32767, -32768}
	ts.mu.Lock()
	defer ts.mu.Unlock()
	if fmt.Sprint(ts.got) != fmt.Sprint(want) {
		t.Fatalf("scrolls %v, want %v", ts.got, want)
	}
	if err := (&terminalHandler{ts: &resizeTerminal{}}).OnDAT(nil, []byte{tagScroll, 1, 0}); err != nil {
		t.Fatal(err)
	}
}

// copyTerminal is a terminal whose engine carries program copies.
type copyTerminal struct{ scrollTerminal }

func (*copyTerminal) CarriesCopies() bool { return true }

// a SYN's "copy":false reaches the resource side as an attachment
// that declines copies (no watch for it); absent or true takes them, as
// before the member; anything else is refused. The reply says "copy":true
// where the engine carries copies, whatever the attachment asked.
func TestTerminalSYNCopy(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		member string
		want   bool
		refuse bool
	}{
		{``, true, false},
		{`,"copy":true`, true, false},
		{`,"copy":false`, false, false},
		{`,"copy":0`, false, true},
		{`,"copy":"false"`, false, true},
		{`,"copy":null`, false, true},
	} {
		term := &copyTerminal{scrollTerminal{echoTerminal: echoTerminal{out: make(chan []byte, 1), done: make(chan struct{})}}}
		r := &unitResources{term: term}
		s := newUnitStream()
		h := &terminalHandler{hc: unitConn(r), ref: protocol.Ref{Kind: "terminal", ID: "trm_x"}}
		err := h.OnSYN(s, []byte(`{"type":"terminal","resource":"trm_x","mode":"control","cols":80,"rows":24`+tc.member+`}`), false)
		if tc.refuse {
			if err == nil || len(r.copies) != 0 {
				t.Fatalf("SYN with %s: err %v, opens %v; want a refusal", tc.member, err, r.copies)
			}
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		_ = term.Close()
		s.wait(t)
		if len(r.copies) != 1 || r.copies[0] != tc.want {
			t.Fatalf("SYN with %q: copies %v, want %v", tc.member, r.copies, tc.want)
		}
		s.mu.Lock()
		syns := s.syns
		s.mu.Unlock()
		if want := `{"scroll":true,"copy":true}`; len(syns) != 1 || string(syns[0]) != want {
			t.Fatalf("SYN replies %q, want %q", syns, want)
		}
	}
}

// The SYN reply says whether the terminal takes tag 5 (term.js reads it): one
// that can scroll replies {"scroll":true}, one that cannot replies empty, as
// an engine from before tag 5 does for every terminal.
func TestTerminalSYNReplySaysScroll(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		term TerminalStream
		want string
	}{
		{&scrollTerminal{echoTerminal: echoTerminal{out: make(chan []byte, 1), done: make(chan struct{})}}, `{"scroll":true}`},
		{&resizeTerminal{echoTerminal: echoTerminal{out: make(chan []byte, 1), done: make(chan struct{})}}, ``},
	} {
		s := newUnitStream()
		h := &terminalHandler{hc: unitConn(&unitResources{term: tc.term}), ref: protocol.Ref{Kind: "terminal", ID: "trm_x"}}
		if err := h.OnSYN(s, []byte(`{"type":"terminal","resource":"trm_x","mode":"control","cols":80,"rows":24}`), false); err != nil {
			t.Fatal(err)
		}
		_ = tc.term.Close()
		s.wait(t)
		s.mu.Lock()
		syns := s.syns
		s.mu.Unlock()
		if len(syns) != 1 || string(syns[0]) != tc.want {
			t.Fatalf("%T: SYN replies %q, want %q", tc.term, syns, tc.want)
		}
	}
}
