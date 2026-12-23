// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

// The engine's "open" stream, as the page sees it: what a terminal's programs ask to have opened
// is said by a spec through /opens (tests/lib/opens.ts), byte for byte, so that it can send what no
// engine would. Which program may ask, and whose page is asked, is tested in internal/engine.

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"sync"
	"sync/atomic"
)

type openStream struct {
	s  *session
	id uint32
}

var (
	opensOn   atomic.Bool
	opensMu   sync.Mutex
	opensLive = map[openStream]bool{}
)

func withOpen(reply []byte) []byte {
	if !opensOn.Load() || len(reply) == 0 {
		return reply
	}
	return append(bytes.TrimSuffix(reply, []byte("}")), `,"open":true}`...)
}

func (s *session) openOpens(id uint32, st *stream) {
	v, _ := st.syn["v"].(float64)
	if !opensOn.Load() || v != 1 || len(st.syn) != 3 {
		s.sendControl(map[string]any{"type": "stream_reset", "stream_id": id, "code": "not_found", "message": "not found"})
		return
	}
	opensMu.Lock()
	opensLive[openStream{s, id}] = true
	opensMu.Unlock()
	s.send(id, flagSYN, []byte(`{"v":1}`))
}

func (s *session) openData(payload []byte) {
	if len(payload) > 0 {
		logbook.add("open", map[string]any{"terminal": s.claims.Res, "said": string(payload)})
	}
}

// POST /opens?on=0|1 offers the stream or not, and forgets those there were, as the page of a test
// that is over may not have said that it went; POST /opens?terminal=… sends the body to every
// stream open to that terminal, and says how many there are.
func opensAPI(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	if q.Has("on") {
		opensForget(q.Get("on") == "1")
		w.WriteHeader(http.StatusNoContent)
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 4<<20))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	opensMu.Lock()
	defer opensMu.Unlock()
	n := 0
	for t := range opensLive {
		t.s.mu.Lock()
		closed := t.s.closed
		t.s.mu.Unlock()
		if closed {
			delete(opensLive, t)
			continue
		}
		if t.s.claims.Res != q.Get("terminal") {
			continue
		}
		n++
		for b := body; len(b) > 0; {
			k := min(len(b), 16384)
			t.s.send(t.id, 0, b[:k])
			b = b[k:]
		}
	}
	_ = json.NewEncoder(w).Encode(n)
}

func opensReset() { opensForget(false) }

func opensForget(on bool) {
	opensOn.Store(on)
	opensMu.Lock()
	opensLive = map[openStream]bool{}
	opensMu.Unlock()
}
