// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package probe

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func TerminalCreate(machineID, label string) *wire.TerminalCreate {
	return &wire.TerminalCreate{Key: ULID(), Kind: "terminal.create", Target: wire.Ref{Kind: "machine", ID: machineID},
		Args: wire.TerminalCreateArgs{Label: label, Cols: 80, Rows: 24}}
}

func TerminalStop(id string) *wire.TerminalStop {
	return &wire.TerminalStop{Key: ULID(), Kind: "terminal.stop", Target: wire.Ref{Kind: "terminal", ID: id}, Args: wire.EmptyArgs{}}
}

func AppCreate(machineID, label string, port int) *wire.AppCreate {
	return &wire.AppCreate{Key: ULID(), Kind: "app.create", Target: wire.Ref{Kind: "machine", ID: machineID},
		Args: wire.AppCreateArgs{Label: label, Port: port}}
}

func TerminalRename(id, label string) *wire.TerminalRename {
	return &wire.TerminalRename{Key: ULID(), Kind: "terminal.rename", Target: wire.Ref{Kind: "terminal", ID: id},
		Args: wire.RenameArgs{Label: label}}
}

func AppDelete(id string) *wire.AppDelete {
	return &wire.AppDelete{Key: ULID(), Kind: "app.delete", Target: wire.Ref{Kind: "app", ID: id}, Args: wire.EmptyArgs{}}
}

// Terminal is framed as term.js frames it.
type Terminal struct {
	*Stream
	out  bytes.Buffer
	fin  []byte
	hist []wire.HistoryAnswer
	// What the frame was told beside the terminal's grid (tag 9), in order.
	Notices [][]wire.NoticeItem
	SYN     SynReply
}

// SynReply mirrors internal/engine/host synReply.
type SynReply struct {
	// The stream is a snapshot of the terminal and then its bytes; such a stream offers no
	// scroll and no history, which the frame has from the snapshot.
	Snapshot bool   `json:"snapshot"`
	Scroll   bool   `json:"scroll"`
	History  bool   `json:"history"`
	Copy     bool   `json:"copy"`
	Cols     uint16 `json:"cols"`
	Rows     uint16 `json:"rows"`
}

func (c *Conn) OpenTerminal(id string, cols, rows int) (*Terminal, error) {
	return c.OpenTerminalSYN(map[string]any{"type": "terminal", "resource": id, "mode": "control", "cols": cols, "rows": rows})
}

func (c *Conn) OpenTerminalMode(id, mode string, cols, rows int) (*Terminal, error) {
	return c.OpenTerminalSYN(map[string]any{"type": "terminal", "resource": id, "mode": mode, "cols": cols, "rows": rows})
}

func (c *Conn) OpenTerminalSYN(syn map[string]any) (*Terminal, error) {
	st := c.Open(syn, false)
	f, err := st.Next(20 * time.Second)
	if err != nil {
		return nil, err
	}
	if !f.IsSYN() {
		return nil, fmt.Errorf("first frame flags %d", f.Flags)
	}
	t := &Terminal{Stream: st}
	if len(f.Payload) > 0 {
		if err := json.Unmarshal(f.Payload, &t.SYN); err != nil {
			return nil, fmt.Errorf("SYN reply %q: %w", f.Payload, err)
		}
	}
	return t, nil
}

func (t *Terminal) Output() string { return t.out.String() }

// Tags 1 and 2 are output, tag 6 a history answer. Tag 8 is a snapshot: its begin replaces
// whatever was shown, as in the frame, and its text is the terminal with its scrollback.
func (t *Terminal) take(f swsp.Frame) {
	if len(f.Payload) > 0 && !f.IsSYN() {
		switch f.Payload[0] {
		case 1, 2:
			t.out.Write(f.Payload[1:])
		case wire.TagSnapshot:
			if s, err := wire.DecodeSnapshot(f.Payload); err == nil {
				if s.Op == wire.SnapshotBegin {
					t.out.Reset()
				}
				t.out.Write(s.Text)
			}
		case wire.TagNotice:
			if items, err := wire.DecodeNotice(f.Payload); err == nil {
				t.Notices = append(t.Notices, items)
			}
		case wire.TagHistory:
			if a, err := wire.DecodeHistoryAnswer(f.Payload); err == nil {
				t.hist = append(t.hist, a)
			}
		}
	}
	if f.IsFIN() {
		t.fin = f.Payload
	}
}

