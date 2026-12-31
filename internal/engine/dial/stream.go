// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package dial

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"sync"
	"time"

	"golang.org/x/time/rate"

	"github.com/lem-app/lem/internal/engine/bytestream"
	swsp "github.com/lem-app/lem/internal/engine/protocol"
	engine "github.com/lem-app/lem/internal/engine/session"
	"github.com/lem-app/lem/internal/protocol"
)

// IdleFor is how long a connection stays open with no stream on it.
const IdleFor = 5 * time.Minute

var (
	errIdle     = errors.New("dial: no stream for a while")
	errOver     = errors.New("dial: the connection ended before the stream")
	errProtocol = errors.New("dial: the other machine broke the stream protocol")
)

// ResetError is the other machine's refusal of a stream, or its end of one. Both strings are its own.
type ResetError struct{ Code, Message string }

func (e *ResetError) Error() string { return "dial: stream reset: " + e.Code }

// session is the asking side of the stream protocol, whose answering side is the session package's.
type session struct {
	channel channel
	relayed func() bool
	pace    *rate.Limiter
	clock   protocol.Clock
	onIdle  func()

	// Held by the one stream whose bytes go next, or wait for room.
	turn chan struct{}
	room chan struct{}

	mu      sync.Mutex
	streams map[uint32]*Stream
	last    uint32
	over    error
	// Counts the times the last stream ended, so that a timer stopped too late ends nothing.
	rests    int
	stopRest func() bool
}

// channel is the part of a data channel that a session works.
type channel interface {
	Send(frame []byte) error
	// BufferedAmount counts what the other side has not acknowledged too.
	BufferedAmount() uint64
	SetBufferedAmountLowThreshold(uint64)
	OnBufferedAmountLow(func())
}

func newSession(ch channel, relayed func() bool, clock protocol.Clock, onIdle func()) *session {
	s := &session{channel: ch, relayed: relayed, clock: clock, onIdle: onIdle, streams: map[uint32]*Stream{},
		turn: make(chan struct{}, 1), room: make(chan struct{}, 1), pace: rate.NewLimiter(engine.RelayRate, engine.RelayBurst)}
	ch.SetBufferedAmountLowThreshold(bytestream.MaxBufferedAmount)
	ch.OnBufferedAmountLow(func() {
		select {
		case s.room <- struct{}{}:
		default:
		}
	})
	s.mu.Lock()
	defer s.mu.Unlock()
	s.rest()
	return s
}

// rest is called with mu held.
func (s *session) rest() {
	s.rests++
	n := s.rests
	s.stopRest = s.clock.AfterFunc(IdleFor, func() {
		s.mu.Lock()
		idle := s.over == nil && s.rests == n && len(s.streams) == 0
		if idle {
			s.over = errIdle
		}
		s.mu.Unlock()
		if idle {
			s.onIdle()
		}
	})
}

func (s *session) end(why error) {
	s.mu.Lock()
	if s.over == nil {
		s.over = why
	}
	s.stopRest()
	left := s.streams
	s.streams = map[uint32]*Stream{}
	s.mu.Unlock()
	for _, st := range left {
		st.fail(why)
	}
}

func (s *session) control(msg any) error {
	b, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	return s.channel.Send(swsp.BuildFrame(0, swsp.FlagSYN, b))
}

// open waits for the other machine to answer the stream.
func (s *session) open(ctx context.Context, syn []byte) (*Stream, error) {
	st := &Stream{s: s, stopped: make(chan struct{}), sendMax: swsp.InitialStreamWindow, granted: swsp.InitialStreamWindow}
	st.changed.L = &st.mu
	s.mu.Lock()
	if s.over != nil {
		s.mu.Unlock()
		return nil, errOver
	}
	s.stopRest()
	s.rests++
	s.last++
	st.id = s.last
	s.streams[st.id] = st
	s.mu.Unlock()
	if err := s.channel.Send(swsp.BuildFrame(st.id, swsp.FlagSYN, syn)); err != nil {
		_ = st.Close()
		return nil, err
	}
	defer context.AfterFunc(ctx, func() { st.giveUp(ctx.Err()) })()
	st.mu.Lock()
	defer st.mu.Unlock()
	for !st.answered && st.err == nil {
		st.changed.Wait()
	}
	if st.err != nil {
		return nil, st.err
	}
	return st, nil
}

