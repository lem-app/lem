package session

import (
	"encoding/json"
	"testing"

	"github.com/lem-app/lem/internal/engine/auth"
	"github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/engine/streamtype"
)

func readySession(t *testing.T, access protocol.Access) map[string]interface{} {
	t.Helper()
	h := &countingHandler{}
	sess := &Session{
		PIN:      auth.New(""),
		Access:   access,
		handlers: map[string]streamtype.StreamHandler{h.Type(): h},
		streams:  make(map[uint32]*streamState),
		done:     make(chan struct{}),
	}
	t.Cleanup(sess.Close)

	var readyPayload []byte
	sess.sendFrame = func(streamID uint32, flags uint16, payload []byte) error {
		if streamID == 0 {
			var peek struct {
				Type string `json:"type"`
			}
			_ = json.Unmarshal(payload, &peek)
			if peek.Type == "ready" {
				readyPayload = append([]byte(nil), payload...)
			}
		}
		return nil
	}

	sess.HandleMessage(protocol.BuildFrame(0, protocol.FlagSYN,
		[]byte(`{"type":"connect","path":"/","version":3}`)))

	if readyPayload == nil {
		t.Fatal("listener never sent a ready message")
	}
	var msg map[string]interface{}
	if err := json.Unmarshal(readyPayload, &msg); err != nil {
		t.Fatalf("ready is not valid JSON: %v", err)
	}
	return msg
}

func TestReadyCarriesAccessWhenSet(t *testing.T) {
	for _, access := range []protocol.Access{protocol.AccessControl, protocol.AccessView} {
		msg := readySession(t, access)
		if got, _ := msg["access"].(string); got != string(access) {
			t.Errorf("Access=%q: ready carried access=%q", access, got)
		}
		// The additive field must not disturb the existing contract.
		if msg["type"] != "ready" || msg["routing"] != "target-prefix" {
			t.Errorf("Access=%q: ready lost existing fields: %v", access, msg)
		}
		if _, ok := msg["caps"]; !ok {
			t.Errorf("Access=%q: ready lost caps", access)
		}
	}
}

func TestReadyOmitsAccessWhenUnset(t *testing.T) {
	msg := readySession(t, protocol.AccessDefault)
	// Listeners without per-peer roles must emit the old message exactly: an
	// empty access string would be a new, meaningless value for clients.
	if _, present := msg["access"]; present {
		t.Errorf("ready included an access field with no role set: %v", msg)
	}
}

type typedHandler struct{ typ string }

func (h typedHandler) Type() string                                { return h.typ }
func (h typedHandler) OnConnect(string) error                      { return nil }
func (h typedHandler) OnSYN(streamtype.Stream, []byte, bool) error { return nil }
func (h typedHandler) OnDAT(streamtype.Stream, []byte) error       { return nil }
func (h typedHandler) OnFIN(streamtype.Stream, []byte) error       { return nil }

// A listener enforces a per-link scope by choosing its handlers, so the caps
// must be exactly that set: told the subset, a connector fails with a clear
// error instead of hanging on a stream nobody will answer.
func TestReadyCapsAreExactlyTheRegisteredHandlers(t *testing.T) {
	handlers := map[string]streamtype.StreamHandler{
		"file": typedHandler{"file"},
		"http": typedHandler{"http"},
	}
	sess := &Session{
		PIN:      auth.New(""),
		handlers: handlers,
		streams:  make(map[uint32]*streamState),
		done:     make(chan struct{}),
	}
	t.Cleanup(sess.Close)

	var ready map[string]interface{}
	sess.sendFrame = func(streamID uint32, flags uint16, payload []byte) error {
		var peek struct {
			Type string `json:"type"`
		}
		_ = json.Unmarshal(payload, &peek)
		if streamID == 0 && peek.Type == "ready" {
			_ = json.Unmarshal(payload, &ready)
		}
		return nil
	}
	sess.HandleMessage(protocol.BuildFrame(0, protocol.FlagSYN,
		[]byte(`{"type":"connect","path":"/","version":3}`)))

	if ready == nil {
		t.Fatal("listener never sent a ready message")
	}
	raw, _ := ready["caps"].([]interface{})
	var caps []string
	for _, c := range raw {
		caps = append(caps, c.(string))
	}
	if len(caps) != 2 || caps[0] != "file" || caps[1] != "http" {
		t.Errorf("caps = %v, want exactly the registered handlers [file http]", caps)
	}
}
