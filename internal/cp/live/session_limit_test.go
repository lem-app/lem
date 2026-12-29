// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live

import (
	"bufio"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"runtime"
	"testing"
	"testing/synctest"
	"time"
	"weak"

	"github.com/gorilla/websocket"

	"github.com/lem-app/lem/internal/protocol/wire"
)

type pipeWriter struct {
	http.ResponseWriter
	c net.Conn
}

func (w pipeWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	return w.c, bufio.NewReadWriter(bufio.NewReader(w.c), bufio.NewWriter(w.c)), nil
}

// serveEnded serves a session whose engine is gone, and returns what does not keep it.
func serveEnded(t *testing.T, h *Hub) weak.Pointer[engineSession] {
	t.Helper()
	engine, cp := net.Pipe()
	go func() { _, _ = io.Copy(io.Discard, engine) }()
	r := httptest.NewRequest(http.MethodGet, "/", nil)
	r.Header = http.Header{"Connection": {"Upgrade"}, "Upgrade": {"websocket"}, "Sec-Websocket-Version": {"13"},
		"Sec-Websocket-Key": {"AAAAAAAAAAAAAAAAAAAAAA=="}}
	ws, err := (&websocket.Upgrader{}).Upgrade(pipeWriter{httptest.NewRecorder(), cp}, r, nil)
	if err != nil {
		t.Fatal(err)
	}
	a := &engineSession{p: newPeer(ws, wire.ChanControl, maxControlBytes, true)}
	_ = engine.Close()
	h.serveEngine(t.Context(), a)
	a.p.close(wire.CloseReauth, "session ended")
	return weak.Make(a)
}

// A bubble has a heap of timers of its own. The runtime takes a stopped one out where it is the heap's first or
// last, or is due: with one before the limit, many after it and a clock that stands still, it is none of these.
func TestTheLimitDoesNotKeepAnEndedSession(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		defer time.AfterFunc(DefaultTiming.SessionMax/2, func() {}).Stop()
		for range 64 {
			defer time.AfterFunc(2*DefaultTiming.SessionMax, func() {}).Stop()
		}
		session := serveEnded(t, &Hub{t: DefaultTiming})
		synctest.Wait()
		runtime.GC()
		if session.Value() != nil {
			t.Error("an ended session is still in memory: the timer of its limit holds it")
		}
	})
}
