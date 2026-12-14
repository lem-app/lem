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

import (
	"fmt"
	"regexp"
	"strings"
	"sync"

	"github.com/lem-app/lem/internal/protocol/wire"
)

const historyLen = 1500

// Line 1400 is hostile on purpose: the frame must render it as text.
func fakeHistory() []string {
	out := make([]string, 0, historyLen)
	for i := 1; i <= historyLen; i++ {
		var l string
		switch {
		case i == 1400:
			l = "\x1b]52;c;cHduZWQ=\x07\x1b]0;title-from-history\x07\x1b]8;;javascript:window.top.pwned=1\x07js-link\x1b]8;;\x07" +
				"\x1b[2J\x1b[H\x1b[?1049l\x1b[21t<img src=x onerror=window.top.pwned=2>hostile\x08\x0e\u0085\u009b-history"
		case i == 1401:
			l = "wide 中文字 end"
		case i == 1402:
			l = "long-" + strings.Repeat("0123456789", 25) + "-end"
		case i == 1403:
			l = "seen \x1b[8mhidden-text\x1b[0m after"
		case i == 1301:
			l = "cp invoice\u202efdp.exe x"
		case i == 1302:
			l = "\x1b[31m<b>styled-hostile</b><img src=x onerror=window.top.pwned=3>\x1b[0m"
		case i%100 == 0:
			l = fmt.Sprintf("\x1b[1;31mhistory-%d\x1b[0m", i)
		default:
			l = fmt.Sprintf("history-%d", i)
		}
		out = append(out, l)
	}
	return out
}

var escRE = regexp.MustCompile(`\x1b(\[[0-?]*[ -/]*[@-~]|\][^\x07]*\x07|[78])`)

type histState struct {
	screen     strings.Builder
	rows       int
	fullscreen bool
	bad        bool
	late       bool
	held       *wire.HistoryAnswer
	snap       uint32
	lines      []string
}

var (
	histMu  sync.Mutex
	histSts = map[*stream]*histState{}
)

func histOf(st *stream) *histState {
	h := histSts[st]
	if h == nil {
		h = &histState{rows: 24}
		if r, ok := st.syn["rows"].(float64); ok {
			h.rows = int(r)
		}
		histSts[st] = h
	}
	return h
}

func (s *session) historyWrote(id uint32, text string) {
	s.mu.Lock()
	st := s.streams[id]
	s.mu.Unlock()
	if st == nil || st.kind != "terminal" {
		return
	}
	histMu.Lock()
	defer histMu.Unlock()
	h := histOf(st)
	if i := strings.LastIndex(text, "\x1b[?1049h"); i >= 0 {
		h.screen.Reset()
		text = text[i:]
	}
	h.screen.WriteString(text)
}

func historyResized(st *stream, rows int) {
	histMu.Lock()
	defer histMu.Unlock()
	histOf(st).rows = rows
}

func historyLate(st *stream) {
	histMu.Lock()
	defer histMu.Unlock()
	histOf(st).late = true
}

func historyBad(st *stream) {
	histMu.Lock()
	defer histMu.Unlock()
	histOf(st).bad = true
}

func historyFullscreen(st *stream) {
	histMu.Lock()
	defer histMu.Unlock()
	histOf(st).fullscreen = true
}

func (h *histState) snapshot() []string {
	scr := strings.Split(strings.ReplaceAll(escRE.ReplaceAllString(h.screen.String(), ""), "\r\n", "\n"), "\n")
	for i, l := range scr {
		scr[i] = strings.ReplaceAll(l, "\r", "")
	}
	for len(scr) < h.rows {
		scr = append(scr, "")
	}
	return append(fakeHistory(), scr...)
}

func (s *session) historyRequest(id uint32, st *stream, p []byte) {
	r, err := wire.DecodeHistoryRequest(p)
	if err != nil {
		logbook.add("history", map[string]any{"machine": s.c.m.id, "terminal": s.claims.Res, "refused": len(p)})
		return
	}
	logbook.add("history", map[string]any{"machine": s.c.m.id, "terminal": s.claims.Res,
		"op": int(r.Op), "snap": r.Snap, "from": r.From, "lines": int(r.Lines)})
	histMu.Lock()
	h := histOf(st)
	var a wire.HistoryAnswer
	switch r.Op {
	case wire.HistoryOpen:
		if held := h.held; held != nil {
			h.held = nil
			histMu.Unlock()
			s.send(id, 0, wire.EncodeHistoryAnswer(wire.HistoryAnswer{Op: wire.HistoryOpen, Flags: wire.HistoryUnavailable}))
			s.send(id, 0, wire.EncodeHistoryAnswer(*held))
			return
		}
		h.lines = nil
		if h.fullscreen {
			a = wire.HistoryAnswer{Op: wire.HistoryOpen, Flags: wire.HistoryAlt}
			break
		}
		h.snap++
		h.lines = h.snapshot()
		a = h.page(wire.HistoryOpen, 0, int(r.Lines))
		if h.bad {
			h.bad = false
			a = wire.HistoryAnswer{Op: wire.HistoryOpen, Snap: h.snap, Total: 3, Count: 1, Text: []byte("malformed-answer\nmalformed-answer-2\n")}
		}
		if h.late {
			h.late = false
			h.held = &a
			histMu.Unlock()
			return
		}
	case wire.HistoryPage:
		if h.lines == nil || r.Snap != h.snap {
			a = wire.HistoryAnswer{Op: wire.HistoryPage, Flags: wire.HistoryGone}
			break
		}
		a = h.page(wire.HistoryPage, r.From, int(r.Lines))
	case wire.HistoryClose:
		if r.Snap == h.snap {
			h.lines = nil
		}
		histMu.Unlock()
		return
	}
	histMu.Unlock()
	s.send(id, 0, wire.EncodeHistoryAnswer(a))
}

func (h *histState) page(op byte, from uint32, n int) wire.HistoryAnswer {
	total := uint32(len(h.lines))
	from = min(from, total)
	end := int(total - from)
	first := end
	size := 0
	for first > 0 && end-first < n && size+len(h.lines[first-1])+1 <= wire.MaxHistoryAnswer-wire.HistoryAnswerHead {
		size += len(h.lines[first-1]) + 1
		first--
	}
	var b strings.Builder
	for _, l := range h.lines[first:end] {
		b.WriteString(l + "\n")
	}
	return wire.HistoryAnswer{Op: op, Snap: h.snap, Total: total, From: from, Count: uint16(end - first), Text: []byte(b.String())}
}
