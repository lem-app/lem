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
	out bytes.Buffer
	fin []byte
}

// OpenTerminal attaches to a terminal and waits for the host's SYN.
func (c *Conn) OpenTerminal(id string, cols, rows int) (*Terminal, error) {
	st := c.Open(map[string]any{"type": "terminal", "resource": id, "mode": "control", "cols": cols, "rows": rows}, false)
	f, err := st.Next(20 * time.Second)
	if err != nil {
		return nil, err
	}
	if !f.IsSYN() {
		return nil, fmt.Errorf("first frame flags %d", f.Flags)
	}
	return &Terminal{Stream: st}, nil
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
	deadline := time.Now().Add(d)
	for !strings.Contains(t.out.String(), want) {
		left := time.Until(deadline)
		if left <= 0 {
			return t.out.String(), fmt.Errorf("output never contained %q", want)
		}
		f, err := t.Next(left)
		if err != nil {
			return t.out.String(), err
		}
		if len(f.Payload) > 0 && (f.Payload[0] == 1 || f.Payload[0] == 2) && !f.IsSYN() {
			t.out.Write(f.Payload[1:])
		}
		if f.IsFIN() {
			t.fin = f.Payload
			if !strings.Contains(t.out.String(), want) {
				return t.out.String(), errors.New("the attachment ended")
			}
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
