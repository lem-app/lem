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

// Close is every end (FIN, reset, lease end, revocation, terminal.stop): closed to its user first, then
// OnReset (SIGHUP; in the shell handler a FIN alone leaves the client running), then Close.
// The console mirrors are nil so terminal bytes never reach the engine's log.
package attach

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"sync"
	"sync/atomic"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/streamtype"
)

const (
	tagStdin  byte = 0x00
	tagStdout byte = 0x01
	tagStderr byte = 0x02
	tagResize byte = 0x04
)

var ErrRefused = errors.New("attach: refused")

type RefusedError struct{ Msg string }

func (e *RefusedError) Error() string { return "attach: refused: " + e.Msg }
func (e *RefusedError) Unwrap() error { return ErrRefused }

type Stream struct {
	h             *streamtype.ShellHandler
	s             *memStream
	scroll        func(lines int)
	history       func(ctx context.Context) (text []byte, alt, cut bool, err error)
	copies, wants bool
	view          bool
	// Guarded by fmu.
	fmu        sync.Mutex
	cols, rows uint16
	want       [2]uint16
	following  bool
	sink       func(cols, rows uint16)
	input      func(p []byte)
	// imu orders input; holding and held are written under imu, and Scroll reads holding without it.
	imu     sync.Mutex
	holding atomic.Bool
	held    []byte

	closeOnce sync.Once
}

const HoldMax = 64 << 10

func Open(cmd provider.AttachCommand, cols, rows uint16, acquire func() (release func(), errMsg string)) (*Stream, error) {
	return open(cmd, cols, rows, acquire, false)
}

// Layer 1 of three for a view attachment (tmux's read-only client and the host's stream handler are
// the others); each holds alone.
func OpenView(cmd provider.AttachCommand, cols, rows uint16, acquire func() (release func(), errMsg string)) (*Stream, error) {
	return open(cmd, cols, rows, acquire, true)
}

func open(cmd provider.AttachCommand, cols, rows uint16, acquire func() (release func(), errMsg string), view bool) (*Stream, error) {
	h := streamtype.NewShell(cmd.Argv, false)
	h.ViewOnly = view
	h.RawPTY = cmd.Raw
	h.ForcedEnv = cmd.Env
	h.StdoutMirror, h.StderrMirror = nil, nil
	h.MaxConcurrent = 0
	h.AcquireSlot = acquire

	syn, _ := json.Marshal(struct {
		Type string `json:"type"`
		PTY  bool   `json:"pty"`
		Cols int    `json:"cols"`
		Rows int    `json:"rows"`
	}{"shell", true, int(cols), int(rows)})

	ms := newMemStream()
	_ = h.OnSYN(ms, syn, false)
	if msg, refused := ms.refusal(); refused {
		h.Close()
		return nil, &RefusedError{Msg: msg}
	}
	st := &Stream{h: h, s: ms, view: view, cols: cols, rows: rows}
	if cmd.HoldInput && !view {
		st.holding.Store(true)
		go func() {
			select {
			case <-ms.output:
			case <-ms.done:
			}
			st.imu.Lock()
			st.release()
			st.imu.Unlock()
		}()
	}
	return st, nil
}

// Under imu. A Close racing the first output may still let the held input through.
func (st *Stream) release() {
	if !st.holding.Load() {
		return
	}
	held := st.held
	st.held = nil
	select {
	case <-st.s.output:
		if !st.s.isClosed() {
			st.send(held)
		}
	default:
	}
	st.holding.Store(false)
}

// Under imu.
func (st *Stream) send(p []byte) {
	if len(p) == 0 {
		return
	}
	frame := make([]byte, 1+len(p))
	frame[0] = tagStdin
	copy(frame[1:], p)
	_ = st.h.OnDAT(st.s, frame)
}

func (st *Stream) Size() (cols, rows uint16) {
	st.fmu.Lock()
	defer st.fmu.Unlock()
	return st.cols, st.rows
}

