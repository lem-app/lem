package session

import (
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/auth"
	"github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/engine/streamtype"
)

// If a counter moves while the session is not ready, the auth gate is broken.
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

func newTestSession(t *testing.T, pin string, handler streamtype.StreamHandler) (
	sess *Session,
	captured *atomic.Int64,
) {
	t.Helper()
	captured = &atomic.Int64{}
	sess = &Session{
		PIN:      auth.New(pin),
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

// A non-zero-stream SYN must not reach the handler before the stream-0
// connect+auth handshake: skipping stream 0 once reached the HTTP handler
// with no PIN.
func TestSYNBeforeAuth_Rejected(t *testing.T) {
	h := &countingHandler{}
	sess, sent := newTestSession(t, "1234", h)

	syn := protocol.BuildFrame(1, protocol.FlagSYN, []byte(`{"type":"http"}`))
	sess.HandleMessage(syn)

	if h.onSYN != 0 {
		t.Errorf("handler.OnSYN called %d times before auth — gate is broken", h.onSYN)
	}
	waitFor(t, func() bool { return sent.Load() > 0 })

	// A DAT on a stream never opened must be dropped too; ready=false is the
	// explicit gate, not the nil-handler short-circuit.
	dat := protocol.BuildFrame(1, protocol.FlagDAT, []byte("hello"))
	sess.HandleMessage(dat)
	if h.onDAT != 0 {
		t.Errorf("handler.OnDAT called %d times before auth", h.onDAT)
	}
}

// Replays the published PIN-bypass PoC frame for frame: connect runs (it
// pins the proxy target), the auth challenge is never answered, and an HTTP
// SYN rides stream 1. Only the ready gate stands between it and the handler.
func TestPoCExactSequence_Rejected(t *testing.T) {
	h := &countingHandler{}
	sess, _ := newTestSession(t, "1234", h) // PIN is set

	// The PoC's stream-0 connect.
	connect := protocol.BuildFrame(0, protocol.FlagSYN,
		[]byte(`{"type":"connect","path":"/","version":3}`))
	sess.HandleMessage(connect)

	// OnConnect dials and probes the target, so running it before auth would let
	// a code-holder without the PIN make the listener connect to any host:port
	// and tell open from closed by the control frame that comes back.
	if h.connects != 0 {
		t.Fatalf("OnConnect calls = %d, want 0 (handler setup must wait for auth)", h.connects)
	}
	sess.mu.Lock()
	ready := sess.ready
	sess.mu.Unlock()
	if ready {
		t.Fatalf("session ready after connect with PIN set and no auth — gate is broken")
	}

	// The PoC never sends a stream-0 auth.
	syn := protocol.BuildFrame(1, protocol.FlagSYN,
		[]byte(`{"type":"http","method":"GET","pathname":"/"}`))
	sess.HandleMessage(syn)

	if h.onSYN != 0 {
		t.Errorf("PIN BYPASS: handler.OnSYN called %d times via the PoC sequence", h.onSYN)
	}
}

func TestSYNAfterAuth_Dispatched(t *testing.T) {
	h := &countingHandler{}
	sess, _ := newTestSession(t, "", h) // no PIN required

	// Without a PIN, handleConnect sets ready and sends ready.
	connect := protocol.BuildFrame(0, protocol.FlagSYN,
		[]byte(`{"type":"connect","path":"/","version":3}`))
	sess.HandleMessage(connect)

	if h.connects != 1 {
		t.Errorf("handler.OnConnect calls = %d, want 1", h.connects)
	}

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

// The listener releases an unauthenticated-session slot on OnReady.
func TestOnReady_FiresOnceOnAuth(t *testing.T) {
	h := &countingHandler{}
	sess, _ := newTestSession(t, "1234", h)
	var ready int
	sess.OnReady = func() { ready++ }

	sess.HandleMessage(protocol.BuildFrame(0, protocol.FlagSYN,
		[]byte(`{"type":"connect","path":"/","version":3}`)))
	sess.HandleMessage(protocol.BuildFrame(0, protocol.FlagSYN,
		[]byte(`{"type":"auth","pin":"1234"}`)))

	if ready != 1 {
		t.Errorf("OnReady fired %d times, want 1", ready)
	}
}

// The close path is nil-guarded in tests.
func TestThreeStrikes_CountsAndStaysUnready(t *testing.T) {
	h := &countingHandler{}
	sess, _ := newTestSession(t, "1234", h)
	var ready int
	sess.OnReady = func() { ready++ }

	sess.HandleMessage(protocol.BuildFrame(0, protocol.FlagSYN,
		[]byte(`{"type":"connect","path":"/","version":3}`)))
	for i := 0; i < maxAuthFails; i++ {
		sess.HandleMessage(protocol.BuildFrame(0, protocol.FlagSYN,
			[]byte(`{"type":"auth","pin":"0000"}`)))
	}

	sess.mu.Lock()
	fails, isReady := sess.authFails, sess.ready
	sess.mu.Unlock()
	if fails != maxAuthFails {
		t.Errorf("authFails = %d, want %d", fails, maxAuthFails)
	}
	if isReady {
		t.Error("session became ready after only wrong PINs")
	}
	if ready != 0 {
		t.Errorf("OnReady fired %d times after failures, want 0", ready)
	}
}

// Otherwise an attacker could auth with any wrong PIN, ignore the failure,
// and still slip a SYN through.
func TestSYNAfterFailedPIN_StillRejected(t *testing.T) {
	h := &countingHandler{}
	sess, _ := newTestSession(t, "1234", h)

	connect := protocol.BuildFrame(0, protocol.FlagSYN,
		[]byte(`{"type":"connect","path":"/","version":3}`))
	sess.HandleMessage(connect)

	wrong := protocol.BuildFrame(0, protocol.FlagSYN,
		[]byte(`{"type":"auth","pin":"0000"}`))
	sess.HandleMessage(wrong)

	syn := protocol.BuildFrame(1, protocol.FlagSYN, []byte(`{"type":"http"}`))
	sess.HandleMessage(syn)

	if h.onSYN != 0 {
		t.Errorf("handler.OnSYN called %d times after failed PIN", h.onSYN)
	}
}

// The PIN gate defers handler setup rather than skipping it: a correct PIN
// must still pin the proxy target before ready goes out, or the first
// request would arrive with no target resolved.
func TestOnConnectDeferredUntilAuth(t *testing.T) {
	h := &countingHandler{}
	sess, _ := newTestSession(t, "1234", h)

	connect := protocol.BuildFrame(0, protocol.FlagSYN,
		[]byte(`{"type":"connect","path":"/nas.local","version":3}`))
	sess.HandleMessage(connect)
	if h.connects != 0 {
		t.Fatalf("OnConnect calls before auth = %d, want 0", h.connects)
	}

	auth := protocol.BuildFrame(0, protocol.FlagSYN,
		[]byte(`{"type":"auth","pin":"1234"}`))
	sess.HandleMessage(auth)

	if h.connects != 1 {
		t.Errorf("OnConnect calls after a correct PIN = %d, want 1", h.connects)
	}
	sess.mu.Lock()
	ready := sess.ready
	sess.mu.Unlock()
	if !ready {
		t.Error("session not ready after a correct PIN")
	}
}

// A wrong PIN must not run handler setup either -- otherwise the probe fires
// on every guess, which is the scan this ordering exists to prevent.
func TestOnConnectNotRunOnFailedAuth(t *testing.T) {
	h := &countingHandler{}
	sess, _ := newTestSession(t, "1234", h)

	sess.HandleMessage(protocol.BuildFrame(0, protocol.FlagSYN,
		[]byte(`{"type":"connect","path":"/nas.local","version":3}`)))
	sess.HandleMessage(protocol.BuildFrame(0, protocol.FlagSYN,
		[]byte(`{"type":"auth","pin":"9999"}`)))

	if h.connects != 0 {
		t.Errorf("OnConnect calls after a wrong PIN = %d, want 0", h.connects)
	}
}