// The host answers a stream's requests in order, after every frame sent
// before them, so output arriving meanwhile is read too.
//
// A snapshot stream has no history to ask for: what the frame holds is the history. There
// the answer is everything the stream has shown once it has been quiet for a moment, which
// also lets what was sent before it be handled.
func (t *Terminal) History(lines uint16, d time.Duration) (wire.HistoryAnswer, error) {
	if t.SYN.Snapshot {
		for {
			f, err := t.Next(700 * time.Millisecond)
			if err != nil {
				break
			}
			t.take(f)
			if f.IsFIN() {
				return wire.HistoryAnswer{}, errors.New("the attachment ended")
			}
		}
		return wire.HistoryAnswer{Text: append([]byte(nil), t.out.Bytes()...)}, nil
	}
	n := len(t.hist)
	if err := t.Send(swsp.FlagDAT, wire.EncodeHistoryRequest(wire.HistoryRequest{Op: wire.HistoryOpen, Lines: lines})); err != nil {
		return wire.HistoryAnswer{}, err
	}
	deadline := time.Now().Add(d)
	for len(t.hist) == n {
		left := time.Until(deadline)
		if left <= 0 {
			return wire.HistoryAnswer{}, errors.New("no history answer")
		}
		f, err := t.Next(left)
		if err != nil {
			return wire.HistoryAnswer{}, err
		}
		t.take(f)
		if f.IsFIN() && len(t.hist) == n {
			return wire.HistoryAnswer{}, errors.New("the attachment ended")
		}
	}
	return t.hist[n], nil
}

func (t *Terminal) Type(s string) error { return t.Send(swsp.FlagDAT, append([]byte{0}, s...)) }

func (t *Terminal) Resize(cols, rows uint16) error {
	b := []byte{4, 0, 0, 0, 0}
	binary.LittleEndian.PutUint16(b[1:3], cols)
	binary.LittleEndian.PutUint16(b[3:5], rows)
	return t.Send(swsp.FlagDAT, b)
}

func (t *Terminal) Detach() error { return t.Send(swsp.FlagFIN, nil) }

func (t *Terminal) Expect(want string, d time.Duration) (string, error) {
	return t.Until(fmt.Sprintf("%q", want), d, func(out string) bool { return strings.Contains(out, want) })
}

func (t *Terminal) Until(what string, d time.Duration, cond func(string) bool) (string, error) {
	deadline := time.Now().Add(d)
	for !cond(t.out.String()) {
		left := time.Until(deadline)
		if left <= 0 {
			return t.out.String(), fmt.Errorf("output never showed %s", what)
		}
		f, err := t.Next(left)
		if err != nil {
			return t.out.String(), err
		}
		t.take(f)
		if f.IsFIN() && !cond(t.out.String()) {
			return t.out.String(), errors.New("the attachment ended")
		}
	}
	return t.out.String(), nil
}

// Told waits for a notice that says one of the kinds of name ("" for a kind that names no one).
func (t *Terminal) Told(name string, d time.Duration, kinds ...byte) error {
	told := func() bool {
		for _, items := range t.Notices {
			for _, it := range items {
				if bytes.IndexByte(kinds, it.Kind) >= 0 && it.Name == name {
					return true
				}
			}
		}
		return false
	}
	deadline := time.Now().Add(d)
	for !told() {
		left := time.Until(deadline)
		if left <= 0 {
			return fmt.Errorf("no such notice; told %+v", t.Notices)
		}
		f, err := t.Next(left)
		if err != nil {
			return fmt.Errorf("%w; told %+v", err, t.Notices)
		}
		t.take(f)
		if f.IsFIN() && !told() {
			return errors.New("the attachment ended")
		}
	}
	return nil
}

func (t *Terminal) Ended(d time.Duration) error {
	deadline := time.Now().Add(d)
	for {
		f, err := t.Next(time.Until(deadline))
		if err != nil {
			var re *ResetError
			if errors.As(err, &re) || err.Error() == "connection ended" {
				return nil
			}
			return err
		}
		if f.IsFIN() {
			return nil
		}
	}
}

type Response struct {
	Status  int
	Headers map[string]any
	Body    io.Reader
	st      *Stream
}

func (r *Response) Header(name string) string {
	for k, v := range r.Headers {
		if strings.EqualFold(k, name) {
			switch x := v.(type) {
			case string:
				return x
			case []any:
				var s []string
				for _, e := range x {
					s = append(s, fmt.Sprint(e))
				}
				return strings.Join(s, ", ")
			}
		}
	}
	return ""
}