// f is told before the PTY resizes, so the frame has the size before the redraw. f may block.
func (st *Stream) WatchSize(f func(cols, rows uint16)) (cols, rows uint16) {
	st.fmu.Lock()
	defer st.fmu.Unlock()
	st.sink = f
	return st.cols, st.rows
}

func (st *Stream) Follow(cols, rows uint16) {
	if !st.view || cols < 2 || cols > 1000 || rows < 2 || rows > 1000 || st.s.isClosed() {
		return
	}
	st.fmu.Lock()
	st.want = [2]uint16{cols, rows}
	if st.following || st.want == [2]uint16{st.cols, st.rows} {
		st.fmu.Unlock()
		return
	}
	st.following = true
	st.fmu.Unlock()
	go st.followLoop()
}

func (st *Stream) followLoop() {
	for {
		st.fmu.Lock()
		w := st.want
		if w == [2]uint16{st.cols, st.rows} || st.s.isClosed() {
			st.following = false
			st.fmu.Unlock()
			return
		}
		st.cols, st.rows = w[0], w[1]
		sink := st.sink
		st.fmu.Unlock()
		if sink != nil {
			sink(w[0], w[1])
		}
		st.resize(w[0], w[1])
	}
}

func (st *Stream) Read(p []byte) (int, error) { return st.s.read(p) }

func (st *Stream) Write(p []byte) (int, error) {
	if st.s.isClosed() {
		return 0, io.ErrClosedPipe
	}
	if st.view {
		return len(p), nil
	}
	if st.input != nil {
		st.input(p)
	}
	st.imu.Lock()
	defer st.imu.Unlock()
	if st.holding.Load() {
		select {
		case <-st.s.output:
			st.release()
		default:
			if len(st.held)+len(p) <= HoldMax {
				st.held = append(st.held, p...)
				return len(p), nil
			}
			st.send(st.held)
			st.held = nil
			st.holding.Store(false)
		}
	}
	st.send(p)
	return len(p), nil
}

func (st *Stream) SetScroll(f func(lines int)) { st.scroll = f }

// While input is held nothing is drawn yet, and a scroll must not overtake the held keys.
func (st *Stream) Scroll(lines int) {
	if st.scroll == nil || st.s.isClosed() || st.view || st.holding.Load() {
		return
	}
	st.scroll(lines)
}

func (st *Stream) SetInput(f func(p []byte)) { st.input = f }

func (st *Stream) SetHistory(f func(ctx context.Context) ([]byte, bool, bool, error)) { st.history = f }

func (st *Stream) HasHistory() bool { return st.history != nil }

func (st *Stream) History(ctx context.Context) ([]byte, bool, bool, error) {
	if st.history == nil || st.s.isClosed() {
		return nil, false, false, io.ErrClosedPipe
	}
	return st.history(ctx)
}

func (st *Stream) Resize(cols, rows uint16) {
	if st.view {
		return
	}
	st.resize(cols, rows)
}

func (st *Stream) resize(cols, rows uint16) {
	if st.s.isClosed() {
		return
	}
	frame := make([]byte, 5)
	frame[0] = tagResize
	binary.LittleEndian.PutUint16(frame[1:3], cols)
	binary.LittleEndian.PutUint16(frame[3:5], rows)
	_ = st.h.OnDAT(st.s, frame)
}

// Closed to its user first, so a revoked attachment cannot be typed into during the handler's
// grace period (up to 3 s); a Write already past its check may still land. Safe to call concurrently.
func (st *Stream) Close() error {
	st.closeOnce.Do(func() {
		st.s.close()
		st.h.OnReset(st.s, "closed", "")
		st.h.Close()
	})
	return nil
}

func (st *Stream) End(last string) error {
	st.s.end([]byte(last))
	return st.Close()
}

func (st *Stream) Done() <-chan struct{} { return st.s.done }

// A copy goes in only where the frame's parser is in its ground state, within CopyHold. Past
// CopyMaxBuffered unread output a slow page gets no copy rather than more to read.
const (
	CopyHold        = time.Second
	CopyMaxBuffered = 1 << 20
)

