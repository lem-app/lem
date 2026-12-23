// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

// The engine's "sessions" stream, as the page sees it: what each machine sends is said by a spec
// through /sessions (tests/lib/rt.ts), byte for byte, so that it can send what no engine would.
// Who may ask, and what the engine sends, is tested in internal/engine.

import (
	"encoding/json"
	"io"
	"net/http"
	"sync"
)

type sessionsStream struct {
	s     *session
	id    uint32
	every bool
}

var (
	sessionsMu   sync.Mutex
	sessionsSay  = map[string][]byte{} // by machine; none: it refuses, as an engine without the stream
	// What it says where every pane is asked for; none: it refuses that, as an engine that does not know it.
	sessionsEvery = map[string][]byte{}
	sessionsLive = map[sessionsStream]bool{}
)

func (s *session) openSessions(id uint32, st *stream) {
	sessionsMu.Lock()
	defer sessionsMu.Unlock()
	say, ok := sessionsSay[s.c.m.id]
	v, _ := st.syn["v"].(float64)
	every := false
	if panes, asked := st.syn["panes"]; asked {
		if say = sessionsEvery[s.c.m.id]; panes != "every" || say == nil {
			s.sendControl(map[string]any{"type": "stream_reset", "stream_id": id, "code": "invalid_argument", "message": "invalid argument"})
			return
		}
		delete(st.syn, "panes")
		every = true
	}
	if !ok || v != 1 || len(st.syn) != 3 {
		s.sendControl(map[string]any{"type": "stream_reset", "stream_id": id, "code": "not_found", "message": "not found"})
		return
	}
	sessionsLive[sessionsStream{s, id, every}] = true
	s.send(id, flagSYN, []byte(`{"v":1}`))
	s.sessionsSend(id, say)
}

func (s *session) sessionsSend(id uint32, b []byte) {
	for len(b) > 0 {
		n := min(len(b), 1000)
		s.send(id, 0, b[:n])
		b = b[n:]
	}
}

// POST /sessions?machine=…&do=say|refuse|end: say sends the body to every open stream and to each
// that opens from now on, panes=every to those that ask for every pane; refuse and end end them that way, and a later one is refused.
func sessionsAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		sessionsOpen(w)
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	m, do := r.URL.Query().Get("machine"), r.URL.Query().Get("do")
	sessionsMu.Lock()
	defer sessionsMu.Unlock()
	every := r.URL.Query().Get("panes") == "every"
	if do == "say" && every {
		sessionsEvery[m] = body
	} else if do == "say" {
		sessionsSay[m] = body
	} else if do == "refuse" {
		delete(sessionsSay, m)
		delete(sessionsEvery, m)
	}
	for t := range sessionsLive {
		if t.s.c.m.id != m {
			continue
		}
		switch do {
		case "say":
			if t.every == every {
				t.s.sessionsSend(t.id, body)
			}
			continue
		case "refuse":
			t.s.sendControl(map[string]any{"type": "stream_reset", "stream_id": t.id, "code": "not_found", "message": "switched off"})
		case "end":
			t.s.send(t.id, flagFIN, nil)
		}
		delete(sessionsLive, t)
	}
	w.WriteHeader(http.StatusNoContent)
}

func sessionsReset() {
	sessionsMu.Lock()
	sessionsSay, sessionsEvery, sessionsLive = map[string][]byte{}, map[string][]byte{}, map[sessionsStream]bool{}
	sessionsMu.Unlock()
}

// GET /sessions: the machines with a stream open now, one entry a stream.
func sessionsOpen(w http.ResponseWriter) {
	sessionsMu.Lock()
	out := []string{}
	for t := range sessionsLive {
		t.s.mu.Lock()
		if !t.s.closed {
			out = append(out, t.s.c.m.id)
		}
		t.s.mu.Unlock()
	}
	sessionsMu.Unlock()
	_ = json.NewEncoder(w).Encode(out)
}