func (s *session) forget(st *Stream) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.streams[st.id] != st {
		return
	}
	delete(s.streams, st.id)
	if len(s.streams) == 0 && s.over == nil {
		s.rest()
	}
}

func (s *session) stream(id uint32) *Stream {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.streams[id]
}

// handle takes one frame that came after the handshake. It never waits.
func (s *session) handle(f swsp.Frame) {
	if f.StreamID != 0 {
		if st := s.stream(f.StreamID); st != nil {
			st.deliver(f)
		}
		return
	}
	var m struct {
		Type     string `json:"type"`
		StreamID uint32 `json:"stream_id"`
		MaxBytes uint64 `json:"max_bytes"`
		Code     string `json:"code"`
		Message  string `json:"message"`
	}
	if json.Unmarshal(f.Payload, &m) != nil {
		return
	}
	st := s.stream(m.StreamID)
	if st == nil {
		return
	}
	switch m.Type {
	case swsp.ControlWindowUpdate:
		st.credit(m.MaxBytes)
	case swsp.ControlStreamReset:
		s.forget(st)
		st.fail(&ResetError{Code: m.Code, Message: m.Message})
	}
}

// Stream is one stream to the other machine: bytes both ways, each way ended by itself.
type Stream struct {
	s  *session
	id uint32

	// One frame of the stream's at a time, so that nothing follows the end of its bytes.
	writing sync.Mutex

	mu       sync.Mutex
	changed  sync.Cond
	stopped  chan struct{}
	err      error
	answered bool
	in       bytes.Buffer
	eof      bool
	finSent  bool
	closed   bool

	sent, sendMax               uint64
	received, consumed, granted uint64
}

func (st *Stream) fail(why error) {
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.err != nil {
		return
	}
	st.err = why
	close(st.stopped)
	st.changed.Broadcast()
}

func (st *Stream) reset(code string, why error) {
	st.s.forget(st)
	st.fail(why)
	_ = st.s.control(swsp.StreamReset{Type: swsp.ControlStreamReset, StreamID: st.id, Code: code})
}

func (st *Stream) giveUp(why error) {
	st.mu.Lock()
	waiting := !st.answered && st.err == nil
	st.mu.Unlock()
	if waiting {
		st.reset("cancelled", why)
	}
}

func (st *Stream) credit(limit uint64) {
	st.mu.Lock()
	defer st.mu.Unlock()
	// What the other machine can have read is no more than was sent.
	if limit = min(limit, st.sent+swsp.InitialStreamWindow); limit > st.sendMax {
		st.sendMax = limit
		st.changed.Broadcast()
	}
}

func (st *Stream) deliver(f swsp.Frame) {
	if code := st.take(f); code != "" {
		st.reset(code, errProtocol)
	}
	st.mu.Lock()
	done := st.eof && st.finSent
	st.mu.Unlock()
	if done {
		st.s.forget(st)
	}
}

func (st *Stream) take(f swsp.Frame) (broken string) {
	st.mu.Lock()
	defer st.mu.Unlock()
	switch {
	case st.err != nil:
		return ""
	case f.IsMORE(), f.IsSYN() == st.answered, st.eof, f.IsSYN() && string(f.Payload) != "{}":
		return "protocol_error"
	case f.FlowBytes() > st.granted-st.received:
		return "flow_control_violation"
	}
	if f.IsSYN() {
		st.answered = true
	} else {
		st.received += f.FlowBytes()
		st.in.Write(f.Payload)
	}
	st.eof = f.IsFIN()
	st.changed.Broadcast()
	return ""
}

