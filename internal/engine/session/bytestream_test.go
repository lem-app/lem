// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package session

import (
	"bytes"
	"testing"

	"github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/engine/streamtype"
)

type byteHandler struct{ testHandler }

func (*byteHandler) IsByteStream() {}

func onlyStream(s *Session, id uint32) *streamState {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.streams[id]
}

func dat(s *Session, p []byte) { s.HandleMessage(protocol.BuildFrame(1, protocol.FlagDAT, p)) }

// The service's handler has stopped reading, as one whose socket is full has.
func TestAByteStreamHoldsAWholeWindowInPiecesOfAnySize(t *testing.T) {
	for name, size := range map[string]int{"one byte": 1, "a packet": 1448, "just over half of a frame": protocol.MaxChunkSize/2 + 1, "a frame": protocol.MaxChunkSize} {
		t.Run(name, func(t *testing.T) {
			reads, over := make(chan struct{}), make(chan struct{})
			var got []byte
			h := &byteHandler{testHandler{
				onDAT: func(_ streamtype.Stream, p []byte) error {
					<-reads
					if len(p) > protocol.MaxChunkSize {
						t.Errorf("%d bytes at once", len(p))
					}
					got = append(got, p...)
					return nil
				},
				onFIN: func(streamtype.Stream, []byte) error { close(over); return nil },
			}}
			s, sent := newFlowTestSession(t, 4, h)
			openTestStream(s, 1, false)
			all := make([]byte, protocol.InitialStreamWindow)
			for i := range all {
				all[i] = byte(i * 31)
			}
			for from := 0; from < len(all); from += size {
				dat(s, all[from:min(from+size, len(all))])
				dat(s, nil)
			}
			if resets := sent.controls(protocol.ControlStreamReset); len(resets) != 0 {
				t.Fatalf("reset with its window not passed: %v", resets)
			}
			if st := onlyStream(s, 1); st == nil {
				t.Fatal("the stream has ended")
			}
			s.HandleMessage(protocol.BuildFrame(1, protocol.FlagFIN, nil))
			close(reads)
			<-over
			if !bytes.Equal(got, all) {
				t.Errorf("%d bytes came, not those that were sent", len(got))
			}
			if n, held := s.budget.Held(); held != 0 {
				t.Errorf("%d streams still hold %d bytes", n, held)
			}
		})
	}
}

// A peer may send its whole window behind the SYN, before the handler has taken that.
func TestAWholeWindowBehindTheSYNIsTaken(t *testing.T) {
	const frames = protocol.InitialStreamWindow / protocol.MaxChunkSize
	start, came := make(chan struct{}), make(chan int, frames)
	s, sent := newFlowTestSession(t, 4, &testHandler{
		onSYN: func(streamtype.Stream, []byte, bool) error { <-start; return nil },
		onDAT: func(_ streamtype.Stream, p []byte) error { came <- len(p); return nil },
	})
	openTestStream(s, 1, false)
	for range frames {
		dat(s, make([]byte, protocol.MaxChunkSize))
	}
	if onlyStream(s, 1) == nil {
		t.Fatal("reset with its window not passed")
	}
	close(start)
	for range frames {
		<-came
	}
	if resets := sent.controls(protocol.ControlStreamReset); len(resets) != 0 {
		t.Errorf("reset with its window not passed: %v", resets)
	}
}

// Pieces that join count as those that do not, against the window and in what the stream gives back at its end.
func TestAByteStreamPastItsWindowIsReset(t *testing.T) {
	for name, size := range map[string]int{"pieces that join": 1024, "whole frames": protocol.MaxChunkSize} {
		t.Run(name, func(t *testing.T) {
			stuck := make(chan struct{})
			defer close(stuck)
			h := &byteHandler{testHandler{onDAT: func(streamtype.Stream, []byte) error { <-stuck; return nil }}}
			s, sent := newFlowTestSession(t, 4, h)
			openTestStream(s, 1, false)
			for range protocol.InitialStreamWindow / size {
				dat(s, make([]byte, size))
			}
			if resets := sent.controls(protocol.ControlStreamReset); len(resets) != 0 {
				t.Fatalf("reset with its window not passed: %v", resets)
			}
			dat(s, []byte("x"))
			waitFor(t, func() bool { return len(sent.controls(protocol.ControlStreamReset)) == 1 })
			if r := sent.controls(protocol.ControlStreamReset)[0]; r["code"] != "flow_control_violation" {
				t.Errorf("reset for something else: %v", r)
			}
			waitFor(t, func() bool { _, held := s.budget.Held(); return held == 0 })
		})
	}
}

// Where a frame ends says something to every other handler.
func TestTheFramesOfOtherStreamsAreNotJoined(t *testing.T) {
	const frames = 5
	reads, got := make(chan struct{}), make(chan string, frames)
	s, _ := newFlowTestSession(t, 4, &testHandler{onDAT: func(_ streamtype.Stream, p []byte) error { <-reads; got <- string(p); return nil }})
	openTestStream(s, 1, false)
	for range frames {
		dat(s, []byte("a"))
	}
	close(reads)
	for range frames {
		if p := <-got; p != "a" {
			t.Fatalf("%q", p)
		}
	}
}
