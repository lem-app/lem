// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/screen"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// An attachment of frames: the holder sends frames of the screen, ready to draw (the row
// stream), and they are passed on to the browser as they come, a piece a DAT (wire.TagFrames),
// in place of snapshots and output. Only where the browser asked for them (WithFrames) and the
// holder says it makes them; otherwise the attachment is the snapshot stream as before.
//
// The holder paces the frames by the browser's acks: a typing frame acks each frame it drew
// (wire.TagFramesAck), and the ack goes to the holder. A view's stream passes the browser
// nothing but history, so a view's frames are acked here as each is handed to the connection:
// a view is paced by its link alone.

type framesKey struct{}

// WithFrames is ctx for an attachment whose browser takes frames, and holds frame from, 0 for
// none.
func WithFrames(ctx context.Context, from uint64) context.Context {
	return context.WithValue(ctx, framesKey{}, from)
}

// framesSubscriber is a terminal service that sends frames.
type framesSubscriber interface {
	Frames(ctx context.Context) bool
	ViewRows(ctx context.Context, id string, guest bool, from uint64) (*ptyholder.View, error)
	TypeRows(ctx context.Context, id string, guest bool, from uint64) (*ptyholder.Typist, error)
}

// frames is an attachment's frames, under the reader's own.
type frames struct {
	on   bool
	from uint64
	// The frame being passed on, and the last whose last piece was.
	head    bool
	pending uint64
	seq     uint64
}

// ask turns frames on when the browser asked for them and the holder makes them.
func (f *frames) ask(ctx context.Context, m *Manager) {
	from, ok := ctx.Value(framesKey{}).(uint64)
	if !ok {
		return
	}
	if fs, ok := m.terminals.(framesSubscriber); ok && fs.Frames(ctx) {
		f.on, f.from = true, from
	}
}

// CarriesFrames says whether the attachment sends frames.
func (s *TermStream) CarriesFrames() bool { return s.fr.on }

// subscribeFrames is subscribe for an attachment of frames: its first event is the first
// piece of the first frame, whose head says the terminal's size.
func (s *TermStream) subscribeFrames(ctx context.Context, deadline time.Time) (ptyholder.Event, error) {
	fs := s.m.terminals.(framesSubscriber)
	var err error
	if s.view && !s.m.hooks.viewAsTypist {
		s.sub, err = fs.ViewRows(ctx, s.id, s.guest, s.fr.from)
	} else if s.typ, err = fs.TypeRows(ctx, s.id, s.guest, s.fr.from); err == nil {
		s.sub = &s.typ.View
	}
	if err != nil {
		s.sub = nil
		return ptyholder.Event{}, refused(err)
	}
	_ = s.sub.SetReadDeadline(deadline)
	for {
		ev, err := s.sub.Next()
		switch {
		case err != nil && ptyholder.CodeOf(err) == ptyholder.CodeNotFound:
			return ev, resource.NotFound()
		case err != nil && ptyholder.CodeOf(err) == ptyholder.CodeExhausted:
			return ev, resource.Errorf(resource.ErrUnavailable, "terminal attachment refused", attachLimitMsg)
		case err != nil:
			return ev, resource.Errorf(resource.ErrUnavailable, "terminal service is unavailable", err.Error())
		case ev.Kind == ptyholder.EventSize:
			continue
		case ev.Kind != ptyholder.EventRows:
			return ev, resource.NotFound()
		}
		_, _, cols, rows, ok := screen.FrameHead(ev.Data)
		if !ok {
			return ev, resource.Errorf(resource.ErrUnavailable, "terminal service is unavailable", "a first frame that is not understood")
		}
		ev.Cols, ev.Rows = uint16(cols), uint16(rows)
		return ev, nil
	}
}

// frame passes a piece of a frame on; false when the attachment has ended.
func (s *TermStream) frame(ev ptyholder.Event) bool {
	f := &s.fr
	if !f.head {
		// A frame's first piece: its head is in it.
		seq, _, cols, rows, ok := screen.FrameHead(ev.Data)
		if !ok {
			return false
		}
		f.pending, f.head = seq, true
		s.mu.Lock()
		s.cols, s.rows = uint16(cols), uint16(rows)
		s.mu.Unlock()
	}
	if !s.push(wire.EncodeFramesPiece(ev.Last, ev.Data)) {
		return false
	}
	if ev.Last {
		f.seq, f.head = f.pending, false
		if s.view {
			_ = s.sub.Ack(f.seq, 0)
		}
	}
	return true
}

// AckFrame passes the browser's ack of a frame to the holder.
func (s *TermStream) AckFrame(seq uint64, draw time.Duration) {
	s.mu.Lock()
	sub := s.sub
	s.mu.Unlock()
	if s.fr.on && sub != nil && !s.view {
		_ = sub.Ack(seq, draw)
	}
}
