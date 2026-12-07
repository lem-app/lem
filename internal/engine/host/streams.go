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

// The SWSP v4 framing of the three stream types onto the resource side
// (ADR-0004 §4.1.3, §4.2, §6.3), as the browser runtime speaks it
// (internal/control/web/term.js and connection.js):
//
//	terminal   SYN  {type:"terminal", resource, mode:"control"|"view", cols, rows[, copy]}
//	           DAT  in:  [0 stdin | 4 resize (cols u16 LE, rows u16 LE)][bytes]
//	                out: [1 stdout][bytes]; on a view stream also
//	                     [7 size (cols u16 LE, rows u16 LE)], wire.TagSize
//	           FIN  either way ends the attachment; ours carries the exit trailer
//	http       SYN  {type:"http", resource, method, pathname, headers, contentLength?}
//	           DAT* the request body, FIN its end (SYN|FIN: no body)
//	           SYN  {status, headers} back, DAT* the response body, FIN
//	websocket  SYN  {type:"websocket", resource, pathname, headers:{cookie, origin, sec-websocket-protocol}}
//	           SYN  {protocol} back once the upstream accepted
//	           DAT  [0 text | 1 binary][message], pieces with MORE
//	           FIN  {code, reason} back when the upstream closed
//
// The Origin rule is the resource side's (loopback.Upstream): the SYN's
// origin header is passed to it unchanged. Nothing here rewrites,
// synthesises or drops Origin, and nothing here reaches anything but the
// one upstream the resource side bound the stream to.

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/engine/resources"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/session"
	"github.com/lem-app/lem/internal/engine/streamtype"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// openTimeout bounds the resource side's attach or dial for one stream.
const openTimeout = 15 * time.Second

// A terminal's size in cells, at SYN (the resource side refuses anything
// else) and on every resize.
const (
	minTermCells = 2
	maxTermCells = 1000
)

// Terminal DAT tags (the fork's shell framing, ADR-0004 §4.1.3).
const (
	tagStdin  byte = 0
	tagStdout byte = 1
	tagResize byte = 4
	// tagScroll is Lem's own: [5][lines i16 LE], a touch screen's drag at
	// a shell prompt (term.js). lines > 0 goes back into the terminal's
	// history, < 0 forward, 0 back to the live screen (§4.1.3). An engine
	// without it ignores the tag.
	tagScroll byte = 5
)

// synReply is a terminal's SYN reply, so the page knows what the engine
// takes: scroll, tag 5 (an engine from before it, v0.1.3 and older,
// replies with an empty SYN, and the page says so instead of sending drags
// into nothing); history, tag 6 (wire.TagHistory, the history view: a
// page not told so scrolls with tag 5, as on v0.1.4); copy, the engine
// carries the terminal's program copies (ADR-0003 §7), whether or not this
// attachment asked for them (the dashboard then offers the machine's
// setting). Nothing set: an empty reply.
type synReply struct {
	Scroll  bool `json:"scroll,omitempty"`
	History bool `json:"history,omitempty"`
	Copy    bool `json:"copy,omitempty"`
	// Cols and Rows, on a view stream, are the size the attachment opened
	// at (the window's, never the SYN's), for the frame to draw at.
	Cols uint16 `json:"cols,omitempty"`
	Rows uint16 `json:"rows,omitempty"`
}

// terminalSizer is a TerminalStream that knows its PTY's size at open
// (resources.TerminalStream does).
type terminalSizer interface {
	Size() (cols, rows uint16)
}

// terminalFollower is a view TerminalStream whose PTY follows the window's
// size (resources.TerminalStream, ADR-0010 §16 item 18): WatchSize sets
// what it tells of each new size, before the PTY takes it, and returns the
// size it has now.
type terminalFollower interface {
	WatchSize(f func(cols, rows uint16)) (cols, rows uint16)
}

func (r synReply) bytes() []byte {
	if r == (synReply{}) {
		return nil
	}
	b, _ := json.Marshal(r)
	return b
}

// terminalCopier is a TerminalStream that says whether the engine carries
// the terminal's program copies to it (resources.TerminalStream: on a tmux
// of 3.2 or later, and never to a guest's attachment).
type terminalCopier interface {
	CarriesCopies() bool
}

// terminalScroller is a TerminalStream that can scroll its terminal's
// history (resources.TerminalStream does, through the tmux provider).
type terminalScroller interface {
	Scroll(lines int)
}

