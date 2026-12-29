// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

// The SYN's Origin header reaches the resource side unchanged: nothing here may rewrite, add or drop it.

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

const openTimeout = 15 * time.Second

const (
	minTermCells = 2
	maxTermCells = 1000
)

const (
	tagStdin  byte = 0
	tagStdout byte = 1
	tagResize byte = 4
	// [5][lines i16 LE]: > 0 back into history, < 0 forward, 0 back to the live screen.
	tagScroll byte = 5
)

// Engines v0.1.3 and older reply with an empty SYN; the page reads a missing member as unsupported.
type synReply struct {
	Scroll  bool `json:"scroll,omitempty"`
	History bool `json:"history,omitempty"`
	Copy    bool `json:"copy,omitempty"`
	// The stream takes the page's colours (tag 14), which the engine answers a program's colour
	// queries from: never a view's.
	Colours bool `json:"colours,omitempty"`
	// The engine keeps the screen and sends it as snapshots: the frame takes that path, and
	// neither scrolls nor reads history through the engine.
	Snapshot bool `json:"snapshot,omitempty"`
	// The engine sends frames of the screen (wire.TagFrames) in place of snapshots: the SYN
	// asked for them and the holder makes them.
	Frames *framesReply `json:"frames,omitempty"`
	// A typing attachment whose frame asked to follow the terminal's size: it is sent tag 7
	// before its first snapshot and whenever the size changes, as a view is.
	Follow bool `json:"follow,omitempty"`
	// The owner's typing attachment: its page may put files on the machine through this
	// terminal, on streams of type "file" (files.go).
	Files bool `json:"files,omitempty"`
	// With files, the page may also read a file through this terminal, on streams of type
	// "read" (read.go): a path in its output.
	Read bool `json:"read,omitempty"`
	// With read, the page may also list a folder through this terminal, on streams of type
	// "list" (list.go): its Files panel.
	List bool `json:"list,omitempty"`
	// A typing attachment, a guest's too: its page may read the terminal's coding agent and act
	// in it, on a stream of type "agent" (agent.go), whether or not one runs now.
	Agent bool `json:"agent,omitempty"`
	// With files: a dropped file's SYN must name the folder the page showed (files.go), and the
	// page names it only to an engine that says so.
	FolderChecked bool `json:"folder_checked,omitempty"`
	// The owner's typing attachment: its page may ask about the agent view's plugin, and add or
	// remove it, on streams of type "agent-setup" (agentsetup.go).
	AgentSetup bool `json:"agent_setup,omitempty"`
	// The owner's typing attachment: its page may take what the terminal's programs want opened, on
	// a stream of type "open" (opens.go).
	Open bool `json:"open,omitempty"`
	// The owner's typing attachment, without files only because the terminal service is too
	// old to say where a terminal works: its restart, not an engine update, brings them.
	FilesRestart bool `json:"files_restart,omitempty"`
	// The size the view attachment opened at: the window's, never the SYN's.
	Cols uint16 `json:"cols,omitempty"`
	Rows uint16 `json:"rows,omitempty"`
}

type terminalColours interface {
	CarriesColours() bool
	Colours(p []byte)
}

type terminalSizer interface {
	Size() (cols, rows uint16)
}

type terminalFiles interface {
	CarriesFiles() bool
}

type terminalFilesRestart interface {
	FilesNeedRestart() bool
}

type terminalFollows interface {
	Follows() bool
}

// synBool reads a member of a terminal SYN that is true or false, or absent (def).
func synBool(m map[string]json.RawMessage, name string, def bool) (bool, error) {
	raw, ok := m[name]
	if !ok {
		return def, nil
	}
	switch string(bytes.TrimSpace(raw)) {
	case "true":
		return true, nil
	case "false":
		return false, nil
	default: // null included, which json.Unmarshal would let pass
		return false, &session.Refusal{Code: "invalid_argument", Message: stepSixMessages["invalid_argument"]}
	}
}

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

// A stream that makes its own DATs, tag first: a snapshot, the output after it, a size, a
// notice.
type terminalFramer interface {
	NextDAT() ([]byte, error)
}

type terminalSelfEnded interface {
	EndedItself() bool
}

type terminalCopier interface {
	CarriesCopies() bool
}