func (st *Stream) Read(p []byte) (int, error) {
	st.mu.Lock()
	for st.in.Len() == 0 && !st.eof && st.err == nil && len(p) > 0 {
		st.changed.Wait()
	}
	// What came whole is given whole, however the stream or the connection ended since.
	if st.err != nil && (st.closed || !st.eof) {
		defer st.mu.Unlock()
		return 0, st.err
	}
	if st.in.Len() == 0 && st.eof {
		st.mu.Unlock()
		return 0, io.EOF
	}
	n, _ := st.in.Read(p)
	st.consumed += uint64(n)
	limit := st.consumed + swsp.InitialStreamWindow
	renew := !st.eof && limit-st.granted >= swsp.StreamWindowUpdateThreshold
	if renew {
		st.granted = limit
	}
	st.mu.Unlock()
	if renew {
		return n, st.s.control(swsp.WindowUpdate{Type: swsp.ControlWindowUpdate, StreamID: st.id, MaxBytes: limit})
	}
	return n, nil
}

func (st *Stream) Write(p []byte) (int, error) {
	st.writing.Lock()
	defer st.writing.Unlock()
	wrote := 0
	for wrote < len(p) {
		n, err := st.reserve(len(p) - wrote)
		if err != nil {
			return wrote, err
		}
		if err := st.wait(n); err != nil {
			return wrote, err
		}
		if err := st.sendInTurn(swsp.BuildFrame(st.id, swsp.FlagDAT, p[wrote:wrote+n])); err != nil {
			return wrote, err
		}
		wrote += n
	}
	return wrote, nil
}

func (st *Stream) reserve(want int) (int, error) {
	st.mu.Lock()
	defer st.mu.Unlock()
	for st.err == nil && !st.finSent && st.sent == st.sendMax {
		st.changed.Wait()
	}
	switch {
	case st.err != nil:
		return 0, st.err
	case st.finSent:
		return 0, io.ErrClosedPipe
	}
	n := min(want, swsp.MaxChunkSize, int(st.sendMax-st.sent))
	st.sent += uint64(n)
	return n, nil
}

// sendInTurn waits while the connection holds a window that the other machine has not acknowledged: that
// machine's word of what it read is no proof that anything arrived.
func (st *Stream) sendInTurn(frame []byte) error {
	s := st.s
	select {
	case s.turn <- struct{}{}:
	case <-st.stopped:
		return st.why()
	}
	defer func() { <-s.turn }()
	for s.channel.BufferedAmount() > bytestream.MaxBufferedAmount {
		select {
		case <-s.room:
		case <-st.stopped:
			return st.why()
		}
	}
	return s.channel.Send(frame)
}

func (st *Stream) why() error {
	st.mu.Lock()
	defer st.mu.Unlock()
	return st.err
}

func (st *Stream) wait(bytes int) error {
	if !st.s.relayed() {
		return nil
	}
	r := st.s.pace.ReserveN(time.Now(), bytes)
	t := time.NewTimer(r.Delay())
	defer t.Stop()
	select {
	case <-t.C:
		return nil
	case <-st.stopped:
		r.Cancel()
		return st.why()
	}
}

// CloseWrite ends the bytes to the other machine, whose own may go on.
func (st *Stream) CloseWrite() error {
	st.writing.Lock()
	defer st.writing.Unlock()
	st.mu.Lock()
	if st.err != nil || st.finSent {
		defer st.mu.Unlock()
		return st.err
	}
	st.finSent = true
	done := st.eof
	st.mu.Unlock()
	err := st.s.channel.Send(swsp.BuildFrame(st.id, swsp.FlagFIN, nil))
	if done {
		st.s.forget(st)
	}
	return err
}

// Close ends both ways at once. One that both sides have ended is over already.
func (st *Stream) Close() error {
	st.mu.Lock()
	over := st.err != nil || st.eof && st.finSent
	st.closed = true
	st.mu.Unlock()
	if over {
		st.fail(net.ErrClosed)
		return nil
	}
	st.reset("cancelled", net.ErrClosed)
	return nil
}
