// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// subscriber is what the manager asks of the terminal service beyond a provider's operations:
// a terminal is reached by a subscription, and which kind is the whole of what the attachment
// may do.
type subscriber interface {
	View(ctx context.Context, id string) (*ptyholder.View, error)
	Type(ctx context.Context, id string) (*ptyholder.Typist, error)
}

const (
	tagStdout byte = 1
	// A DAT of output carries one tag byte and at most this much of what the program wrote.
	maxOutput = wire.MaxSnapshotChunk - 1
	// The first snapshot of an attachment: a program in the middle of a long string keeps a
	// new subscriber waiting a quarter of a second, and a screen at its bound takes a while to
	// describe itself.
	firstSnapshot = 10 * time.Second
	// DATs made and not yet taken by the connection. Small: past it the holder's connection
	// is left unread, which is how the holder learns this browser's pace.
	streamQueue = 8
)

// TermStream is one attachment to a terminal: a subscription at the holder, as the DATs of a
// snapshot stream. A view attachment holds a subscription that cannot type, size or signal,
// so nothing sent on it can reach the terminal whatever passes the layers above.
type TermStream struct {
	m    *Manager
	id   string
	view bool
	sub  *ptyholder.View
	// nil on a view attachment.
	typ *ptyholder.Typist

	out  chan []byte
	done chan struct{}
	once sync.Once

	mu         sync.Mutex
	cols, rows uint16
	exit       []byte
	release    func()
}

// TerminalStream is what the host is handed for a terminal attachment.
type TerminalStream = TermStream

func refused(err error) error {
	var re *resource.Error
	if errors.As(err, &re) {
		return re
	}
	return resource.Errorf(resource.ErrUnavailable, "terminal service is unavailable", err.Error())
}

// openStream subscribes and waits for the first snapshot, whose header is the terminal's size:
// what the attachment is told is what the holder said, never what was asked for.
func (m *Manager) openStream(ctx context.Context, id string, view bool, acquire func() (func(), string)) (*TermStream, error) {
	subs, ok := m.terminals.(subscriber)
	if !ok {
		return nil, resource.Errorf(resource.ErrUnsupported, "this terminal service takes no attachments", "")
	}
	release, msg := acquire()
	if release == nil {
		return nil, resource.Errorf(resource.ErrUnavailable, "terminal attachment refused", msg)
	}
	s := &TermStream{m: m, id: id, view: view, out: make(chan []byte, streamQueue), done: make(chan struct{}), release: release}
	var err error
	if view {
		s.sub, err = subs.View(ctx, id)
	} else {
		if s.typ, err = subs.Type(ctx, id); err == nil {
			s.sub = &s.typ.View
		}
	}
	if err != nil {
		release()
		return nil, refused(err)
	}
	deadline := time.Now().Add(firstSnapshot)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	_ = s.sub.SetReadDeadline(deadline)
	first, err := s.first()
	if err != nil {
		_ = s.sub.Close()
		release()
		// The record may still say running: the reconciler learns what became of it.
		m.kickReconcile()
		return nil, err
	}
	_ = s.sub.SetReadDeadline(time.Time{})
	s.cols, s.rows = first.Cols, first.Rows
	go s.run(first)
	return s, nil
}

// first is the subscription's first snapshot. A terminal whose shell has exited sends its
// last screen and then the exit: that is an attachment like any other, and ends at once.
func (s *TermStream) first() (ptyholder.Event, error) {
	ev, err := s.sub.Next()
	switch {
	case err != nil && ptyholder.CodeOf(err) == ptyholder.CodeNotFound:
		return ev, resource.NotFound()
	case err != nil && ptyholder.CodeOf(err) == ptyholder.CodeExhausted:
		return ev, resource.Errorf(resource.ErrUnavailable, "terminal attachment refused", attachLimitMsg)
	case err != nil:
		return ev, resource.Errorf(resource.ErrUnavailable, "terminal service is unavailable", err.Error())
	case ev.Kind != ptyholder.EventSnapshot:
		return ev, resource.NotFound()
	}
	return ev, nil
}

