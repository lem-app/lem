// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"fmt"
	"net/http"
	"strings"
	"time"

	limits "github.com/lem-app/lem/internal/engine/session"
)

// The burst page's files are answered late and off the channel's goroutine, as an app answers,
// so a page's parallel requests hold streams at once, as against the engine.
const (
	burstPrefix = "/burst/"
	burstDelay  = 40 * time.Millisecond
	// A slow link's answers, each taking this long to end: a page with more requests than the
	// stream cap has its last ones wait their turn past 30 s.
	slowPrefix = burstPrefix + "slow/"
	slowDelay  = 8 * time.Second
)

func burstDelayOf(path string) time.Duration {
	if strings.HasPrefix(path, slowPrefix) {
		return slowDelay
	}
	return burstDelay
}

// As the engine: an app stream past the session's cap is reset busy before admission, and its
// slot comes back only after the answer's end has gone out.
func (s *session) admitApp(id uint32) bool {
	s.mu.Lock()
	ok := s.appStreams < limits.MaxStreams
	if ok {
		s.appStreams++
	} else {
		// Its later frames, a body's, then belong to no stream, as in the engine.
		delete(s.streams, id)
	}
	s.mu.Unlock()
	if !ok {
		logbook.add("busy", map[string]any{"machine": s.c.m.id, "cid": s.cid, "stream": id})
		s.sendControl(map[string]any{"type": "stream_reset", "stream_id": id, "code": limits.BusyCode, "message": limits.BusyMessage})
	}
	return ok
}

func (s *session) releaseApp() {
	s.mu.Lock()
	s.appStreams--
	s.mu.Unlock()
}

func burstFiles(mux *http.ServeMux) {
	mux.HandleFunc(burstPrefix+"f/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		w.Header().Set("Cache-Control", "no-store")
		fmt.Fprint(w, strings.TrimPrefix(r.URL.Path, burstPrefix+"f/"))
	})
	mux.HandleFunc(slowPrefix, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		w.Header().Set("Cache-Control", "no-store")
		fmt.Fprint(w, strings.TrimPrefix(r.URL.Path, slowPrefix))
	})
	mux.HandleFunc(burstPrefix+"m/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/javascript")
		w.Header().Set("Cache-Control", "no-store")
		fmt.Fprintf(w, "export default %q;\n", strings.TrimPrefix(r.URL.Path, burstPrefix+"m/"))
	})
}