func (st *Stream) Copy(seq []byte) bool { return st.s.copy(seq, time.Now()) }

func (st *Stream) SetCopies(can, wants bool) { st.copies, st.wants = can, wants }

func (st *Stream) CarriesCopies() bool { return st.copies }

func (st *Stream) WantsCopies() bool { return st.copies && st.wants }

func (st *Stream) Exit() []byte { return st.s.finPayload() }

type memStream struct {
	mu         sync.Mutex
	cond       *sync.Cond
	buf        []byte
	fin        bool
	finData    []byte
	closed     bool
	synErr     *string
	done       chan struct{}
	once       sync.Once
	output     chan struct{}
	outputOnce sync.Once

	vt     vt
	held   []byte
	heldAt time.Time
}

var _ streamtype.Stream = (*memStream)(nil)

func newMemStream() *memStream {
	m := &memStream{done: make(chan struct{}), output: make(chan struct{})}
	m.cond = sync.NewCond(&m.mu)
	return m
}

func (m *memStream) ID() uint32          { return 1 }
func (m *memStream) ConnectPath() string { return "" }

func (m *memStream) WriteSYN(payload []byte) error {
	var e struct {
		Error string `json:"error"`
	}
	_ = json.Unmarshal(payload, &e)
	m.mu.Lock()
	m.synErr = &e.Error
	m.mu.Unlock()
	return nil
}

func (m *memStream) WriteDAT(payload []byte) error {
	if len(payload) == 0 {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return io.ErrClosedPipe
	}
	if payload[0] == tagStdout || payload[0] == tagStderr {
		if len(payload) > 1 {
			m.outputOnce.Do(func() { close(m.output) })
		}
		m.buf = append(m.buf, payload[1:]...)
		m.vt.feed(payload[1:])
		if m.held != nil && m.vt.ground() {
			if time.Since(m.heldAt) <= CopyHold && len(m.buf) <= CopyMaxBuffered {
				m.buf = append(m.buf, m.held...)
			}
			m.held = nil
		}
		m.cond.Broadcast()
	}
	return nil
}

func (m *memStream) copy(seq []byte, now time.Time) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed || m.fin || len(m.buf)+len(seq) > CopyMaxBuffered {
		return false
	}
	if !m.vt.ground() {
		m.held, m.heldAt = append([]byte(nil), seq...), now
		return true
	}
	m.buf = append(m.buf, seq...)
	m.cond.Broadcast()
	return true
}

func (m *memStream) WriteFIN(payload []byte) error {
	m.mu.Lock()
	m.fin = true
	m.finData = append([]byte(nil), payload...)
	m.cond.Broadcast()
	m.mu.Unlock()
	m.once.Do(func() { close(m.done) })
	return nil
}

func (m *memStream) SendRaw(_ uint16, payload []byte) error { return m.WriteDAT(payload) }

func (m *memStream) BufferedAmount() uint64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	return uint64(len(m.buf))
}

func (m *memStream) read(p []byte) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for len(m.buf) == 0 && !m.fin && !m.closed {
		m.cond.Wait()
	}
	if len(m.buf) == 0 {
		return 0, io.EOF
	}
	n := copy(p, m.buf)
	m.buf = m.buf[n:]
	return n, nil
}

func (m *memStream) refusal() (string, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.synErr == nil {
		return "", false
	}
	return *m.synErr, true
}

func (m *memStream) isClosed() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.closed || m.fin
}

func (m *memStream) close() { m.end(nil) }

func (m *memStream) end(last []byte) {
	m.mu.Lock()
	if !m.closed {
		m.closed = true
		m.held = nil
		if last == nil {
			m.buf = nil
		} else {
			m.buf = append(m.buf, last...)
		}
		m.cond.Broadcast()
	}
	m.mu.Unlock()
	m.once.Do(func() { close(m.done) })
}

func (m *memStream) finPayload() []byte {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]byte(nil), m.finData...)
}
