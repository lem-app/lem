// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"slices"
	"sync"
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

// framesAsk is what the browser asked: the versions of frames it reads, and the frame it
// holds, of the screen numbered epoch; 0 for none.
type framesAsk struct {
	versions    []int
	epoch, from uint64
}

// WithFrames is ctx for an attachment whose browser reads frames of the versions given, and
// holds frame from of the screen numbered epoch, 0 for none.
func WithFrames(ctx context.Context, versions []int, epoch, from uint64) context.Context {
	return context.WithValue(ctx, framesKey{}, framesAsk{versions: versions, epoch: epoch, from: from})
}

// framesSubscriber is a terminal service that sends frames.
type framesSubscriber interface {
	Frames(ctx context.Context) bool
	ViewRows(ctx context.Context, id string, guest bool, epoch, from uint64) (*ptyholder.View, error)
	TypeRows(ctx context.Context, id string, guest bool, epoch, from uint64) (*ptyholder.Typist, error)
}

// frames is an attachment's frames, under the reader's own.
type frames struct {
	on          bool
	version     int
	epoch, from uint64
	// The frame being passed on, and the last whose last piece was.
	head    bool
	pending uint64
	seq     uint64
	// A view's frames whose last pieces are handed on and not yet written: the engine
	// acks each once it is (ViewFrameWritten).
	vmu    sync.Mutex
	viewed []uint64
}

// ask turns frames on when the browser asked for them and the holder makes them.
func (f *frames) ask(ctx context.Context, m *Manager) {
	a, ok := ctx.Value(framesKey{}).(framesAsk)
	if !ok || !slices.Contains(a.versions, ptyholder.RowsVersion) {
		return
	}
	if fs, ok := m.terminals.(framesSubscriber); ok && fs.Frames(ctx) {
		f.on, f.version, f.epoch, f.from = true, ptyholder.RowsVersion, a.epoch, a.from
	}
}

// CarriesFrames says whether the attachment sends frames.
func (s *TermStream) CarriesFrames() bool { return s.fr.on }

// FramesVersion is the version of the frames it sends.
func (s *TermStream) FramesVersion() int { return s.fr.version }

// subscribeFrames is subscribe for an attachment of frames: its first event is the first
// piece of the first frame, whose head says the terminal's size.
func (s *TermStream) subscribeFrames(ctx context.Context, deadline time.Time) (ptyholder.Event, error) {
	fs := s.m.terminals.(framesSubscriber)
	var err error
	if s.view && !s.m.hooks.viewAsTypist {
		s.sub, err = fs.ViewRows(ctx, s.id, s.guest, s.fr.epoch, s.fr.from)
	} else if s.typ, err = fs.TypeRows(ctx, s.id, s.guest, s.fr.epoch, s.fr.from); err == nil {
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
		_, _, _, cols, rows, ok := screen.FrameHead(ev.Data)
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
		_, seq, _, cols, rows, ok := screen.FrameHead(ev.Data)
		if !ok {
			return false
		}
		f.pending, f.head = seq, true
		s.mu.Lock()
		s.cols, s.rows = uint16(cols), uint16(rows)
		s.mu.Unlock()
	}
	if ev.Last && s.view {
		// Before the piece is handed on: the connection may have written it, and said so,
		// before push returns. An ack missed then is never made up for, and the holder, which
		// waits for it, sends the view nothing more.
		f.vmu.Lock()
		f.viewed = append(f.viewed, f.pending)
		f.vmu.Unlock()
	}
	if !s.push(wire.EncodeFramesPiece(ev.Last, ev.Data)) {
		return false
	}
	if ev.Last {
		f.seq, f.head = f.pending, false
	}
	return true
}

// ViewFrameWritten acks the oldest frame of a view's that was handed on: the connection has
// written it, and has little left to send.
func (s *TermStream) ViewFrameWritten() {
	f := &s.fr
	f.vmu.Lock()
	if len(f.viewed) == 0 || !s.view {
		f.vmu.Unlock()
		return
	}
	seq := f.viewed[0]
	f.viewed = f.viewed[1:]
	f.vmu.Unlock()
	s.mu.Lock()
	sub := s.sub
	s.mu.Unlock()
	if sub != nil {
		_ = sub.Ack(seq, 0, false)
	}
}

// AckFrame passes the browser's ack of a frame to the holder.
// whole asks for a whole frame: the browser's rows are not the screen's.
func (s *TermStream) AckFrame(seq uint64, draw time.Duration, whole bool) {
	s.mu.Lock()
	sub := s.sub
	s.mu.Unlock()
	if s.fr.on && sub != nil && !s.view {
		_ = sub.Ack(seq, draw, whole)
	}
}

// FramesAsk passes a browser's ask of history or find (TagHistory on a stream of frames, the
// tag taken off) to the holder; the answer comes back in pieces on the same tag. One longer
// than wire.FramesAskMax is dropped.
func (s *TermStream) FramesAsk(body []byte) {
	if !s.fr.on || len(body)+1 > wire.FramesAskMax {
		return
	}
	s.mu.Lock()
	sub := s.sub
	s.mu.Unlock()
	if sub != nil {
		_ = sub.Ask(body)
	}
}

// answer passes a piece of an answer of history or find on; false when the attachment has
// ended.
func (s *TermStream) answer(ev ptyholder.Event) bool {
	p := make([]byte, 2, 2+len(ev.Data))
	p[0] = wire.TagHistory
	if ev.Last {
		p[1] = 1
	}
	return s.push(append(p, ev.Data...))
}

// bell passes a bell on, or drops it when the connection has DATs waiting: a bell is never
// queued.
func (s *TermStream) bell() {
	select {
	case s.out <- []byte{wire.TagFramesBell}:
	default:
	}
}

// copyFrames passes a program's copy on, on a stream of frames, in pieces of tag
// wire.TagFramesCopy: the text itself, which the frame puts on the clipboard as it does a
// copy that comes in the output, asking first where it asks. The rule for who gets one is
// copied's, before this.
func (s *TermStream) copyFrames(text []byte) bool {
	for {
		n := min(len(text), wire.MaxSnapshotChunk-wire.FramesHead)
		if !s.push(wire.EncodeFramesCopy(n == len(text), text[:n])) {
			return false
		}
		text = text[n:]
		if len(text) == 0 {
			return true
		}
	}
}
