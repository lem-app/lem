// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

// Frames of the screen (the row stream), for a terminal stream whose SYN asks for them: the
// output a stream would carry is written to the engine's own screen package instead, and a
// frame of it sent after each write, in pieces, as the engine sends them. Every frame builds on
// the one before. As the engine, the fake sends no more while framesWindow frames are on their
// way unacked: what is written meanwhile goes in the next frame, once an ack comes.

import (
	"encoding/binary"
	"fmt"
	"sync"

	"github.com/lem-app/lem/internal/engine/resources/screen"
	"github.com/lem-app/lem/internal/protocol/wire"
)

var (
	framePool     = sync.OnceValue(func() *screen.Pool { return screen.NewPool(screen.Limits{}) })
	frameMu       sync.Mutex
	frameScreens  = map[*session]map[uint32]*frameScreen{}
	frameCols     = 80
	frameRows     = 24
	framePieceMax = wire.MaxSnapshotChunk - wire.FramesHead
)

type frameScreen struct {
	mu         sync.Mutex
	s          *screen.Screen
	epoch, seq uint64
	owner      *session
	// Frames sent and not acked, and whether a frame waits for room.
	flight []uint64
	due    bool
	// A view's: the engine acks a view's frames as it sends them.
	view bool
}

// Frames on their way at most: few, so a page that stops acking stops the frames soon.
const framesWindow = 4

// The screen a terminal's last stream of frames drew, for the next to go on with: an engine
// keeps one screen a terminal, whatever connection reads it.
var frameLast = map[string]*frameScreen{}

// openFrames makes a stream's screen, or, for a SYN that holds a frame of it (from), takes over
// the screen of the terminal's stream whose connection has closed; false when none could be
// made.
func (s *session) openFrames(id uint32, cols, rows int, from string) bool {
	if cols <= 0 || rows <= 0 {
		cols, rows = frameCols, frameRows
	}
	res := s.claims.Res
	frameMu.Lock()
	f := frameLast[res]
	frameMu.Unlock()
	if f != nil && (from == "" || fmt.Sprintf("%016x", f.epoch) != from) {
		f = nil
	}
	if f != nil {
		f.owner.mu.Lock()
		closed := f.owner.closed
		f.owner.mu.Unlock()
		if !closed {
			f = nil
		}
	}
	if f != nil {
		f.mu.Lock()
		_ = f.s.Resize(uint16(cols), uint16(rows))
		// A new stream starts from a whole frame.
		f.seq, f.owner, f.flight, f.due = 0, s, nil, false
		f.mu.Unlock()
	} else {
		sc, err := framePool().New(uint16(cols), uint16(rows))
		if err != nil {
			return false
		}
		f = &frameScreen{s: sc, owner: s}
	}
	frameMu.Lock()
	if frameScreens[s] == nil {
		frameScreens[s] = map[uint32]*frameScreen{}
	}
	frameScreens[s][id] = f
	frameLast[res] = f
	frameMu.Unlock()
	return true
}

func (s *session) frames(id uint32) *frameScreen {
	frameMu.Lock()
	defer frameMu.Unlock()
	return frameScreens[s][id]
}