type terminalScroller interface {
	Scroll(lines int)
}

func reset(s streamtype.Stream, r *session.Refusal) {
	if rs, ok := s.(session.Resetter); ok {
		rs.Reset(r.Code, r.Message)
	}
}

// end gives stream s's slot back as soon as the engine is done with it, whatever the page does
// next: a page that grants no credit, or never finishes its side, would otherwise hold it for
// as long as its connection lasts.
func end(s streamtype.Stream) {
	if e, ok := s.(session.Ender); ok {
		e.End()
	}
}

type terminalHandler struct {
	hc   *hostConn
	ref  protocol.Ref
	mode AttachMode

	mu   sync.Mutex
	ts   TerminalStream
	hist *historyServer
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
	// Absent means true, as before the member existed.
	copies, err := synBool(m, "copy", true)
	if err != nil {
		return err
	}
	// Absent means false: a page from before it draws at its own size and is sent no size.
	follow, err := synBool(m, "follow", false)
	if err != nil {
		return err
	}
	// Out of range becomes 0, which the resource side refuses as invalid_argument.
	clamp := func(n int) uint16 {
		if n < 0 || n > 65535 {
			return 0
		}
		return uint16(n)
	}
	ctx, cancel := context.WithTimeout(context.Background(), openTimeout)
	if versions, epoch, from, ok, bad := framesAsked(m); bad {
		cancel()
		return &session.Refusal{Code: "invalid_argument", Message: stepSixMessages["invalid_argument"]}
	} else if ok {
		ctx = resources.WithFrames(ctx, versions, epoch, from)
	}
	ts, err := h.hc.a.cfg.Resources.OpenTerminalStream(ctx, h.hc.lease, h.ref, h.mode, clamp(syn.Cols), clamp(syn.Rows), copies, follow)
	cancel()
	if err != nil {
		return refusalFor(err)
	}
	var reply synReply
	var hist *historyServer
	_, reply.Snapshot = ts.(terminalFramer)
	if _, ok := ts.(terminalScroller); ok && h.mode != AttachView {
		reply.Scroll = true
	}
	// History only reads, so a viewer may read the scrollback too.
	if _, ok := ts.(terminalScroller); ok {
		if hi, ok := ts.(terminalHistorian); ok && hi.HasHistory() {
			reply.History = true
			hist = newHistoryServer(hi, s, !h.hc.byOwner())
		}
	}
	if c, ok := ts.(terminalCopier); ok && c.CarriesCopies() {
		reply.Copy = true
	}
	if f, ok := ts.(terminalFrames); ok && f.CarriesFrames() {
		reply.Frames = &framesReply{V: f.FramesVersion()}
	}
	if c, ok := ts.(terminalColours); ok && h.mode != AttachView && c.CarriesColours() {
		reply.Colours = true
	}
	if f, ok := ts.(terminalFollows); ok && h.mode != AttachView && f.Follows() {
		reply.Follow = true
	}
	if f, ok := ts.(terminalFiles); ok && h.mode != AttachView && h.hc.byOwner() && f.CarriesFiles() {
		reply.Files = true
		reply.Read = true
		reply.List = true
		reply.FolderChecked = true
	} else if f, ok := ts.(terminalFilesRestart); ok && h.mode != AttachView && h.hc.byOwner() && f.FilesNeedRestart() {
		reply.FilesRestart = true
	}
	if h.mode == AttachControl && h.hc.a.cfg.Resources.HasAgents() {
		reply.Agent = true
	}
	if h.mode == AttachControl && h.hc.byOwner() && h.hc.a.cfg.Resources.HasAgentSetup() {
		reply.AgentSetup = true
	}
	if h.mode == AttachControl && h.hc.byOwner() && h.hc.a.cfg.Resources.HasOpens() {
		reply.Open = true
	}
	// Tag 7 only after the reply (synSent).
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
	// An attachment closed from outside, by the page, the engine or a stall, has nothing more
	// to hand on. One that ended itself, as when its shell exited or its terminal went, still
	// owes the page its last output, its exit or the notice of its end: the pump hands that on
	// as the page's window allows, and then ends the stream.
	go func() {
		<-ts.Done()
		if e, ok := ts.(terminalSelfEnded); !ok || !e.EndedItself() {
			end(s)
		}
	}()
	if final {
		_ = ts.Close()
	}
	return nil
}

