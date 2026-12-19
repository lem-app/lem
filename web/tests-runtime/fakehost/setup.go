// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

// The engine's "agent-setup" stream, as the page sees it: what each ask is answered with is said
// by a spec through /setup (tests/lib/setup.ts). What an ask does on a machine, and who may ask,
// is tested in internal/agentsetup and internal/engine.

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"sync"
	"time"
)

var (
	setupMu      sync.Mutex
	setupOn      bool
	setupAnswers = map[string][]json.RawMessage{} // by what is asked, the last one kept
)

// A terminal's SYN reply, with the asks offered where they are.
func withSetup(reply []byte) []byte {
	setupMu.Lock()
	defer setupMu.Unlock()
	if !setupOn || len(reply) == 0 {
		return reply
	}
	return append(bytes.TrimSuffix(reply, []byte("}")), `,"agent_setup":true}`...)
}

// An answer {"reset":code} resets the stream; one with "wait" comes that many milliseconds later.
func (s *session) openSetup(id uint32, st *stream) {
	do := str(st.syn, "do")
	logbook.add("setup", map[string]any{"terminal": s.claims.Res, "do": do, "digest": str(st.syn, "digest")})
	setupMu.Lock()
	var body []byte
	if list := setupAnswers[do]; setupOn && len(list) > 0 {
		body = list[0]
		if len(list) > 1 {
			setupAnswers[do] = list[1:]
		}
	}
	setupMu.Unlock()
	var no struct {
		Reset string
		Wait  int
	}
	if body == nil {
		no.Reset = "not_found"
	} else {
		_ = json.Unmarshal(body, &no)
	}
	if no.Reset != "" {
		s.sendControl(map[string]any{"type": "stream_reset", "stream_id": id, "code": no.Reset, "message": "refused"})
		return
	}
	time.Sleep(time.Duration(no.Wait) * time.Millisecond)
	s.send(id, flagSYN, nil)
	for len(body) > 0 {
		n := min(len(body), 1000)
		s.send(id, 0, body[:n])
		body = body[n:]
	}
	s.send(id, flagFIN, nil)
}

// POST /setup?on=0|1 with {"<what is asked>":[answer, ...]}.
func setupAPI(w http.ResponseWriter, r *http.Request) {
	answers := map[string][]json.RawMessage{}
	b, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))
	if err == nil && len(b) > 0 {
		err = json.Unmarshal(b, &answers)
	}
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	setupMu.Lock()
	setupOn, setupAnswers = r.URL.Query().Get("on") == "1", answers
	setupMu.Unlock()
	w.WriteHeader(http.StatusNoContent)
}