// reset ends s in both directions with a fixed refusal.
func reset(s streamtype.Stream, r *session.Refusal) {
	if rs, ok := s.(session.Resetter); ok {
		rs.Reset(r.Code, r.Message)
	}
}

// ---- terminal ----------------------------------------------------------------

type terminalHandler struct {
	hc   *hostConn
	ref  protocol.Ref
	mode AttachMode // the SYN's, as admitted (router.go)

	mu   sync.Mutex
	ts   TerminalStream
	hist *historyServer // tag 6, where the stream can read history
}

var _ streamtype.ResetHandler = (*terminalHandler)(nil)

func (h *terminalHandler) Type() string           { return "terminal" }
func (h *terminalHandler) OnConnect(string) error { return nil }

func (h *terminalHandler) OnSYN(s streamtype.Stream, payload []byte, final bool) error {
	var syn struct {
		Cols, Rows int
	}
	m, err := protocol.ParseStrictObject(payload)
	if err != nil {
		return refuseNotFound
	}
	for name, dst := range map[string]*int{"cols": &syn.Cols, "rows": &syn.Rows} {
		if raw, ok := m[name]; ok && json.Unmarshal(raw, dst) != nil {
			return &session.Refusal{Code: "invalid_argument", Message: stepSixMessages["invalid_argument"]}
		}
	}
	// "copy":false: this attachment declines program copies (its browser
	// has them Off for the machine), so it adds no watch. Absent or true:
	// it takes them, as every attachment did before the member.
	copies := true
	if raw, ok := m["copy"]; ok {
		switch string(bytes.TrimSpace(raw)) {
		case "true":
		case "false":
			copies = false
		default: // null included, which json.Unmarshal would let pass
			return &session.Refusal{Code: "invalid_argument", Message: stepSixMessages["invalid_argument"]}
		}
	}
	// Out of range becomes 0, which the resource side refuses as
	// invalid_argument (cols and rows are 2 to 1000).
	clamp := func(n int) uint16 {
		if n < 0 || n > 65535 {
			return 0
		}
		return uint16(n)
	}
	ctx, cancel := context.WithTimeout(context.Background(), openTimeout)
	ts, err := h.hc.a.cfg.Resources.OpenTerminalStream(ctx, h.hc.lease, h.ref, h.mode, clamp(syn.Cols), clamp(syn.Rows), copies)
	cancel()
	if err != nil {
		return refusalFor(err)
	}
	var reply synReply
	var hist *historyServer
	if _, ok := ts.(terminalScroller); ok && h.mode != AttachView {
		reply.Scroll = true
	}
	// History (tag 6) only reads (capture-pane): a viewer may read the
	// scrollback too (ADR-0010 §7.1, "including its scrollback").
	if _, ok := ts.(terminalScroller); ok {
		if hi, ok := ts.(terminalHistorian); ok && hi.HasHistory() {
			reply.History = true
			hist = newHistoryServer(hi, s, h.hc.guest())
		}
	}
	if c, ok := ts.(terminalCopier); ok && c.CarriesCopies() {
		reply.Copy = true
	}
	// A view stream's size: the reply's, then tag 7 for each change, never
	// before the reply (synSent). The frame sends nothing back for it.
	synSent := make(chan struct{})
	if fo, ok := ts.(terminalFollower); ok && h.mode == AttachView {
		reply.Cols, reply.Rows = fo.WatchSize(func(cols, rows uint16) {
			<-synSent
			_ = s.WriteDAT(wire.EncodeSize(cols, rows))
		})
	} else if sz, ok := ts.(terminalSizer); ok && h.mode == AttachView {
		reply.Cols, reply.Rows = sz.Size()
	}
	h.mu.Lock()
	h.ts = ts
	h.hist = hist
	h.mu.Unlock()
	err = s.WriteSYN(reply.bytes())
	close(synSent)
	if err != nil {
		h.closeHistory()
		_ = ts.Close()
		return nil
	}
	go h.pump(s, ts)
	if final {
		_ = ts.Close()
	}
	return nil
}