// framesWrite takes output for a stream of frames; false when the stream is not one.
func (s *session) framesWrite(id uint32, text string) bool {
	f := s.frames(id)
	if f == nil {
		return false
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.s.Write([]byte(text))
	// A program's copies and the bell, ahead of the frame that shows the output they came in.
	// The fake sends a copy to every frame that asked for frames: what reaches the clipboard
	// is term.js's to decide, as it is for output.
	e := f.s.Effects()
	for _, c := range e.Clipboard {
		// An empty copy is one too long to take: only the fact goes.
		if len(c) == 0 {
			s.send(id, 0, wire.EncodeFramesCopyTooLong())
			continue
		}
		for off := 0; off < len(c) || off == 0; off += framePieceMax {
			end := min(off+framePieceMax, len(c))
			s.send(id, 0, wire.EncodeFramesCopy(end == len(c), c[off:end]))
		}
	}
	if e.Bells > 0 {
		s.send(id, 0, []byte{wire.TagFramesBell})
	}
	// The screen's answers to the program's queries go to the program as the engine types
	// them: logged as its input, one answer an entry, as the byte stream's come from xterm.js.
	for _, r := range splitReplies(e.Reply) {
		logbook.add("stdin", map[string]any{"machine": s.c.m.id, "terminal": s.claims.Res, "by": "engine", "data": r})
	}
	s.framesSend(id, f)
	return true
}

// splitReplies cuts the screen's answers at each escape that begins one: an escape followed by
// a backslash ends a string instead.
func splitReplies(b []byte) []string {
	var out []string
	start := 0
	for i := 1; i < len(b); i++ {
		if b[i] == 0x1b && (i+1 >= len(b) || b[i+1] != '\\') {
			out = append(out, string(b[start:i]))
			start = i
		}
	}
	if start < len(b) {
		out = append(out, string(b[start:]))
	}
	return out
}

func (s *session) framesResize(id uint32, cols, rows int) bool {
	f := s.frames(id)
	if f == nil {
		return false
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if cols > 0 && rows > 0 {
		_ = f.s.Resize(uint16(cols), uint16(rows))
	}
	s.framesSend(id, f)
	return true
}

// framesAck takes a frame's ack (its DAT, tag first); false when the stream is not one of
// frames. A whole frame asked for is the next one sent.
func (s *session) framesAck(id uint32, p []byte) bool {
	f := s.frames(id)
	if f == nil {
		return false
	}
	if len(p) != wire.FramesAckLen {
		return true
	}
	seq := binary.LittleEndian.Uint64(p[1:9])
	f.mu.Lock()
	defer f.mu.Unlock()
	keep := f.flight[:0]
	for _, q := range f.flight {
		if q > seq {
			keep = append(keep, q)
		}
	}
	f.flight = keep
	if p[11]&wire.FramesAckWhole != 0 {
		f.seq = 0
		f.due = true
	}
	if f.due && len(f.flight) < framesWindow {
		f.due = false
		s.framesSend(id, f)
	}
	return true
}

func (s *session) framesSend(id uint32, f *frameScreen) {
	if !f.view && len(f.flight) >= framesWindow {
		f.due = true
		return
	}
	fr, seq, err := f.s.Frame(f.epoch, f.seq)
	if err != nil || fr == nil {
		return
	}
	if epoch, _, _, _, _, ok := screen.FrameHead(fr); ok {
		f.epoch = epoch
	}
	f.seq = seq
	if !f.view {
		f.flight = append(f.flight, seq)
	}
	logbook.add("frames", map[string]any{"machine": s.c.m.id, "terminal": s.claims.Res, "seq": seq, "bytes": len(fr)})
	for off := 0; off < len(fr) || off == 0; off += framePieceMax {
		end := min(off+framePieceMax, len(fr))
		s.send(id, 0, wire.EncodeFramesPiece(end == len(fr), fr[off:end]))
	}
}

// framesHistory answers a page of history asked on a stream of frames, from its screen; false
// when the stream is not one. Find is not answered by the fake.
func (s *session) framesHistory(id uint32, payload []byte) bool {
	f := s.frames(id)
	if f == nil {
		return false
	}
	a, err := screen.DecodeAsk(payload[1:])
	if err != nil {
		return true
	}
	logbook.add("history", map[string]any{"machine": s.c.m.id, "terminal": s.claims.Res,
		"frames": true, "kind": int(a.Kind), "id": a.ID, "from": a.From, "count": a.Count})
	// histlate and histbad, on a stream of frames: the next page's answer is held until the
	// one after it is answered, or is bytes no reader takes.
	s.mu.Lock()
	st := s.streams[id]
	s.mu.Unlock()
	if st != nil && a.Kind == screen.AskPage {
		histMu.Lock()
		h := histOf(st)
		late, bad, held := h.late, h.bad, h.heldFrames
		h.late, h.bad, h.heldFrames = false, false, nil
		histMu.Unlock()
		if bad {
			s.send(id, 0, append([]byte{wire.TagHistory, 1}, "\x01\x01malformed-answer"...))
			return true
		}
		if late {
			ans, err := f.s.Page(a)
			if err == nil {
				histMu.Lock()
				h.heldFrames = &ans
				histMu.Unlock()
			}
			return true
		}
		if held != nil {
			defer s.sendAnswer(id, *held)
		}
	}
	if a.Kind == screen.AskFind {
		// The whole find at once, newest first, in answers of at most 512 hits.
		fd := f.s.NewFind(a.Needle)
		defer fd.Close()
		var hits []screen.Hit
		for {
			done, err := fd.Step()
			if err != nil {
				return true
			}
			hits = append(hits, fd.Take()...)
			if done || len(hits) >= 1000 {
				break
			}
		}
		hits = hits[:min(len(hits), 1000)]
		span, _ := f.s.Page(screen.Ask{Kind: screen.AskPage, Layout: fd.Layout(), Count: 1})
		for first := true; first || len(hits) > 0; first = false {
			n := min(len(hits), 512)
			ans := screen.Answer{Kind: screen.AskFind, ID: a.ID, Screen: span.Screen, Layout: fd.Layout(), Oldest: span.Oldest, Newest: span.Newest, More: n < len(hits), Hits: hits[:n]}
			s.sendAnswer(id, ans)
			hits = hits[n:]
		}
		return true
	}
	if a.Kind != screen.AskPage {
		return true
	}
	ans, err := f.s.Page(a)
	if err != nil {
		return true
	}
	s.sendAnswer(id, ans)
	return true
}

func (s *session) sendAnswer(id uint32, ans screen.Answer) {
	b := screen.EncodeAnswer(ans)
	for off := 0; off < len(b) || off == 0; off += framePieceMax {
		end := min(off+framePieceMax, len(b))
		last := byte(0)
		if end == len(b) {
			last = 1
		}
		s.send(id, 0, append([]byte{wire.TagHistory, last}, b[off:end]...))
	}
}

// framesLast sends the frame that waits for room, if one does, as the engine sends a stream's
// last frame before its end.
func (s *session) framesLast(id uint32) {
	f := s.frames(id)
	if f == nil {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.due {
		f.due, f.flight = false, nil
		s.framesSend(id, f)
	}
}
