// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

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

// done closes on FIN or reset.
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

type unitResources struct {
	Resources
	app     AppUpstream
	term    TerminalStream
	copies  []bool // each terminal open's copies
	follows []bool // and whether it asked to follow
}

func (r *unitResources) HasAgents() bool { return false }

func (r *unitResources) HasAgentSetup() bool { return false }

func (r *unitResources) HasOpens() bool { return false }

func (r *unitResources) OpenAppStream(context.Context, *protocol.ConnectionLease, protocol.Ref) (AppUpstream, error) {
	return r.app, nil
}

func (r *unitResources) OpenTerminalStream(_ context.Context, _ *protocol.ConnectionLease, _ protocol.Ref, _ AttachMode, _, _ uint16, copies, follow bool) (TerminalStream, error) {
	r.copies = append(r.copies, copies)
	r.follows = append(r.follows, follow)
	if f, ok := r.term.(*followTerminal); ok {
		f.on = follow
	}
	return r.term, nil
}

func unitConn(r Resources) *hostConn { return &hostConn{a: &Engine{cfg: Config{Resources: r}}} }

// Its Close does not touch a WebSocket it dialled.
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

func TestUpstreamFailureTextIsFixed(t *testing.T) {
	parallel(t)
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

func TestHTTPResetCancelsTheUpstreamRequest(t *testing.T) {
	parallel(t)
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

func TestResponseHeadersTooLargeAre502(t *testing.T) {
	parallel(t)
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

// Go's transport removes only some of the RFC 9110 connection-specific
// headers itself.
func TestResponseHopByHopHeadersAreDropped(t *testing.T) {
	parallel(t)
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

func TestWebSocketFirstPieceTypeByte(t *testing.T) {
	parallel(t)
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

func TestWebSocketSubprotocolEchoedOnlyIfOffered(t *testing.T) {
	parallel(t)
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

func TestWebSocketResetClosesTheSocket(t *testing.T) {
	parallel(t)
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

func TestTerminalResizeIsClamped(t *testing.T) {
	parallel(t)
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

func TestTerminalScroll(t *testing.T) {
	parallel(t)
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

type copyTerminal struct{ scrollTerminal }

func (*copyTerminal) CarriesCopies() bool { return true }

// "copy":false is an attachment that declines copies (no watch for it). The
// reply says "copy":true where the engine carries copies, whatever was asked.
func TestTerminalSYNCopy(t *testing.T) {
	parallel(t)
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

type followTerminal struct {
	scrollTerminal
	on bool
}

func (f *followTerminal) Follows() bool { return f.on }

// "follow":true is a typing frame that draws at the terminal's size and is told it; absent, or
// false, a frame from before it, sent no size. The reply says "follow":true where the
// attachment follows, and never on a view, which is told its size in any case.
func TestTerminalSYNFollow(t *testing.T) {
	parallel(t)
	for _, tc := range []struct {
		mode, member string
		want         bool
		refuse       bool
		reply        string // a typist's; a view's never says follow
	}{
		{"control", ``, false, false, `{"scroll":true}`},
		{"control", `,"follow":false`, false, false, `{"scroll":true}`},
		{"control", `,"follow":true`, true, false, `{"scroll":true,"follow":true}`},
		{"view", `,"follow":true`, true, false, ``},
		{"control", `,"follow":1`, false, true, ``},
		{"control", `,"follow":"true"`, false, true, ``},
		{"control", `,"follow":null`, false, true, ``},
	} {
		term := &followTerminal{scrollTerminal: scrollTerminal{echoTerminal: echoTerminal{out: make(chan []byte, 1), done: make(chan struct{})}}}
		r := &unitResources{term: term}
		s := newUnitStream()
		mode := AttachControl
		if tc.mode == "view" {
			mode = AttachView
		}
		h := &terminalHandler{hc: unitConn(r), ref: protocol.Ref{Kind: "terminal", ID: "trm_x"}, mode: mode}
		err := h.OnSYN(s, []byte(`{"type":"terminal","resource":"trm_x","mode":"`+tc.mode+`","cols":80,"rows":24`+tc.member+`}`), false)
		if tc.refuse {
			if err == nil || len(r.follows) != 0 {
				t.Fatalf("SYN with %s: err %v, opens %v; want a refusal", tc.member, err, r.follows)
			}
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		_ = term.Close()
		s.wait(t)
		if len(r.follows) != 1 || r.follows[0] != tc.want {
			t.Fatalf("%s SYN with %q: follow %v, want %v", tc.mode, tc.member, r.follows, tc.want)
		}
		s.mu.Lock()
		syns := s.syns
		s.mu.Unlock()
		if len(syns) != 1 || (mode == AttachControl && string(syns[0]) != tc.reply) || strings.Contains(string(syns[0]), "follow") != strings.Contains(tc.reply, "follow") {
			t.Fatalf("%s SYN with %q: replies %q, want %q", tc.mode, tc.member, syns, tc.reply)
		}
	}
}

// term.js reads it. A terminal that cannot scroll replies empty, as an engine
// from before tag 5 does for every terminal.
func TestTerminalSYNReplySaysScroll(t *testing.T) {
	parallel(t)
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
