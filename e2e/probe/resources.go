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

// ---- operations ----------------------------------------------------------------

// TerminalCreate is the operation document for a new terminal.
func TerminalCreate(machineID, label string) *wire.TerminalCreate {
	return &wire.TerminalCreate{Key: ULID(), Kind: "terminal.create", Target: wire.Ref{Kind: "machine", ID: machineID},
		Args: wire.TerminalCreateArgs{Label: label, Cols: 80, Rows: 24}}
}

// TerminalStop stops one.
func TerminalStop(id string) *wire.TerminalStop {
	return &wire.TerminalStop{Key: ULID(), Kind: "terminal.stop", Target: wire.Ref{Kind: "terminal", ID: id}, Args: wire.EmptyArgs{}}
}

// AppCreate publishes a loopback port.
func AppCreate(machineID, label string, port int) *wire.AppCreate {
	return &wire.AppCreate{Key: ULID(), Kind: "app.create", Target: wire.Ref{Kind: "machine", ID: machineID},
		Args: wire.AppCreateArgs{Label: label, Port: port}}
}

// TerminalRename renames one.
func TerminalRename(id, label string) *wire.TerminalRename {
	return &wire.TerminalRename{Key: ULID(), Kind: "terminal.rename", Target: wire.Ref{Kind: "terminal", ID: id},
		Args: wire.RenameArgs{Label: label}}
}

// AppDelete removes an app route.
func AppDelete(id string) *wire.AppDelete {
	return &wire.AppDelete{Key: ULID(), Kind: "app.delete", Target: wire.Ref{Kind: "app", ID: id}, Args: wire.EmptyArgs{}}
}

// ---- terminal ------------------------------------------------------------------

// Terminal is one attachment, framed as term.js frames it.
type Terminal struct {
	*Stream
	out  bytes.Buffer
	fin  []byte
	hist []wire.HistoryAnswer
	// SYN is the host's SYN reply: what the engine takes on this stream
	// (scroll, history, copy) and, on a view stream, the size it opened at.
	SYN SynReply
}

// SynReply is a terminal's SYN reply (internal/engine/host synReply).
type SynReply struct {
	Scroll  bool   `json:"scroll"`
	History bool   `json:"history"`
	Copy    bool   `json:"copy"`
	Cols    uint16 `json:"cols"`
	Rows    uint16 `json:"rows"`
}

// OpenTerminal attaches to a terminal and waits for the host's SYN.
func (c *Conn) OpenTerminal(id string, cols, rows int) (*Terminal, error) {
	return c.OpenTerminalSYN(map[string]any{"type": "terminal", "resource": id, "mode": "control", "cols": cols, "rows": rows})
}

// OpenTerminalMode attaches in mode ("control" or "view").
func (c *Conn) OpenTerminalMode(id, mode string, cols, rows int) (*Terminal, error) {
	return c.OpenTerminalSYN(map[string]any{"type": "terminal", "resource": id, "mode": mode, "cols": cols, "rows": rows})
}

// OpenTerminalSYN attaches with the SYN given and waits for the host's
// SYN (or its reset, a *ResetError).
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

// Output is everything the terminal has shown on this stream so far.
func (t *Terminal) Output() string { return t.out.String() }

// take files one frame: output (tags 1, 2), a history answer (tag 6), or
// the host's FIN.
func (t *Terminal) take(f swsp.Frame) {
	if len(f.Payload) > 0 && !f.IsSYN() {
		switch f.Payload[0] {
		case 1, 2:
			t.out.Write(f.Payload[1:])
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

// History asks for the newest lines of a new snapshot of the pane's
// history and screen (tag 6, open) and returns the answer, reading the
// output that arrives meanwhile. The host answers a stream's requests in
// order, after every frame sent before them on the stream.
func (t *Terminal) History(lines uint16, d time.Duration) (wire.HistoryAnswer, error) {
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

// Type sends input.
func (t *Terminal) Type(s string) error { return t.Send(swsp.FlagDAT, append([]byte{0}, s...)) }

// Resize sends a resize.
func (t *Terminal) Resize(cols, rows uint16) error {
	b := []byte{4, 0, 0, 0, 0}
	binary.LittleEndian.PutUint16(b[1:3], cols)
	binary.LittleEndian.PutUint16(b[3:5], rows)
	return t.Send(swsp.FlagDAT, b)
}

// Detach sends FIN: the attachment ends, the session stays.
func (t *Terminal) Detach() error { return t.Send(swsp.FlagFIN, nil) }

// Expect reads output until it contains want; it returns all output read.
func (t *Terminal) Expect(want string, d time.Duration) (string, error) {
	return t.Until(fmt.Sprintf("%q", want), d, func(out string) bool { return strings.Contains(out, want) })
}

// Until reads output until cond holds of all of it; it returns all output
// read.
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

// Ended waits for the host's FIN (or reset, or the connection's end).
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

// ---- http ----------------------------------------------------------------------

// Response is one HTTP response over a stream.
type Response struct {
	Status  int
	Headers map[string]any
	Body    io.Reader // the body as it arrives; read it to the end
	st      *Stream
}

// Header is one response header (a list joined by ", ").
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

// SetCookies is the response's Set-Cookie values.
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

// ReadAll reads the body to FIN.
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

// HTTP sends one request as connection.js does: the SYN {type, resource,
// method, pathname, headers, contentLength?}, the body in DAT frames,
// FIN; and returns the response once its SYN arrived.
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

// Get is a GET with no body, read to the end.
func (c *Conn) Get(app, path string, headers map[string]string) (*Response, []byte, error) {
	r, err := c.HTTP(app, "GET", path, headers, nil, 0)
	if err != nil {
		return nil, nil, err
	}
	b, err := r.ReadAll()
	return r, b, err
}

// ---- websocket -----------------------------------------------------------------

// WebSocket is one app WebSocket over a stream.
type WebSocket struct {
	*Stream
	Protocol string
	msg      []byte
}

// OpenWebSocket sends the open as connection.js does and waits for the
// host's SYN (accepted) or its reset (refused).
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

// SendText sends one text message.
func (w *WebSocket) SendText(s string) error { return w.Send(swsp.FlagDAT, append([]byte{0}, s...)) }

// Recv returns the next whole message (type byte stripped), or the close
// payload {code, reason} with closed true.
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

// Close sends FIN.
func (w *WebSocket) Close() error { return w.Send(swsp.FlagFIN, nil) }
