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

// Package attach is the ADR-0004 §4.1.3 terminal stream adapter over the
// fork's streamtype.ShellHandler, presented as a byte stream.
//
// One ShellHandler is built per attachment, pinned to the provider's
// forced attach command (ForcedArgv, ForcedEnv), with nil console mirrors
// (terminal bytes never reach the engine's log or journald), MaxConcurrent
// 0 and a caller-owned AcquireSlot (the per-terminal cap). The handler is
// given a synthesised SYN, {"type":"shell","pty":true,"cols":C,"rows":R},
// with no client byte in it. It is driven through an in-memory
// streamtype.Stream: stdout DAT frames become Read, Write becomes stdin DAT
// frames, Resize becomes a resize DAT frame. Scroll is not the shell's: it
// goes to the provider (tmux scrolls the pane's history), set by the
// Manager with SetScroll.
//
// Close is the only way the attachment ends from this side, and it is what
// a FIN, a reset, a lease end or revocation, and terminal.stop all map to:
// the stream is closed to its user first (a Write that starts from then on
// is refused, and Read returns no more output), then OnReset (SIGHUP to the
// attach client; in the fork a FIN alone leaves it running) and Close
// (terminate, then kill after a grace period). From OnReset on, the
// handler drains the PTY master itself, so the attach client can finish
// exiting while nobody reads it (owner's checks 2026-12-01, F8).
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

// Shell DAT tags of the fork's wire shape (streamtype/shell.go).
const (
	tagStdin  byte = 0x00
	tagStdout byte = 0x01
	tagStderr byte = 0x02
	tagResize byte = 0x04
)

// ErrRefused is returned by Open when the handler refused the stream
// before spawning (attachment cap reached, spawn failure).
var ErrRefused = errors.New("attach: refused")

// RefusedError carries the handler's message.
type RefusedError struct{ Msg string }

func (e *RefusedError) Error() string { return "attach: refused: " + e.Msg }
func (e *RefusedError) Unwrap() error { return ErrRefused }

// Stream is one live attachment.
type Stream struct {
	h *streamtype.ShellHandler
	s *memStream
	// scroll scrolls the terminal's history (SetScroll), or is nil.
	scroll func(lines int)
	// history reads the terminal's history (SetHistory), or is nil.
	history func(ctx context.Context) (text []byte, alt, cut bool, err error)
	// copies: the engine can carry the terminal's program copies to this
	// attachment (SetCopies); wants: the attachment asked for them.
	copies, wants bool
	// view: a view attachment (OpenView). Write, Resize and Scroll do
	// nothing; only Follow sizes its PTY.
	view bool
	// The PTY's size and, for a view attachment, the window size it is
	// to follow (Follow), under fmu: cols, rows is the size the PTY has
	// or is being set to; want the latest asked; following whether
	// followLoop runs; sink what it tells of each new size (WatchSize).
	fmu        sync.Mutex
	cols, rows uint16
	want       [2]uint16
	following  bool
	sink       func(cols, rows uint16)
	// input is told of each input before it is written (SetInput), or nil.
	// Never called for a view attachment: Write returns first.
	input func(p []byte)
	// imu orders input. holding: input waits for the client's first
	// output (provider.AttachCommand.HoldInput), held what has waited;
	// both are written under imu, and holding is read without it by
	// Scroll.
	imu     sync.Mutex
	holding atomic.Bool
	held    []byte

	closeOnce sync.Once
}

// HoldMax bounds the input held for a client that has not drawn yet
// (HoldInput): past it, the input held so far is sent as it is.
const HoldMax = 64 << 10

// Open spawns the attach client in a PTY of cols x rows. acquire is the
// handler's AcquireSlot; release is called once when the client exits.
func Open(cmd provider.AttachCommand, cols, rows uint16, acquire func() (release func(), errMsg string)) (*Stream, error) {
	return open(cmd, cols, rows, acquire, false)
}

// OpenView is Open for a view attachment (ADR-0010 §7.2, layer 1 of
// three): the shell handler runs ViewOnly, so stdin, signals and stdin EOF
// never reach the attach client, and the Stream itself drops Write,
// Resize and Scroll. tmux's read-only client (layer 2) and the host's
// stream handler (layer 3) are the others; each holds alone.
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

