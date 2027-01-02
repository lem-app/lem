// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package dial

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/bytestream"
	swsp "github.com/lem-app/lem/internal/engine/protocol"
	engine "github.com/lem-app/lem/internal/engine/session"
)

// half is a session whose other half is the test.
type half struct {
	t *testing.T
	s *session

	mu   sync.Mutex
	sent []swsp.Frame

	// Bytes nobody acknowledged, where hoards is set, and a word for each time a writer finds too many.
	hoards bool
	held   uint64
	most   uint64
	full   chan struct{}
	low    func()
}

func newHalf(t *testing.T, relayed bool) *half {
	h := &half{t: t, full: make(chan struct{}, 1)}
	h.s = newSession(h, func() bool { return relayed }, &fakeClock{}, func() {})
	return h
}

func (h *half) Send(b []byte) error {
	f, err := swsp.ParseFrame(b)
	if err != nil {
		h.t.Error(err)
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	h.sent = append(h.sent, f)
	if h.hoards {
		h.held += uint64(len(b))
		h.most = max(h.most, h.held)
	}
	return nil
}

func (h *half) BufferedAmount() uint64 {
	// So that another writer looks before this one sends, if it may.
	defer runtime.Gosched()
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.held > bytestream.MaxBufferedAmount {
		select {
		case h.full <- struct{}{}:
		default:
		}
	}
	return h.held
}

func (h *half) SetBufferedAmountLowThreshold(uint64) {}
func (h *half) OnBufferedAmountLow(f func())         { h.low = f }

func (h *half) acknowledges() {
	h.mu.Lock()
	h.held = 0
	h.mu.Unlock()
	h.low()
}

func (h *half) until(what string, is func() bool) {
	h.t.Helper()
	for end := time.Now().Add(waitLong); !is(); runtime.Gosched() {
		if time.Now().After(end) {
			h.t.Fatalf("timed out waiting for %s", what)
		}
	}
}

func (h *half) take() []swsp.Frame {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := h.sent
	h.sent = nil
	return out
}

func (h *half) comes(id uint32, flags uint16, payload []byte) {
	h.s.handle(swsp.Frame{StreamID: id, Flags: flags, Payload: payload})
}

func (h *half) says(m any) {
	b, _ := json.Marshal(m)
	h.comes(0, swsp.FlagSYN|swsp.FlagFIN, b)
}

func (h *half) open() *Stream {
	h.t.Helper()
	type opened struct {
		st  *Stream
		err error
	}
	done := make(chan opened, 1)
	h.s.mu.Lock()
	id := h.s.last + 1
	h.s.mu.Unlock()
	go func() {
		st, err := h.s.open(context.Background(), []byte("syn"))
		done <- opened{st, err}
	}()
	h.until("the stream", func() bool { return h.s.stream(id) != nil })
	h.comes(id, swsp.FlagSYN, []byte("{}"))
	o := soon(h.t, "the stream", done)
	if o.err != nil {
		h.t.Fatal(o.err)
	}
	h.take()
	return o.st
}

func (h *half) resetWith() string {
	for _, f := range h.take() {
		var r swsp.StreamReset
		if f.StreamID == 0 && json.Unmarshal(f.Payload, &r) == nil && r.Type == swsp.ControlStreamReset {
			return r.Code
		}
	}
	return ""
}

func TestAStreamTakesNoMoreThanItsProtocolLetsCome(t *testing.T) {
	chunk := make([]byte, swsp.MaxChunkSize)
	for name, c := range map[string]struct {
		breaks func(h *half, id uint32)
		code   string
	}{
		"more than the window": {func(h *half, id uint32) {
			for range swsp.InitialStreamWindow/len(chunk) + 1 {
				h.comes(id, swsp.FlagDAT, chunk)
			}
		}, "flow_control_violation"},
		"bytes after the end": {func(h *half, id uint32) {
			h.comes(id, swsp.FlagFIN, nil)
			h.comes(id, swsp.FlagDAT, chunk)
		}, "protocol_error"},
		"a second answer":   {func(h *half, id uint32) { h.comes(id, swsp.FlagSYN, []byte("{}")) }, "protocol_error"},
		"a part of a frame": {func(h *half, id uint32) { h.comes(id, swsp.FlagMORE, chunk) }, "protocol_error"},
	} {
		h := newHalf(t, false)
		st := h.open()
		c.breaks(h, st.id)
		if got := h.resetWith(); got != c.code {
			t.Errorf("%s: reset with %q, want %q", name, got, c.code)
		}
		want := errProtocol
		if name == "bytes after the end" {
			want = io.EOF
		}
		limit := time.AfterFunc(waitLong, func() { _ = st.Close() })
		if _, err := st.Read(make([]byte, 1)); !errors.Is(err, want) {
			t.Errorf("%s: read %v", name, err)
		}
		limit.Stop()
	}
}

func TestAStreamIsOpenOnceItIsAnsweredAsAsked(t *testing.T) {
	for name, answer := range map[string]func(h *half, id uint32){
		"bytes first":    func(h *half, id uint32) { h.comes(id, swsp.FlagDAT, []byte("x")) },
		"another answer": func(h *half, id uint32) { h.comes(id, swsp.FlagSYN, []byte(`{"status":200}`)) },
		"a refusal": func(h *half, id uint32) {
			h.says(swsp.StreamReset{Type: swsp.ControlStreamReset, StreamID: id, Code: "not_found"})
		},
		"the end of all":  func(h *half, id uint32) { h.s.end(ErrEnded) },
		"nothing in time": nil,
	} {
		h := newHalf(t, false)
		ctx, stop := context.WithCancel(context.Background())
		done := make(chan error, 1)
		go func() { _, err := h.s.open(ctx, nil); done <- err }()
		h.until("the stream", func() bool { return h.s.stream(1) != nil })
		if answer != nil {
			answer(h, 1)
		} else {
			stop()
		}
		err := soon(t, name, done)
		stop()
		var reset *ResetError
		switch name {
		case "a refusal":
			if !errors.As(err, &reset) || reset.Code != "not_found" {
				t.Errorf("%s: %v", name, err)
			}
		case "the end of all":
			if !errors.Is(err, ErrEnded) {
				t.Errorf("%s: %v", name, err)
			}
		case "nothing in time":
			got := ""
			h.until("the reset", func() bool { got = h.resetWith(); return got != "" })
			if !errors.Is(err, context.Canceled) || got != "cancelled" {
				t.Errorf("%s: %v, reset with %q", name, err, got)
			}
		default:
			if !errors.Is(err, errProtocol) {
				t.Errorf("%s: %v", name, err)
			}
		}
		if h.s.stream(1) != nil {
			t.Errorf("%s: the stream is still there", name)
		}
	}
}

func TestTheWindowIsRenewedOnceHalfIsRead(t *testing.T) {
	h := newHalf(t, false)
	st := h.open()
	half := swsp.InitialStreamWindow / 2
	for sent := 0; sent < swsp.InitialStreamWindow; sent += swsp.MaxChunkSize {
		h.comes(st.id, swsp.FlagDAT, make([]byte, swsp.MaxChunkSize))
	}
	read := func(n int) {
		t.Helper()
		for n > 0 {
			got, err := st.Read(make([]byte, n))
			if err != nil {
				t.Fatal(err)
			}
			n -= got
		}
	}
	read(half - 1)
	if got := h.take(); len(got) != 0 {
		t.Fatalf("renewed early: %+v", got)
	}
	read(1)
	var u swsp.WindowUpdate
	if got := h.take(); len(got) != 1 || json.Unmarshal(got[0].Payload, &u) != nil || u.StreamID != st.id || u.MaxBytes != uint64(half+swsp.InitialStreamWindow) {
		t.Errorf("%+v", u)
	}
}

// The other machine says it read far more than it was sent, so as to have this one hold all that comes.
func TestAWriterWaitsForWhatWasRead(t *testing.T) {
	h := newHalf(t, false)
	st := h.open()
	h.says(swsp.WindowUpdate{Type: swsp.ControlWindowUpdate, StreamID: st.id, MaxBytes: 1 << 50})
	wrote := make(chan error, 1)
	go func() { _, err := st.Write(make([]byte, 5*swsp.InitialStreamWindow)); wrote <- err }()
	sent := func() uint64 { st.mu.Lock(); defer st.mu.Unlock(); return st.sent }
	h.until("the first window", func() bool { return sent() >= swsp.InitialStreamWindow })
	h.says(swsp.WindowUpdate{Type: swsp.ControlWindowUpdate, StreamID: st.id, MaxBytes: 1 << 50})
	h.until("the second", func() bool { return sent() >= 2*swsp.InitialStreamWindow })
	st.mu.Lock()
	most := st.sendMax
	st.mu.Unlock()
	if most != 2*swsp.InitialStreamWindow {
		t.Errorf("may send %d", most)
	}
	_ = st.Close()
	if err := soon(t, "the end of the write", wrote); !errors.Is(err, net.ErrClosed) {
		t.Errorf("%v", err)
	}
	if got := h.resetWith(); got != "cancelled" {
		t.Errorf("reset with %q", got)
	}
}

func TestOverARelayBytesKeepItsPace(t *testing.T) {
	for _, relayed := range []bool{false, true} {
		h := newHalf(t, relayed)
		st := h.open()
		begun := time.Now()
		if _, err := st.Write(make([]byte, engine.RelayBurst)); err != nil {
			t.Fatal(err)
		}
		// As the last bytes left it: none of what came back since.
		if spent := h.s.pace.TokensAt(begun) <= engine.RelayBurst-swsp.MaxChunkSize; spent != relayed {
			t.Errorf("relayed %t: spent of the pace %t", relayed, spent)
		}
	}
}

// The other machine says it reads all, and acknowledges nothing: what is sent stays in this one's memory.
func TestAConnectionHoldsOneWindowThatIsNotAcknowledged(t *testing.T) {
	for name, end := range map[string]func(h *half, first, second *Stream, over func(i int, want error)){
		"it acknowledges": func(h *half, _, _ *Stream, over func(int, error)) {
			over(0, nil)
			over(1, nil)
		},
		"the streams end": func(_ *half, first, second *Stream, over func(int, error)) {
			_ = second.Close()
			over(1, net.ErrClosed)
			_ = first.Close()
			over(0, net.ErrClosed)
		},
		"the connection ends": func(h *half, _, _ *Stream, over func(int, error)) {
			h.s.end(ErrEnded)
			over(0, ErrEnded)
			over(1, ErrEnded)
		},
	} {
		h := newHalf(t, false)
		streams := [2]*Stream{h.open(), h.open()}
		h.hoards = true
		credit := func() {
			for _, st := range streams {
				h.says(swsp.WindowUpdate{Type: swsp.ControlWindowUpdate, StreamID: st.id, MaxBytes: 1 << 50})
			}
		}
		var wrote [2]chan error
		writes := func(i int) {
			wrote[i] = make(chan error, 1)
			go func() { _, err := streams[i].Write(make([]byte, 5*swsp.InitialStreamWindow)); wrote[i] <- err }()
		}
		writes(0)
		h.until("a writer that waits for room", func() bool {
			credit()
			if len(wrote[0]) == 1 {
				t.Fatalf("%s: all was written, and nothing acknowledged", name)
			}
			return len(h.full) == 1
		})
		writes(1)
		h.until("one that waits for its turn", func() bool {
			streams[1].mu.Lock()
			defer streams[1].mu.Unlock()
			return streams[1].sent > 0
		})
		end(h, streams[0], streams[1], func(i int, want error) {
			h.until(name+": the end of a write", func() bool {
				if want == nil {
					credit()
					h.acknowledges()
				}
				return len(wrote[i]) == 1
			})
			if err := <-wrote[i]; !errors.Is(err, want) {
				t.Errorf("%s: %v, want %v", name, err, want)
			}
		})
		if most := bytestream.MaxBufferedAmount + swsp.MaxChunkSize + 64; h.most > most {
			t.Errorf("%s: %d bytes were held, most %d", name, h.most, most)
		}
	}
}

func TestWhatCameWholeIsReadWholeAfterTheEndOfTheConnection(t *testing.T) {
	for _, whole := range []bool{true, false} {
		h := newHalf(t, false)
		st := h.open()
		h.comes(st.id, swsp.FlagDAT, []byte("an answer"))
		if whole {
			h.comes(st.id, swsp.FlagFIN, nil)
		}
		h.s.end(ErrEnded)
		got, err := io.ReadAll(st)
		if whole && (err != nil || string(got) != "an answer") || !whole && !errors.Is(err, ErrEnded) {
			t.Errorf("whole %t: %q, %v", whole, got, err)
		}
		_ = st.Close()
		if _, err := st.Read(make([]byte, 1)); err == nil || errors.Is(err, io.EOF) {
			t.Errorf("whole %t: read after its close: %v", whole, err)
		}
	}
}