// pump copies terminal output to the stream; when the attachment ends
// (the client exited, FIN, reset, lease end, revocation, terminal.stop) it
// sends FIN with the exit trailer.
func (h *terminalHandler) pump(s streamtype.Stream, ts TerminalStream) {
	buf := make([]byte, swsp.MaxChunkSize)
	buf[0] = tagStdout
	for {
		n, err := ts.Read(buf[1:])
		if n > 0 {
			if werr := s.WriteDAT(buf[:1+n]); werr != nil {
				_ = ts.Close()
				return
			}
		}
		if err != nil {
			break
		}
	}
	h.closeHistory()
	_ = s.WriteFIN(ts.Exit())
}

func (h *terminalHandler) stream() TerminalStream {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.ts
}

func (h *terminalHandler) history() *historyServer {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.hist
}

// closeHistory ends tag 6 on this stream and frees its snapshot.
func (h *terminalHandler) closeHistory() {
	h.mu.Lock()
	hs := h.hist
	h.hist = nil
	h.mu.Unlock()
	if hs != nil {
		hs.close()
	}
}

func (h *terminalHandler) OnDAT(_ streamtype.Stream, p []byte) error {
	ts := h.stream()
	if ts == nil || len(p) == 0 {
		return nil
	}
	if h.mode == AttachView && !h.hc.a.cfg.hooks.noViewFilter {
		// Layer 3 of three (ADR-0010 §7.2): on a view stream only history,
		// which reads, passes; input, signals, resize, scroll and any tag
		// added later are dropped here, whatever the layers below do.
		if p[0] != wire.TagHistory {
			return nil
		}
	}
	switch p[0] {
	case tagStdin:
		_, _ = ts.Write(p[1:])
	case tagResize:
		if len(p) >= 5 {
			// Clamped to the SYN's bounds: a resize must not size the PTY
			// (and tmux's window) past what a SYN may ask for.
			ts.Resize(clampCells(binary.LittleEndian.Uint16(p[1:3])), clampCells(binary.LittleEndian.Uint16(p[3:5])))
		}
	case tagScroll:
		// Run here, in this stream's order: input after a scroll reaches
		// the pane after it (the frame's "back to the live screen" comes
		// before the keys typed into the shell).
		if sc, ok := ts.(terminalScroller); ok && len(p) == 3 {
			sc.Scroll(int(int16(binary.LittleEndian.Uint16(p[1:3]))))
		}
	case wire.TagHistory:
		// Only on a stream that said history in its SYN reply, so only
		// for the terminal this stream was admitted to (terminal.attach),
		// and only a request inside the rules (wire.DecodeHistoryRequest).
		if r, err := wire.DecodeHistoryRequest(p); err == nil {
			if hs := h.history(); hs != nil {
				hs.request(r)
			}
		}
	}
	return nil
}

func clampCells(n uint16) uint16 {
	return min(max(n, minTermCells), maxTermCells)
}

// OnFIN: a FIN from the browser ends the attachment (FIN → reset, ADR-0004
// implementation notes M17): the attach client gets SIGHUP; the shell and
// its tmux session stay.
func (h *terminalHandler) OnFIN(streamtype.Stream, []byte) error {
	h.closeHistory()
	if ts := h.stream(); ts != nil {
		_ = ts.Close()
	}
	return nil
}

func (h *terminalHandler) OnReset(streamtype.Stream, string, string) {
	h.closeHistory()
	if ts := h.stream(); ts != nil {
		_ = ts.Close()
	}
}

// ---- http ---------------------------------------------------------------------

type httpHandler struct {
	hc  *hostConn
	ref protocol.Ref

	mu     sync.Mutex
	up     AppUpstream
	body   *io.PipeWriter
	cancel context.CancelFunc
}

var _ streamtype.ResetHandler = (*httpHandler)(nil)

func (h *httpHandler) Type() string           { return "http" }
func (h *httpHandler) OnConnect(string) error { return nil }

// httpSYN is the request open. headers values are strings, as the runtime
// sends them (connection.js filterRequestHeaders).
type httpSYN struct {
	Method        string            `json:"method"`
	Pathname      string            `json:"pathname"`
	Headers       map[string]string `json:"headers"`
	ContentLength *int64            `json:"contentLength"`
}

var errBadRequest = &session.Refusal{Code: "invalid_argument", Message: "invalid argument"}

// requestTarget parses a SYN pathname: an absolute path with an optional
// query, nothing else (no scheme, host or fragment).
func requestTarget(p string) (*url.URL, bool) {
	if p == "" || p[0] != '/' || strings.HasPrefix(p, "//") || strings.ContainsAny(p, " \t\r\n#") {
		return nil, false
	}
	u, err := url.ParseRequestURI(p)
	if err != nil || u.Scheme != "" || u.Host != "" {
		return nil, false
	}
	return u, true
}