func (h *terminalHandler) pump(s streamtype.Stream, ts TerminalStream) {
	if fr, ok := ts.(terminalFramer); ok {
		for {
			p, err := fr.NextDAT()
			if err != nil {
				break
			}
			if s.WriteDAT(p) != nil {
				_ = ts.Close()
				return
			}
			viewFrameWritten(s, ts, p)
		}
		h.closeHistory()
		_ = s.WriteFIN(ts.Exit())
		end(s)
		return
	}
	r, ok := ts.(io.Reader)
	if !ok {
		_ = ts.Close()
		_ = s.WriteFIN(nil)
		return
	}
	buf := make([]byte, swsp.MaxChunkSize)
	buf[0] = tagStdout
	for {
		n, err := r.Read(buf[1:])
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
	end(s)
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
		// Layer 3 of three: a view stream passes history only; every other tag, including future ones, is dropped.
		if p[0] != wire.TagHistory {
			return nil
		}
	}
	switch p[0] {
	case tagStdin:
		_, _ = ts.Write(p[1:])
	case tagResize:
		if len(p) >= 5 {
			// Clamped to the SYN's bounds: a resize must not size the PTY (and tmux's window) past what a SYN may ask.
			ts.Resize(clampCells(binary.LittleEndian.Uint16(p[1:3])), clampCells(binary.LittleEndian.Uint16(p[3:5])))
		}
	case tagScroll:
		// In stream order: a scroll back to the live screen must reach the pane before the keys typed after it.
		if sc, ok := ts.(terminalScroller); ok && len(p) == 3 {
			sc.Scroll(int(int16(binary.LittleEndian.Uint16(p[1:3]))))
		}
	case wire.TagFramesAck:
		ackFrame(ts, p)
	case wire.TagColours:
		// The engine drops anything not exactly tag 14, and passes on no view's.
		if c, ok := ts.(terminalColours); ok && h.mode != AttachView {
			c.Colours(p)
		}
	case wire.TagHistory:
		// On a stream of frames, history and find of the row stream (frames.go).
		if askFrames(ts, p) {
			break
		}
		// Only on a stream whose SYN reply offered history, so only for its admitted terminal.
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

// A browser FIN ends only the attachment: the shell and its terminal stay.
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

type httpSYN struct {
	Method        string            `json:"method"`
	Pathname      string            `json:"pathname"`
	Headers       map[string]string `json:"headers"`
	ContentLength *int64            `json:"contentLength"`
}

var errBadRequest = &session.Refusal{Code: "invalid_argument", Message: "invalid argument"}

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
	if !ok || !validMethod(syn.Method) || resources.RefusedMethod(syn.Method) {
		return errBadRequest
	}
	octx, ocancel := context.WithTimeout(context.Background(), openTimeout)
	up, err := h.hc.a.cfg.Resources.OpenAppStream(octx, h.hc.lease, h.ref)
	ocancel()
	if resource.IsAppChanged(err) {
		// A held guest gets a fixed page, not a reset, so the frame can show it.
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
		req.ContentLength = -1
	}
	h.mu.Lock()
	h.up, h.cancel = up, cancel
	h.mu.Unlock()
	go h.roundTrip(s, up, req, pr, cancel)
	return nil
}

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
			return
		}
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

func appChanged(s streamtype.Stream) {
	sendResponse(s, http.StatusBadGateway, map[string]any{"Content-Type": "text/plain; charset=utf-8"}, []byte(wire.AppChangedText))
}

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
		// An upstream that answered without reading the whole body closed the pipe; the rest is dropped.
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

type wsHandler struct {
	hc  *hostConn
	ref protocol.Ref

	mu   sync.Mutex
	up   AppUpstream
	conn *websocket.Conn

	writeMu sync.Mutex
	writer  io.WriteCloser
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
	// Echo only an offered subprotocol: neither the upstream nor gorilla's dialer checks it.
	info, _ := json.Marshal(map[string]string{"protocol": offeredOnly(conn.Subprotocol(), syn.Headers)})
	if s.WriteSYN(info) != nil {
		_ = up.Close()
		return nil
	}
	go h.pump(s, up, conn)
	return nil
}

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
			return nil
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
