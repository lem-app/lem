// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package session

import (
	"encoding/json"
	"fmt"
	"os"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/engine/streamtype"
)

// OnSYN holds its stream's goroutine until the stream is reset, as a stream
// whose upstream never finishes.
type stuckHandler struct {
	mu       sync.Mutex
	released map[uint32]chan struct{}
	syns     atomic.Int64
}

func newStuck() *stuckHandler { return &stuckHandler{released: map[uint32]chan struct{}{}} }

func (h *stuckHandler) ch(id uint32) chan struct{} {
	h.mu.Lock()
	defer h.mu.Unlock()
	c, ok := h.released[id]
	if !ok {
		c = make(chan struct{})
		h.released[id] = c
	}
	return c
}

func (h *stuckHandler) Type() string           { return "http" }
func (h *stuckHandler) OnConnect(string) error { return nil }
func (h *stuckHandler) OnSYN(s streamtype.Stream, _ []byte, _ bool) error {
	h.syns.Add(1)
	<-h.ch(s.ID())
	return nil
}
func (h *stuckHandler) OnDAT(streamtype.Stream, []byte) error { return nil }
func (h *stuckHandler) OnFIN(streamtype.Stream, []byte) error { return nil }
func (h *stuckHandler) OnReset(s streamtype.Stream, _, _ string) {
	c := h.ch(s.ID())
	h.mu.Lock() // a stream may be reset twice at once (its failure, the session's close)
	defer h.mu.Unlock()
	select {
	case <-c:
	default:
		close(c)
	}
}

func limitedSession(t *testing.T, h streamtype.StreamHandler, engine *Budget, admitted *atomic.Int64) (*Session, func() []protocol.StreamReset) {
	t.Helper()
	s, sent := newAdmitSession(t, func([]byte) (streamtype.StreamHandler, *Refusal) {
		admitted.Add(1)
		return h, nil
	})
	s.budget = NewBudget(MaxStreams, MaxQueuedBytes)
	s.Engine = engine
	return s, func() []protocol.StreamReset {
		var out []protocol.StreamReset
		for _, f := range sent() {
			var r protocol.StreamReset
			if f.stream == 0 && json.Unmarshal(f.payload, &r) == nil && r.Type == protocol.ControlStreamReset {
				out = append(out, r)
			}
		}
		return out
	}
}

func syn(s *Session, id uint32) {
	s.HandleMessage(protocol.BuildFrame(id, protocol.FlagSYN, []byte(`{"type":"http","resource":"app_x","method":"POST","pathname":"/echo"}`)))
}

func TestSixHundredStuckStreamsAreCapped(t *testing.T) {
	h := newStuck()
	var admitted atomic.Int64
	before := runtime.NumGoroutine()
	s, resets := limitedSession(t, h, nil, &admitted)
	for i := uint32(1); i <= 600; i++ {
		syn(s, i)
	}
	waitFor(t, func() bool { return len(resets()) == 600-MaxStreams && h.syns.Load() == MaxStreams })
	if n := admitted.Load(); n != MaxStreams {
		t.Fatalf("%d streams admitted, want %d", n, MaxStreams)
	}
	for _, r := range resets() {
		if r.Code != "busy" || r.Message != "busy" {
			t.Fatalf("an over-limit stream was reset %q %q", r.Code, r.Message)
		}
	}
	if g := runtime.NumGoroutine() - before; g > MaxStreams+40 {
		t.Fatalf("%d goroutines for 600 stuck streams", g)
	}
	reset, _ := json.Marshal(protocol.StreamReset{Type: protocol.ControlStreamReset, StreamID: 1, Code: "cancel", Message: "x"})
	s.HandleMessage(protocol.BuildFrame(0, protocol.FlagSYN, reset))
	waitFor(t, func() bool { n, _ := s.budget.Held(); return n == MaxStreams-1 })
	syn(s, 601)
	waitFor(t, func() bool { return admitted.Load() == MaxStreams+1 })
	s.Close()
	if n, b := s.budget.Held(); n != 0 || b != 0 {
		t.Fatalf("budget held after close: %d streams, %d bytes", n, b)
	}
}

func TestEngineStreamBudgetSpansSessions(t *testing.T) {
	engine := NewBudget(5, EngineMaxQueuedBytes)
	h := newStuck()
	var na, nb atomic.Int64
	a, _ := limitedSession(t, h, engine, &na)
	b, rb := limitedSession(t, h, engine, &nb)
	for i := uint32(1); i <= 4; i++ {
		syn(a, i)
	}
	waitFor(t, func() bool { return na.Load() == 4 })
	for i := uint32(1); i <= 4; i++ {
		syn(b, i)
	}
	waitFor(t, func() bool { return len(rb()) == 3 })
	if nb.Load() != 1 {
		t.Fatalf("session b admitted %d with the engine at its limit", nb.Load())
	}
	a.Close()
	waitFor(t, func() bool { n, _ := engine.Held(); return n == 1 })
	syn(b, 5)
	waitFor(t, func() bool { return nb.Load() == 2 })
	if n := EngineMaxStreams; n != 8*MaxStreams {
		t.Fatalf("EngineMaxStreams %d (want eight sessions' worth)", n)
	}
}

