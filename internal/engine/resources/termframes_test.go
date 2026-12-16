// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/screen"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

type frameReader struct {
	mu     sync.Mutex
	v      screen.View
	other  int
	frames int
	err    error
}

func readFrames(t *testing.T, s *TermStream, ack bool) *frameReader {
	r := &frameReader{}
	go func() {
		var buf []byte
		for {
			p, err := s.NextDAT()
			if err != nil {
				return
			}
			if p[0] != wire.TagFrames {
				r.mu.Lock()
				if p[0] == tagStdout || p[0] == wire.TagSnapshot {
					r.other++
				}
				r.mu.Unlock()
				continue
			}
			buf = append(buf, p[wire.FramesHead:]...)
			if p[1] != 1 {
				continue
			}
			r.mu.Lock()
			err = r.v.Apply(buf)
			seq := r.v.Seq
			r.frames++
			if err != nil {
				r.err = err
			}
			r.mu.Unlock()
			buf = nil
			if ack && err == nil {
				s.AckFrame(seq, 16*time.Millisecond, false)
			}
			if s.view {
				// As the host does once the connection has written it.
				s.ViewFrameWritten()
			}
		}
	}()
	return r
}

func (r *frameReader) has(text string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, l := range r.v.Lines {
		var b strings.Builder
		for _, c := range l.Cells(r.v.Cols) {
			b.WriteString(c.Text)
		}
		if strings.Contains(b.String(), text) {
			return true
		}
	}
	return false
}

func (e *env) attachFrames(id string, mode provider.AttachMode) *TermStream {
	e.t.Helper()
	act := protocol.ActTerminalAttach
	s, err := e.m.openTerminal(WithFrames(context.Background(), []int{1}, 0, 0), e.lease(trm(id), act), trm(id), mode, 80, 24)
	if err != nil {
		e.t.Fatalf("attach %s: %v", id, err)
	}
	e.t.Cleanup(func() { _ = s.Close() })
	return s
}

// An attachment whose browser asks for frames is sent frames and neither a snapshot nor
// output: a typing one that acks them, and a view, whose frames the engine acks. One that
// does not ask is the snapshot stream as before.
func TestFramesAttachments(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("frames")
	ty := e.attachFrames(id, provider.AttachControl)
	if !ty.CarriesFrames() {
		t.Fatal("the typing attachment does not carry frames")
	}
	tr := readFrames(t, ty, true)
	vw := e.attachFrames(id, provider.AttachView)
	vr := readFrames(t, vw, false)
	plain := collect(e.attachAt(id, provider.AttachControl, 80, 24))
	_, _ = ty.Write([]byte("echo frames$((6*7))\r"))
	for name, r := range map[string]*frameReader{"typist": tr, "view": vr} {
		if !eventually(10*time.Second, func() bool { return r.has("frames42") }) {
			t.Fatalf("the %s's frames never showed the output", name)
		}
		r.mu.Lock()
		if r.err != nil || r.other != 0 {
			t.Errorf("the %s: %v, %d DATs of snapshots or output", name, r.err, r.other)
		}
		r.mu.Unlock()
	}
	if !eventually(10*time.Second, func() bool { return plain.has("frames42") }) {
		t.Fatal("the attachment that asked for no frames never showed the output")
	}
	plain.mu.Lock()
	for _, p := range plain.dats {
		if p[0] == wire.TagFrames {
			t.Error("an attachment that asked for no frames was sent one")
			break
		}
	}
	plain.mu.Unlock()
}

// History through the engine: an ask on a stream of frames goes to the holder, and its answer
// comes back on tag 6 in pieces, a view's as well.
func TestFramesHistoryThroughTheEngine(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("history")
	ty := e.attachFrames(id, provider.AttachControl)
	vw := e.attachFrames(id, provider.AttachView)
	var mu sync.Mutex
	got := map[*TermStream][]screen.Answer{}
	read := func(s *TermStream) {
		var buf []byte
		for {
			p, err := s.NextDAT()
			if err != nil {
				return
			}
			if p[0] == wire.TagFrames && s.view && p[1] == 1 {
				s.ViewFrameWritten()
			}
			if p[0] != wire.TagHistory {
				continue
			}
			buf = append(buf, p[2:]...)
			if p[1] != 1 {
				continue
			}
			a, err := screen.DecodeAnswer(buf)
			buf = nil
			if err != nil {
				t.Errorf("an answer refused: %v", err)
				return
			}
			mu.Lock()
			got[s] = append(got[s], a)
			mu.Unlock()
		}
	}
	go read(ty)
	go read(vw)
	_, _ = ty.Write([]byte("for i in $(seq 1 500); do echo engine history $i; done\r"))
	for _, s := range []*TermStream{ty, vw} {
		if !eventually(15*time.Second, func() bool {
			s.FramesAsk(screen.EncodeAsk(screen.Ask{Kind: screen.AskFind, ID: 9, Needle: "engine history 250"}))
			time.Sleep(200 * time.Millisecond)
			mu.Lock()
			defer mu.Unlock()
			for _, a := range got[s] {
				if a.ID == 9 && len(a.Hits) > 0 {
					return true
				}
			}
			return false
		}) {
			t.Fatalf("no hit for the view %v", s.view)
		}
	}
}