func validMethod(m string) bool {
	if m == "" || len(m) > 32 {
		return false
	}
	for _, c := range m {
		if !(c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || strings.ContainsRune("!#$%&'*+-.^_`|~", c)) {
			return false
		}
	}
	return true
}

func (h *httpHandler) OnSYN(s streamtype.Stream, payload []byte, final bool) error {
	var syn httpSYN
	if err := json.Unmarshal(payload, &syn); err != nil {
		return errBadRequest
	}
	if syn.Method == "" {
		syn.Method = http.MethodGet
	}
	target, ok := requestTarget(syn.Pathname)
	// CONNECT, TRACE and TRACK are refused for everyone (ADR-0013 §6.3).
	if !ok || !validMethod(syn.Method) || resources.RefusedMethod(syn.Method) {
		return errBadRequest
	}
	octx, ocancel := context.WithTimeout(context.Background(), openTimeout)
	up, err := h.hc.a.cfg.Resources.OpenAppStream(octx, h.hc.lease, h.ref)
	ocancel()
	if resource.IsAppChanged(err) {
		// A guest whose grant is held gets a fixed page, not a reset, so
		// the frame shows it (ADR-0013 §5.2).
		appChanged(s)
		return nil
	}
	if err != nil {
		return refusalFor(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	var body io.Reader = http.NoBody
	var pr *io.PipeReader
	if !final {
		var pw *io.PipeWriter
		pr, pw = io.Pipe()
		body = pr
		h.mu.Lock()
		h.body = pw
		h.mu.Unlock()
	}
	req, err := http.NewRequestWithContext(ctx, syn.Method, "http://upstream"+target.RequestURI(), body)
	if err != nil {
		cancel()
		_ = up.Close()
		return errBadRequest
	}
	for k, v := range syn.Headers {
		if strings.EqualFold(k, "content-length") {
			continue
		}
		req.Header.Add(k, v)
	}
	switch {
	case final:
		req.ContentLength = 0
	case syn.ContentLength != nil && *syn.ContentLength >= 0:
		req.ContentLength = *syn.ContentLength
	default:
		req.ContentLength = -1 // chunked
	}
	h.mu.Lock()
	h.up, h.cancel = up, cancel
	h.mu.Unlock()
	go h.roundTrip(s, up, req, pr, cancel)
	return nil
}

// hopByHop are the RFC 9110 §7.6.1 connection-specific response headers,
// which belong to the engine's own HTTP connection to the upstream.
var hopByHop = map[string]bool{"Connection": true, "Proxy-Connection": true, "Keep-Alive": true,
	"Proxy-Authenticate": true, "Te": true, "Trailer": true, "Transfer-Encoding": true, "Upgrade": true}

func (h *httpHandler) roundTrip(s streamtype.Stream, up AppUpstream, req *http.Request, pr *io.PipeReader, cancel context.CancelFunc) {
	defer cancel()
	defer up.Close()
	resp, err := up.RoundTrip(req)
	if err != nil {
		if pr != nil {
			_ = pr.CloseWithError(err)
		}
		if req.Context().Err() != nil {
			return // reset by the browser or the engine
		}
		// The Origin rule's refusal is a 403; anything that means the
		// upstream could not be reached or is not the approved listener is
		// a 502. The body is fixed text.
		status, text := http.StatusBadGateway, "upstream unavailable"
		switch {
		case resource.IsAppChanged(err):
			appChanged(s)
			return
		case resource.CodeOf(err) == resource.ErrPermissionDenied:
			status, text = http.StatusForbidden, "origin not allowed"
		case resource.CodeOf(err) == resource.ErrForeignListener:
			text = "foreign listener"
		}
		sendResponse(s, status, map[string]any{"Content-Type": "text/plain; charset=utf-8"}, []byte(text))
		return
	}
	defer resp.Body.Close()
	headers := map[string]any{}
	for k, vs := range resp.Header {
		if hopByHop[http.CanonicalHeaderKey(k)] || len(vs) == 0 {
			continue
		}
		if http.CanonicalHeaderKey(k) == "Set-Cookie" && len(vs) > 1 {
			headers[k] = vs
		} else {
			headers[k] = strings.Join(vs, ", ")
		}
	}
	meta, _ := json.Marshal(map[string]any{"status": resp.StatusCode, "headers": headers})
	if swsp.ValidateFramePayload(meta) != nil {
		sendResponse(s, http.StatusBadGateway, map[string]any{"Content-Type": "text/plain; charset=utf-8"}, []byte("response headers too large"))
		return
	}
	if s.WriteSYN(meta) != nil {
		return
	}
	buf := make([]byte, swsp.MaxChunkSize)
	for {
		n, err := resp.Body.Read(buf)
		if n > 0 {
			if s.WriteDAT(buf[:n]) != nil {
				return
			}
		}
		if errors.Is(err, io.EOF) {
			_ = s.WriteFIN(nil)
			return
		}
		if err != nil {
			if req.Context().Err() == nil {
				reset(s, &session.Refusal{Code: "unavailable", Message: stepSixMessages["unavailable"]})
			}
			return
		}
	}
}

// appChanged is a held guest's answer to an HTTP request: 502, text/plain,
// the fixed body wire.AppChangedText.
func appChanged(s streamtype.Stream) {
	sendResponse(s, http.StatusBadGateway, map[string]any{"Content-Type": "text/plain; charset=utf-8"}, []byte(wire.AppChangedText))
}

// sendResponse sends a whole response: SYN with the metadata, the body,
// FIN.
func sendResponse(s streamtype.Stream, status int, headers map[string]any, body []byte) {
	meta, _ := json.Marshal(map[string]any{"status": status, "headers": headers})
	if s.WriteSYN(meta) != nil {
		return
	}
	if len(body) > 0 && s.WriteDAT(body) != nil {
		return
	}
	_ = s.WriteFIN(nil)
}

func (h *httpHandler) pipe() *io.PipeWriter {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.body
}

func (h *httpHandler) OnDAT(_ streamtype.Stream, p []byte) error {
	if pw := h.pipe(); pw != nil {
		// An upstream that answered without reading the whole body closed
		// the pipe; the rest is dropped (the flow-control credit is still
		// returned).
		_, _ = pw.Write(p)
	}
	return nil
}

func (h *httpHandler) OnFIN(streamtype.Stream, []byte) error {
	if pw := h.pipe(); pw != nil {
		_ = pw.Close()
	}
	return nil
}

func (h *httpHandler) OnReset(streamtype.Stream, string, string) {
	h.mu.Lock()
	up, pw, cancel := h.up, h.body, h.cancel
	h.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if pw != nil {
		_ = pw.CloseWithError(errors.New("stream reset"))
	}
	if up != nil {
		_ = up.Close()
	}
}

// ---- websocket ----------------------------------------------------------------

type wsHandler struct {
	hc  *hostConn
	ref protocol.Ref

	mu   sync.Mutex
	up   AppUpstream
	conn *websocket.Conn

	writeMu sync.Mutex
	writer  io.WriteCloser // the message being written, between MORE pieces
}

var (
	_ streamtype.ResetHandler    = (*wsHandler)(nil)
	_ streamtype.FragmentHandler = (*wsHandler)(nil)
)

func (h *wsHandler) Type() string           { return "websocket" }
func (h *wsHandler) OnConnect(string) error { return nil }

func (h *wsHandler) OnSYN(s streamtype.Stream, payload []byte, _ bool) error {
	var syn struct {
		Pathname string            `json:"pathname"`
		Headers  map[string]string `json:"headers"`
	}
	if err := json.Unmarshal(payload, &syn); err != nil {
		return errBadRequest
	}
	target, ok := requestTarget(syn.Pathname)
	if !ok {
		return errBadRequest
	}
	ctx, cancel := context.WithTimeout(context.Background(), openTimeout)
	defer cancel()
	up, err := h.hc.a.cfg.Resources.OpenAppStream(ctx, h.hc.lease, h.ref)
	if err != nil {
		return refusalFor(err)
	}
	hdr := http.Header{}
	for k, v := range syn.Headers {
		hdr.Add(k, v)
	}
	conn, _, err := up.DialWebSocket(ctx, target.Path, target.RawQuery, hdr)
	if err != nil {
		_ = up.Close()
		return refusalFor(err)
	}
	h.mu.Lock()
	h.up, h.conn = up, conn
	h.mu.Unlock()
	// Only a subprotocol the browser offered is echoed: neither the upstream
	// nor gorilla's dialer checks that the one chosen was offered.
	info, _ := json.Marshal(map[string]string{"protocol": offeredOnly(conn.Subprotocol(), syn.Headers)})
	if s.WriteSYN(info) != nil {
		_ = up.Close()
		return nil
	}
	go h.pump(s, up, conn)
	return nil
}

// offeredOnly is chosen if it is one of the sec-websocket-protocol values
// offered in the SYN's headers, and "" otherwise.
func offeredOnly(chosen string, headers map[string]string) string {
	if chosen == "" {
		return ""
	}
	for k, v := range headers {
		if !strings.EqualFold(k, "sec-websocket-protocol") {
			continue
		}
		for _, p := range strings.Split(v, ",") {
			if strings.TrimSpace(p) == chosen {
				return chosen
			}
		}
	}
	return ""
}

// pump relays upstream messages as [type][message] pieces of at most one
// SWSP chunk, every piece but the last with MORE, then FIN {code, reason}
// when the upstream closes.
func (h *wsHandler) pump(s streamtype.Stream, up AppUpstream, conn *websocket.Conn) {
	defer up.Close()
	code, reason := websocket.CloseAbnormalClosure, ""
	buf := make([]byte, swsp.MaxChunkSize)
	for {
		mt, r, err := conn.NextReader()
		if err != nil {
			var ce *websocket.CloseError
			if errors.As(err, &ce) {
				code, reason = ce.Code, ce.Text
			}
			break
		}
		if err := writeMessage(s, mt, r, buf); err != nil {
			return
		}
	}
	if len(reason) > 123 {
		reason = reason[:123]
	}
	fin, _ := json.Marshal(map[string]any{"code": code, "reason": reason})
	_ = s.WriteFIN(fin)
}

func writeMessage(s streamtype.Stream, mt int, r io.Reader, buf []byte) error {
	buf[0] = 0
	if mt == websocket.BinaryMessage {
		buf[0] = 1
	}
	start := 1
	for {
		n, err := io.ReadFull(r, buf[start:])
		last := err == io.EOF || err == io.ErrUnexpectedEOF
		if err != nil && !last {
			return err
		}
		piece := buf[:start+n]
		if last {
			return s.WriteDAT(piece)
		}
		if err := s.SendRaw(swsp.FlagDAT|swsp.FlagMORE, piece); err != nil {
			return err
		}
		start = 0
	}
}

func (h *wsHandler) OnDAT(s streamtype.Stream, p []byte) error { return h.OnFragment(s, p, false) }

// OnFragment writes one browser message to the upstream as it arrives,
// piece by piece: the first carries the type byte.
func (h *wsHandler) OnFragment(_ streamtype.Stream, p []byte, more bool) error {
	h.mu.Lock()
	conn := h.conn
	h.mu.Unlock()
	if conn == nil {
		return nil
	}
	h.writeMu.Lock()
	defer h.writeMu.Unlock()
	data := p
	if h.writer == nil {
		if len(p) < 1 || p[0] > 1 {
			return errBadRequest
		}
		mt := websocket.TextMessage
		if p[0] == 1 {
			mt = websocket.BinaryMessage
		}
		w, err := conn.NextWriter(mt)
		if err != nil {
			return nil // the upstream is gone; pump sends the FIN
		}
		h.writer, data = w, p[1:]
	}
	if _, err := h.writer.Write(data); err != nil {
		h.writer = nil
		return nil
	}
	if !more {
		err := h.writer.Close()
		h.writer = nil
		_ = err
	}
	return nil
}

// OnFIN: the browser closed its socket; close the upstream's.
func (h *wsHandler) OnFIN(streamtype.Stream, []byte) error {
	h.mu.Lock()
	up, conn := h.up, h.conn
	h.mu.Unlock()
	if conn != nil {
		h.writeMu.Lock()
		_ = conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""), time.Now().Add(time.Second))
		h.writeMu.Unlock()
	}
	if up != nil {
		_ = up.Close()
	}
	return nil
}

func (h *wsHandler) OnReset(streamtype.Stream, string, string) {
	h.mu.Lock()
	up, conn := h.up, h.conn
	h.mu.Unlock()
	// The socket is closed here, not left to the upstream's Close.
	if conn != nil {
		_ = conn.Close()
	}
	if up != nil {
		_ = up.Close()
	}
}