func (r *Response) SetCookies() []string {
	for k, v := range r.Headers {
		if strings.EqualFold(k, "Set-Cookie") {
			switch x := v.(type) {
			case string:
				return []string{x}
			case []any:
				var s []string
				for _, e := range x {
					s = append(s, fmt.Sprint(e))
				}
				return s
			}
		}
	}
	return nil
}

func (r *Response) ReadAll() ([]byte, error) { return io.ReadAll(r.Body) }

type bodyReader struct {
	st   *Stream
	buf  []byte
	done bool
}

func (b *bodyReader) Read(p []byte) (int, error) {
	for len(b.buf) == 0 {
		if b.done {
			return 0, io.EOF
		}
		f, err := b.st.Next(90 * time.Second)
		if err != nil {
			return 0, err
		}
		b.buf = f.Payload
		if f.IsFIN() {
			b.done = true
		}
	}
	n := copy(p, b.buf)
	b.buf = b.buf[n:]
	return n, nil
}

// HTTP sends as connection.js does.
func (c *Conn) HTTP(app, method, path string, headers map[string]string, body io.Reader, length int64) (*Response, error) {
	syn := map[string]any{"type": "http", "resource": app, "method": method, "pathname": path, "headers": headers}
	if headers == nil {
		syn["headers"] = map[string]string{}
	}
	if body != nil && length >= 0 {
		syn["contentLength"] = length
	}
	st := c.Open(syn, body == nil)
	if body != nil {
		buf := make([]byte, swsp.MaxChunkSize)
		for {
			n, err := body.Read(buf)
			if n > 0 {
				if serr := st.Send(swsp.FlagDAT, append([]byte(nil), buf[:n]...)); serr != nil {
					return nil, serr
				}
			}
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				return nil, err
			}
		}
		if err := st.Send(swsp.FlagFIN, nil); err != nil {
			return nil, err
		}
	}
	f, err := st.Next(60 * time.Second)
	if err != nil {
		return nil, err
	}
	if !f.IsSYN() {
		return nil, fmt.Errorf("response does not start with SYN (flags %d)", f.Flags)
	}
	r := &Response{st: st}
	var meta struct {
		Status  int            `json:"status"`
		Headers map[string]any `json:"headers"`
	}
	if err := json.Unmarshal(f.Payload, &meta); err != nil {
		return nil, fmt.Errorf("response metadata %q: %w", f.Payload, err)
	}
	r.Status, r.Headers = meta.Status, meta.Headers
	r.Body = &bodyReader{st: st, done: f.IsFIN()}
	return r, nil
}

func (c *Conn) Get(app, path string, headers map[string]string) (*Response, []byte, error) {
	r, err := c.HTTP(app, "GET", path, headers, nil, 0)
	if err != nil {
		return nil, nil, err
	}
	b, err := r.ReadAll()
	return r, b, err
}

type WebSocket struct {
	*Stream
	Protocol string
	msg      []byte
}

func (c *Conn) OpenWebSocket(app, path string, headers map[string]string) (*WebSocket, error) {
	if headers == nil {
		headers = map[string]string{}
	}
	st := c.Open(map[string]any{"type": "websocket", "resource": app, "pathname": path, "headers": headers}, false)
	f, err := st.Next(20 * time.Second)
	if err != nil {
		return nil, err
	}
	if !f.IsSYN() {
		return nil, fmt.Errorf("first frame flags %d", f.Flags)
	}
	var info struct {
		Protocol string `json:"protocol"`
	}
	_ = json.Unmarshal(f.Payload, &info)
	return &WebSocket{Stream: st, Protocol: info.Protocol}, nil
}

func (w *WebSocket) SendText(s string) error { return w.Send(swsp.FlagDAT, append([]byte{0}, s...)) }

func (w *WebSocket) Recv(d time.Duration) (msg []byte, closed bool, err error) {
	deadline := time.Now().Add(d)
	for {
		f, err := w.Next(time.Until(deadline))
		if err != nil {
			return nil, false, err
		}
		if f.IsFIN() {
			return f.Payload, true, nil
		}
		w.msg = append(w.msg, f.Payload...)
		if !f.IsMORE() {
			m := w.msg
			w.msg = nil
			if len(m) == 0 {
				return nil, false, errors.New("empty message")
			}
			return m[1:], false, nil
		}
	}
}

func (w *WebSocket) Close() error { return w.Send(swsp.FlagFIN, nil) }