// release sends the input held (HoldInput), and stops holding; once the
// stream is closed, or the client has exited without output, it is
// dropped. A Close that starts just as the first output arrives may
// still let it through, as it may a Write that passed its check before
// (Close). Under imu.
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

// send writes p to the client's terminal. Under imu.
func (st *Stream) send(p []byte) {
	if len(p) == 0 {
		return
	}
	frame := make([]byte, 1+len(p))
	frame[0] = tagStdin
	copy(frame[1:], p)
	_ = st.h.OnDAT(st.s, frame)
}

// Size is the PTY's size: at open, and for a view attachment the last
// size Follow set.
func (st *Stream) Size() (cols, rows uint16) {
	st.fmu.Lock()
	defer st.fmu.Unlock()
	return st.cols, st.rows
}

// WatchSize sets what a view attachment tells of each size Follow gives
// its PTY, before the PTY is resized (so the frame has the size before
// the redraw at it), and returns the size the PTY has now: a size set
// before f was, f is not told of. f may block (the stream's flow
// control): it holds up this attachment's following only. Called once,
// by the stream's user, before it reads.
func (st *Stream) WatchSize(f func(cols, rows uint16)) (cols, rows uint16) {
	st.fmu.Lock()
	defer st.fmu.Unlock()
	st.sink = f
	return st.cols, st.rows
}

// Follow sizes a view attachment's PTY to cols x rows, the window it
// views (ADR-0010 §16 item 18): the engine's own resize, never the
// frame's (Resize drops those). Sizes outside 2..1000, and any call on a
// control attachment, are ignored. It does not block: one goroutine per
// attachment applies the latest size asked, so sizes asked faster than
// they are applied are coalesced, the last one winning.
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

// Read returns terminal output. It returns io.EOF once the attach client
// has exited and its output is drained, or after Close.
func (st *Stream) Read(p []byte) (int, error) { return st.s.read(p) }

// Write sends input to the terminal. With HoldInput, input before the
// client's first output is held, then sent (at most HoldMax waits).
func (st *Stream) Write(p []byte) (int, error) {
	if st.s.isClosed() {
		return 0, io.ErrClosedPipe
	}
	if st.view {
		return len(p), nil // dropped: a view attachment types nothing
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
			// Too much to hold: send it as it is.
			st.send(st.held)
			st.held = nil
			st.holding.Store(false)
		}
	}
	st.send(p)
	return len(p), nil
}

// SetScroll sets what Scroll does: the provider's TerminalScroller for this
// attachment's terminal. Called once, before the stream is handed out.
func (st *Stream) SetScroll(f func(lines int)) { st.scroll = f }

// Scroll scrolls the terminal's history by lines (provider.TerminalScroller),
// while the attachment is open; without a scroller it does nothing.
//
// While input is held (HoldInput) it does nothing: nothing is drawn yet,
// and a scroll must not overtake the keys held.
func (st *Stream) Scroll(lines int) {
	if st.scroll == nil || st.s.isClosed() || st.view || st.holding.Load() {
		return
	}
	st.scroll(lines)
}

// SetInput sets what Write tells of each input before writing it (the
// program-copy watch's CopyInput). Called once, before the stream is
// handed out.
func (st *Stream) SetInput(f func(p []byte)) { st.input = f }

// SetHistory sets what History does: the provider's TerminalHistory for
// this attachment's terminal. Called once, before the stream is handed out.
func (st *Stream) SetHistory(f func(ctx context.Context) ([]byte, bool, bool, error)) { st.history = f }

// HasHistory reports whether History can read anything.
func (st *Stream) HasHistory() bool { return st.history != nil }

// History reads a snapshot of the terminal's history and screen
// (provider.TerminalHistory), while the attachment is open.
func (st *Stream) History(ctx context.Context) ([]byte, bool, bool, error) {
	if st.history == nil || st.s.isClosed() {
		return nil, false, false, io.ErrClosedPipe
	}
	return st.history(ctx)
}

// Resize sets this attachment's PTY size.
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

