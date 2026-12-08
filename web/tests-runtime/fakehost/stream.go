// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

package main

// Busy terminals for ADR-0015's step-0 measurements
// (docs/adr/0015-measurements.md, M-1): a program writing output without
// pause, such as a build log, in terminals the specs choose, without typing
// into them (typing would move the keys).
//
//	/stream?terminal=<id>&lines=<per second>  that terminal's open streams
//	                                          write lines at that rate
//	                                          (default 200, at most 2000)
//	/stream?terminal=<id>&lines=0             they stop
//	/stream?stop=all                          every one stops
//
// A stream stops by itself when its connection closes.

import (
	"fmt"
	"net/http"
	"strconv"
	"sync"
	"time"
)

type termRef struct {
	s   *session
	id  uint32
	res string
}

var (
	termMu   sync.Mutex
	termAll  []termRef
	streamOn = map[string]chan struct{}{} // terminal -> its writers' stop
)

// termOpened records an open (not view) terminal stream.
func termOpened(s *session, id uint32, res string) {
	termMu.Lock()
	defer termMu.Unlock()
	termAll = append(termAll, termRef{s: s, id: id, res: res})
}

// liveTerms is every terminal stream of res whose connection is open.
func liveTerms(res string) []termRef {
	termMu.Lock()
	defer termMu.Unlock()
	out := termAll[:0:0]
	for _, t := range termAll {
		t.s.mu.Lock()
		closed := t.s.closed
		t.s.mu.Unlock()
		if !closed {
			out = append(out, t)
		}
	}
	termAll = out
	mine := []termRef{}
	for _, t := range out {
		if t.res == res {
			mine = append(mine, t)
		}
	}
	return mine
}

// streamLine is one line of a coloured build log, about 80 columns.
func streamLine(n int) string {
	return fmt.Sprintf("\x1b[32m[%7d]\x1b[0m compiling module internal/pkg%03d/file%04d.go ... \x1b[1mok\x1b[0m (%3d ms)\r\n",
		n, n%997, n%9973, n%613)
}

func stopStream(res string) {
	if c, ok := streamOn[res]; ok {
		close(c)
		delete(streamOn, res)
	}
}

func streamAPI(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	termMu.Lock()
	if q.Get("stop") == "all" {
		for res := range streamOn {
			stopStream(res)
		}
		termMu.Unlock()
		w.WriteHeader(http.StatusNoContent)
		return
	}
	res := q.Get("terminal")
	stopStream(res)
	termMu.Unlock()
	lines := 200
	if v := q.Get("lines"); v != "" {
		lines, _ = strconv.Atoi(v)
	}
	lines = min(max(lines, 0), 2000)
	if lines == 0 {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	terms := liveTerms(res)
	if len(terms) == 0 {
		http.Error(w, "no open stream for that terminal", http.StatusNotFound)
		return
	}
	stop := make(chan struct{})
	termMu.Lock()
	streamOn[res] = stop
	termMu.Unlock()
	// In ticks of 20 ms, as a program's output reaches the engine in reads.
	per := max(1, lines/50)
	for _, t := range terms {
		go func(t termRef) {
			tick := time.NewTicker(20 * time.Millisecond)
			defer tick.Stop()
			n := 0
			for {
				select {
				case <-stop:
					return
				case <-tick.C:
				}
				t.s.mu.Lock()
				closed := t.s.closed
				t.s.mu.Unlock()
				if closed {
					return
				}
				b := make([]byte, 0, per*96)
				for range per {
					n++
					b = append(b, streamLine(n)...)
				}
				t.s.termWrite(t.id, string(b))
			}
		}(t)
	}
	w.WriteHeader(http.StatusNoContent)
}