func (s *TermStream) run(first ptyholder.Event) {
	defer s.finish()
	ev := first
	for {
		switch ev.Kind {
		case ptyholder.EventSnapshot:
			if !s.snapshot(ev) {
				return
			}
		case ptyholder.EventOutput:
			if !s.output(ev.Data) {
				return
			}
		case ptyholder.EventSize:
			if !s.sized(ev.Cols, ev.Rows) {
				return
			}
		case ptyholder.EventExit:
			code := -1
			if ev.ExitCode != nil {
				code = *ev.ExitCode
			}
			fin := map[string]any{"exit_code": code}
			if ev.Signal != "" {
				fin["signal"] = ev.Signal
			}
			b, _ := json.Marshal(fin)
			s.mu.Lock()
			s.exit = b
			s.mu.Unlock()
			s.m.kickReconcile()
			return
		}
		var err error
		if ev, err = s.sub.Next(); err != nil {
			if !s.closed() {
				// The holder ended the subscription, or is gone with its terminals.
				s.m.kickReconcile()
			}
			return
		}
	}
}

func (s *TermStream) closed() bool {
	select {
	case <-s.done:
		return true
	default:
		return false
	}
}

// push hands one DAT to the connection, waiting while it has not taken the ones before.
func (s *TermStream) push(p []byte) bool {
	select {
	case s.out <- p:
		return true
	case <-s.done:
		return false
	}
}

// A view is told the terminal's size before the snapshot drawn for it; a typist's frame has
// the size it asked for and is told none.
func (s *TermStream) sized(cols, rows uint16) bool {
	s.mu.Lock()
	same := s.cols == cols && s.rows == rows
	s.cols, s.rows = cols, rows
	s.mu.Unlock()
	if same || !s.view {
		return true
	}
	return s.push(wire.EncodeSize(cols, rows))
}

func (s *TermStream) snapshot(ev ptyholder.Event) bool {
	if !s.sized(ev.Cols, ev.Rows) || !s.push(wire.EncodeSnapshot(wire.Snapshot{Op: wire.SnapshotBegin})) {
		return false
	}
	for text := ev.Data; len(text) > 0; {
		n := min(len(text), wire.MaxSnapshotChunk-wire.SnapshotHead)
		if !s.push(wire.EncodeSnapshot(wire.Snapshot{Op: wire.SnapshotChunk, Text: text[:n]})) {
			return false
		}
		text = text[n:]
	}
	return s.push(wire.EncodeSnapshot(wire.Snapshot{Op: wire.SnapshotEnd}))
}

func (s *TermStream) output(p []byte) bool {
	for len(p) > 0 {
		n := min(len(p), maxOutput)
		d := make([]byte, 1+n)
		d[0] = tagStdout
		copy(d[1:], p[:n])
		if !s.push(d) {
			return false
		}
		p = p[n:]
	}
	return true
}

func (s *TermStream) finish() {
	_ = s.sub.Close()
	close(s.out)
	s.once.Do(func() { close(s.done) })
	s.mu.Lock()
	release := s.release
	s.release = nil
	s.mu.Unlock()
	if release != nil {
		release()
	}
}

// NextDAT is the next DAT payload for the connection, tag first; io.EOF when the attachment
// has ended. What was made before a Close and not yet taken is not handed on.
func (s *TermStream) NextDAT() ([]byte, error) {
	select {
	case <-s.done:
		// The shell's exit closes done after its last DATs were queued: those are still owed.
		select {
		case p, ok := <-s.out:
			if ok && s.Exit() != nil {
				return p, nil
			}
		default:
		}
		return nil, io.EOF
	case p, ok := <-s.out:
		if !ok {
			return nil, io.EOF
		}
		return p, nil
	}
}

// Size is the terminal's own size, as the holder last said it.
func (s *TermStream) Size() (cols, rows uint16) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cols, s.rows
}

func (s *TermStream) View() bool { return s.view }

// Write is input, as typed. On a view attachment there is nothing to send it with.
func (s *TermStream) Write(p []byte) (int, error) {
	if s.closed() {
		return 0, io.ErrClosedPipe
	}
	if s.typ == nil {
		return len(p), nil
	}
	if err := s.typ.Input(p); err != nil {
		return 0, io.ErrClosedPipe
	}
	return len(p), nil
}

// Resize asks the holder for a size and assumes nothing: the size that holds comes back as an
// event.
func (s *TermStream) Resize(cols, rows uint16) {
	if s.typ == nil || s.closed() || cols < 2 || cols > 1000 || rows < 2 || rows > 1000 {
		return
	}
	_ = s.typ.Resize(cols, rows)
}

// Close ends the attachment and nothing else: the terminal and its shell stay.
func (s *TermStream) Close() error {
	s.once.Do(func() { close(s.done) })
	return s.sub.Close()
}

func (s *TermStream) Done() <-chan struct{} { return s.done }

// Exit is the stream's last word when the shell has exited, nil when the attachment ended
// for any other reason.
func (s *TermStream) Exit() []byte {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.exit
}