// A 1 MiB window times seventeen streams passes the session's 16 MiB.
func TestQueuedBytesAreBoundedPerSession(t *testing.T) {
	h := newStuck()
	var admitted atomic.Int64
	s, resets := limitedSession(t, h, nil, &admitted)
	chunk := make([]byte, protocol.MaxChunkSize)
	const streams = MaxQueuedBytes/protocol.InitialStreamWindow + 1
	for i := uint32(1); i <= streams; i++ {
		syn(s, i)
	}
	waitFor(t, func() bool { return h.syns.Load() == streams })
	for i := uint32(1); i <= streams; i++ {
		// A window less one frame: the stuck SYN still counts against it.
		for sent := len(chunk); sent < protocol.InitialStreamWindow; sent += len(chunk) {
			s.HandleMessage(protocol.BuildFrame(i, protocol.FlagDAT, chunk))
		}
	}
	waitFor(t, func() bool { return len(resets()) >= 1 })
	if _, b := s.budget.Held(); b > MaxQueuedBytes {
		t.Fatalf("the session holds %d queued bytes, over %d", b, MaxQueuedBytes)
	}
	r := resets()[0]
	if r.Code != "busy" || r.Message != "busy" || r.StreamID != streams {
		t.Fatalf("reset %+v, want stream %d busy", r, streams)
	}
	s.Close()
	time.Sleep(10 * time.Millisecond)
	if n, b := s.budget.Held(); n != 0 || b != 0 {
		t.Fatalf("budget held after close: %d streams, %d bytes", n, b)
	}
}

func fill(s *Session, streams []uint32) {
	chunk := make([]byte, protocol.MaxChunkSize)
	for _, id := range streams {
		for sent := len(chunk); sent < protocol.InitialStreamWindow; sent += len(chunk) {
			s.HandleMessage(protocol.BuildFrame(id, protocol.FlagDAT, chunk))
		}
	}
}

func ids(from, n uint32) []uint32 {
	out := make([]uint32, n)
	for i := range out {
		out[i] = from + uint32(i)
	}
	return out
}

// Wired as hostConn.newSession wires sessions: terminal sessions are outside
// the engine-wide app budget.
func TestAppsCannotStarveTerminals(t *testing.T) {
	for _, apps := range []int{1, 4} {
		engine := NewEngineBudget()
		trmBudget := NewResourceBudget()
		term := &countingHandler{}
		var nt atomic.Int64
		existing, termResets := limitedSession(t, term, nil, &nt)
		existing.Resource = trmBudget
		syn(existing, 1)
		waitFor(t, func() bool { term.mu.Lock(); defer term.mu.Unlock(); return term.onSYN == 1 })

		var held []*Session
		for a := 0; a < apps; a++ {
			app := NewResourceBudget()
			for tab := 0; tab < 4; tab++ {
				h := newStuck()
				var na atomic.Int64
				s, _ := limitedSession(t, h, engine, &na)
				s.Resource = app
				for _, id := range ids(1, 16) {
					syn(s, id)
				}
				waitFor(t, func() bool { return h.syns.Load() == 16 || na.Load() < 16 && na.Load() == h.syns.Load() })
				fill(s, ids(1, 16))
				held = append(held, s)
			}
			total := 0
			for _, s := range held[len(held)-4:] {
				_, b := s.budget.Held()
				total += b
			}
			if total > ResourceMaxQueuedBytes {
				t.Fatalf("one app's four tabs hold %d queued bytes, over %d", total, ResourceMaxQueuedBytes)
			}
		}
		for i := 0; i < 8; i++ {
			existing.HandleMessage(protocol.BuildFrame(1, protocol.FlagDAT, []byte("keystroke")))
		}
		waitFor(t, func() bool { term.mu.Lock(); defer term.mu.Unlock(); return term.onDAT == 8 })
		syn(existing, 3)
		waitFor(t, func() bool { term.mu.Lock(); defer term.mu.Unlock(); return term.onSYN == 2 })
		fresh, freshResets := limitedSession(t, term, nil, &nt)
		fresh.Resource = trmBudget
		syn(fresh, 1)
		waitFor(t, func() bool { term.mu.Lock(); defer term.mu.Unlock(); return term.onSYN == 3 })
		if r := append(termResets(), freshResets()...); len(r) != 0 {
			t.Fatalf("%d apps' tabs got a terminal stream reset: %+v", apps, r)
		}
		for _, s := range held {
			s.Close()
		}
		existing.Close()
		fresh.Close()
	}
}

