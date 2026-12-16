// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

// Frames of the screen (the row stream), for a terminal stream whose SYN asks for them: the
// output a stream would carry is written to the engine's own screen package instead, and a
// frame of it sent after each write, in pieces, as the engine sends them. The fake keeps every
// frame building on the one before; it reads no acks.

import (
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
}

// openFrames makes a stream's screen; false when none could be made.
func (s *session) openFrames(id uint32, cols, rows int) bool {
	if cols <= 0 || rows <= 0 {
		cols, rows = frameCols, frameRows
	}
	sc, err := framePool().New(uint16(cols), uint16(rows))
	if err != nil {
		return false
	}
	frameMu.Lock()
	if frameScreens[s] == nil {
		frameScreens[s] = map[uint32]*frameScreen{}
	}
	frameScreens[s][id] = &frameScreen{s: sc}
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
	s.framesSend(id, f)
	return true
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

func (s *session) framesSend(id uint32, f *frameScreen) {
	fr, seq, err := f.s.Frame(f.epoch, f.seq)
	if err != nil || fr == nil {
		return
	}
	if epoch, _, _, _, _, ok := screen.FrameHead(fr); ok {
		f.epoch = epoch
	}
	f.seq = seq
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