// Close ends the attachment: the stream is closed to its user first, then
// OnReset (SIGHUP to the attach client) and the handler's Close, which can
// take its grace period (up to 3 s). Closing the stream first is what keeps
// a revoked or ended attachment from being typed into during that grace
// period (F8): a Write or Resize that starts after Close has started is
// refused. One that had passed the check before may still complete, also
// late: a write blocked on a full PTY input queue goes through if the
// client reads its input before it exits. Safe to call more than once and concurrently; a second
// call returns once the first has finished.
func (st *Stream) Close() error {
	st.closeOnce.Do(func() {
		st.s.close()
		st.h.OnReset(st.s, "closed", "")
		st.h.Close()
	})
	return nil
}

// End is Close with a last line: what the attachment's output still holds
// unread, then last, is read before io.EOF, so the frame shows why the
// attachment ended. Safe to call with Close, more than once and
// concurrently; only the first End or Close decides what is read.
func (st *Stream) End(last string) error {
	st.s.end([]byte(last))
	return st.Close()
}

// Done is closed when the attach client has exited, or when Close has
// started (the client may still be exiting then).
func (st *Stream) Done() <-chan struct{} { return st.s.done }

// Copy limits (ADR-0003 §7 "Program copy"). A copy is put into the output
// at the next point where the frame's parser is in its ground state (vt):
// at once when it is there already, else when tmux's output gets back to
// it, provided that happens within CopyHold; one copy waits at most, the
// later replacing it. A copy is dropped when the output not yet read is
// over CopyMaxBuffered (the fork's backpressure threshold): a slow page
// gets no copy rather than more to read.
const (
	CopyHold        = time.Second
	CopyMaxBuffered = 1 << 20
)

// Copy puts seq, a complete OSC 52 set the engine built (osc52.Set), into
// this attachment's output, for the frame to take or refuse under its own
// rules. It reports whether the copy went in or waits to (false: the
// attachment is closed or its reader is behind). Nothing is kept past
// CopyHold, and nothing at all once the attachment closes.
func (st *Stream) Copy(seq []byte) bool { return st.s.copy(seq, time.Now()) }

// SetCopies records, before the stream is handed out, whether the engine
// can carry program copies to this attachment (can: false for a guest's,
// which never takes them, whatever the terminal supports) and whether
// this attachment asked for them (wants: its SYN did not say
// "copy":false).
func (st *Stream) SetCopies(can, wants bool) { st.copies, st.wants = can, wants }

// CarriesCopies reports whether the engine can carry program copies to
// this attachment: the SYN reply says "copy":true then, whether or not it
// asked for them. False for a guest's attachment, even on a terminal that
// supports them.
func (st *Stream) CarriesCopies() bool { return st.copies }

// WantsCopies reports whether this attachment takes the terminal's
// program copies (it can, and its SYN did not decline them).
func (st *Stream) WantsCopies() bool { return st.copies && st.wants }

// Exit returns the attach client's exit trailer, the fork's FIN payload
// {"exit_code":N[,"signal":S]}, once the client has exited by itself. After
// an end from this side (Close) it is usually empty when Done closes: the
// stream is closed before the client's exit is known.
func (st *Stream) Exit() []byte { return st.s.finPayload() }

// memStream is the in-memory streamtype.Stream behind a Stream.
type memStream struct {
	mu      sync.Mutex
	cond    *sync.Cond
	buf     []byte
	fin     bool
	finData []byte
	closed  bool
	synErr  *string
	done    chan struct{}
	once    sync.Once
	// output is closed at the client's first output.
	output     chan struct{}
	outputOnce sync.Once

	// vt follows what has been appended to buf (Copy's insertion point);
	// held is a copy waiting for it to reach ground, since heldAt.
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

// WriteSYN is used by the handler only for an early refusal,
// {"error": msg}, followed by FIN.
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

// copy is Stream.Copy at now.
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

// BufferedAmount is the unread output: the handler's pump waits while it
// exceeds the fork's backpressure threshold.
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

// end closes the stream. With last, the output not yet read is kept and
// last added to it, for read to return before io.EOF; without, it is
// dropped. Only the first end (or close) changes anything.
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