func TestEngineBudgetRefusesOnlyNewStreams(t *testing.T) {
	engine := NewBudget(EngineMaxStreams, 1<<20)
	h := newStuck()
	var n atomic.Int64
	s, resets := limitedSession(t, h, engine, &n)
	syn(s, 1)
	syn(s, 3)
	waitFor(t, func() bool { return h.syns.Load() == 2 })
	fill(s, []uint32{1})
	waitFor(t, func() bool { _, b := engine.Held(); return b >= 1<<20-2*protocol.MaxChunkSize })
	fill(s, []uint32{3}) // over the engine's bytes, within its own window
	syn(s, 5)
	waitFor(t, func() bool { return len(resets()) == 1 })
	if r := resets()[0]; r.StreamID != 5 || r.Code != "busy" {
		t.Fatalf("reset %+v, want only the new stream 5 refused busy", r)
	}
}

type finHandler struct{ syns atomic.Int64 }

func (h *finHandler) Type() string           { return "http" }
func (h *finHandler) OnConnect(string) error { return nil }
func (h *finHandler) OnSYN(s streamtype.Stream, _ []byte, _ bool) error {
	h.syns.Add(1)
	return s.WriteFIN(nil)
}
func (h *finHandler) OnDAT(streamtype.Stream, []byte) error { return nil }
func (h *finHandler) OnFIN(streamtype.Stream, []byte) error { return nil }

// 300 streams, more than ResourceMaxStreams.
func TestResourceSlotsAreReleased(t *testing.T) {
	h := &finHandler{}
	var n atomic.Int64
	s, resets := limitedSession(t, h, NewEngineBudget(), &n)
	res := NewResourceBudget()
	s.Resource = res
	for i := uint32(0); i < 300; i++ {
		id := 2*i + 1
		s.HandleMessage(protocol.BuildFrame(id, protocol.FlagSYN|protocol.FlagFIN, []byte(`{"type":"http","resource":"app_x","method":"GET","pathname":"/"}`)))
		waitFor(t, func() bool { held, _ := res.Held(); return h.syns.Load() == int64(i+1) && held == 0 })
	}
	if len(resets()) != 0 || h.syns.Load() != 300 {
		t.Fatalf("%d of 300 finished streams served, resets %+v", h.syns.Load(), resets())
	}
}

// 32 apps open all their 16 streams first (under the soft 64 MiB), then fill
// them: the hard ceiling holds, with a floor per stream.
func TestEngineHardCeilingWithAFloorPerStream(t *testing.T) {
	engine := NewEngineBudget()
	var sessions []*Session
	var allResets []func() []protocol.StreamReset
	for a := 0; a < 32; a++ {
		h := newStuck()
		var n atomic.Int64
		s, resets := limitedSession(t, h, engine, &n)
		s.Resource = NewResourceBudget()
		for _, id := range ids(1, 16) {
			syn(s, id)
		}
		waitFor(t, func() bool { return h.syns.Load() == 16 })
		sessions = append(sessions, s)
		allResets = append(allResets, resets)
	}
	if n, _ := engine.Held(); n != 512 {
		t.Fatalf("precondition: %d app streams admitted, want 512", n)
	}
	for _, s := range sessions[:31] {
		fill(s, ids(1, 16))
	}
	chunk := make([]byte, protocol.MaxChunkSize)
	last := sessions[31]
	for _, id := range ids(1, 16) {
		// Up to the floor (less the stuck SYN's bytes): accepted.
		last.HandleMessage(protocol.BuildFrame(id, protocol.FlagDAT, chunk))
	}
	if _, b := engine.Held(); b > EngineHardQueuedBytes+EngineMaxStreams*StreamFloorBytes {
		t.Fatalf("app input holds %d bytes, over %d", b, EngineHardQueuedBytes+EngineMaxStreams*StreamFloorBytes)
	}
	if r := allResets[31](); len(r) != 0 {
		t.Fatalf("an admitted stream was refused its floor: %+v", r)
	}
	busy := 0
	for _, r := range allResets[:31] {
		for _, x := range r() {
			if x.Code != "busy" {
				t.Fatalf("reset %+v", x)
			}
			busy++
		}
	}
	if busy == 0 {
		t.Fatal("precondition: no stream reached the ceiling")
	}
	last.HandleMessage(protocol.BuildFrame(1, protocol.FlagDAT, chunk))
	last.HandleMessage(protocol.BuildFrame(1, protocol.FlagDAT, chunk))
	waitFor(t, func() bool { return len(allResets[31]()) == 1 })
	for _, s := range sessions {
		s.Close()
	}
}

// The browser keeps a page's fetches under the cap it is told of, and queues the rest: told a
// larger one, it would be reset busy again.
func TestBrowserKnowsTheSessionCap(t *testing.T) {
	b, err := os.ReadFile("../../control/web/connection.js")
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range []string{
		fmt.Sprintf("export const SESSION_MAX_STREAMS = %d;", MaxStreams),
		"if (code === '" + BusyCode + "' && ",
	} {
		if !strings.Contains(string(b), line) {
			t.Errorf("connection.js no longer has: %s", line)
		}
	}
}
