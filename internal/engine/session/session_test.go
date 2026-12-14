package session

import (
	"encoding/json"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/engine/streamtype"
)

// countingHandler is a minimal StreamHandler stub used to detect whether
// the session dispatched a SYN/DAT/FIN to a real handler. If any of these
// counters increments without the session being marked ready, the ready
// gate is broken.
type countingHandler struct {
	mu       sync.Mutex
	onSYN    int
	onDAT    int
	onFIN    int
	connects int
}

func (h *countingHandler) Type() string { return "http" }
func (h *countingHandler) OnConnect(_ string) error {
	h.mu.Lock()
	h.connects++
	h.mu.Unlock()
	return nil
}
func (h *countingHandler) OnSYN(_ streamtype.Stream, _ []byte, _ bool) error {
	h.mu.Lock()
	h.onSYN++
	h.mu.Unlock()
	return nil
}
func (h *countingHandler) OnDAT(_ streamtype.Stream, _ []byte) error {
	h.mu.Lock()
	h.onDAT++
	h.mu.Unlock()
	return nil
}
func (h *countingHandler) OnFIN(_ streamtype.Stream, _ []byte) error {
	h.mu.Lock()
	h.onFIN++
	h.mu.Unlock()
	return nil
}

// newTestSession constructs a Session without touching webrtc — the
// sendFrame field is replaced with a capturing function. handler is
// the type="http" stub; tests inspect it after sending frames.
func newTestSession(t *testing.T, handler streamtype.StreamHandler) (
	sess *Session,
	captured *atomic.Int64,
) {
	t.Helper()
	captured = &atomic.Int64{}
	sess = &Session{
		handlers: map[string]streamtype.StreamHandler{handler.Type(): handler},
		streams:  make(map[uint32]*streamState),
		done:     make(chan struct{}),
	}
	sess.sendFrame = func(streamID uint32, flags uint16, payload []byte) error {
		captured.Add(1)
		return nil
	}
	t.Cleanup(sess.Close)
	return sess, captured
}

func waitFor(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if condition() {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("condition was not met before timeout")
}

// A SYN on an application stream must not reach a handler before the stream-0 connect has set
// the handlers up: skipping stream 0 once reached the HTTP handler directly.
func TestSYNBeforeConnect_Rejected(t *testing.T) {
	h := &countingHandler{}
	sess, sent := newTestSession(t, h)

	// Skip connect entirely. Send a SYN on stream 1.
	syn := protocol.BuildFrame(1, protocol.FlagSYN, []byte(`{"type":"http"}`))
	sess.HandleMessage(syn)

	if h.onSYN != 0 {
		t.Errorf("handler.OnSYN called %d times before connect — gate is broken", h.onSYN)
	}
	waitFor(t, func() bool { return sent.Load() > 0 })

	// Belt-and-suspenders: a DAT on a stream never opened must also
	// be dropped silently. (handler-nil short-circuit already handles
	// it, but ready=false is the explicit gate.)
	dat := protocol.BuildFrame(1, protocol.FlagDAT, []byte("hello"))
	sess.HandleMessage(dat)
	if h.onDAT != 0 {
		t.Errorf("handler.OnDAT called %d times before connect", h.onDAT)
	}
}

// The engine has no PIN: a stream-0 auth message, before or after connect, is answered with
// nothing, readies nothing and opens no stream.
func TestAuthMessageIsIgnored(t *testing.T) {
	h := &countingHandler{}
	sess, _ := newTestSession(t, h)
	var mu sync.Mutex
	var types []string
	sess.sendFrame = func(streamID uint32, _ uint16, payload []byte) error {
		var m struct {
			Type string `json:"type"`
		}
		_ = json.Unmarshal(payload, &m)
		mu.Lock()
		types = append(types, m.Type)
		mu.Unlock()
		return nil
	}
	auth := protocol.BuildFrame(0, protocol.FlagSYN, []byte(`{"type":"auth","pin":"1234"}`))

	sess.HandleMessage(auth)
	sess.mu.Lock()
	ready := sess.ready
	sess.mu.Unlock()
	if ready || h.connects != 0 {
		t.Fatalf("auth before connect: ready %v, %d connects; want neither", ready, h.connects)
	}
	sess.HandleMessage(protocol.BuildFrame(1, protocol.FlagSYN, []byte(`{"type":"http"}`)))
	if h.onSYN != 0 {
		t.Fatalf("a SYN after auth alone reached the handler")
	}

	sess.HandleMessage(protocol.BuildFrame(0, protocol.FlagSYN,
		[]byte(`{"type":"connect","path":"/","version":3}`)))
	sess.HandleMessage(auth)
	if h.connects != 1 {
		t.Fatalf("auth after connect: %d connects, want 1", h.connects)
	}
	mu.Lock()
	defer mu.Unlock()
	readies := 0
	for _, ty := range types {
		switch ty {
		case "ready":
			readies++
		case "auth_required", "auth_result":
			t.Fatalf("the engine answered auth with %q", ty)
		}
	}
	if readies != 1 {
		t.Fatalf("%d ready messages, want 1: %v", readies, types)
	}
}

// TestSYNAfterAuth_Dispatched confirms the gate doesn't break the
// happy path: once ready=true, SYNs on application streams reach the
// handler normally.
func TestSYNAfterAuth_Dispatched(t *testing.T) {
	h := &countingHandler{}
	sess, _ := newTestSession(t, h)

	// Walk through the legitimate connect path on stream 0. Without
	// PIN, handleConnect sets ready=true and calls sendReady.
	connect := protocol.BuildFrame(0, protocol.FlagSYN,
		[]byte(`{"type":"connect","path":"/","version":3}`))
	sess.HandleMessage(connect)

	if h.connects != 1 {
		t.Errorf("handler.OnConnect calls = %d, want 1", h.connects)
	}

	// Now an application SYN should land.
	syn := protocol.BuildFrame(1, protocol.FlagSYN, []byte(`{"type":"http"}`))
	sess.HandleMessage(syn)

	waitFor(t, func() bool {
		h.mu.Lock()
		defer h.mu.Unlock()
		return h.onSYN == 1
	})
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.onSYN != 1 {
		t.Errorf("handler.OnSYN calls = %d, want 1 after ready=true", h.onSYN)
	}
}
