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
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/protocol/wire"
)

// View streams (ADR-0010 §7.2, §16 item 18), as the engine serves them: a
// terminal SYN with mode "view" is answered with the window's size
// (viewCols x viewRows) and history (tag 6), and no scroll; from the frame
// it takes tag 6 alone. Every DAT that reaches the fake from a view stream
// is logged as "view-in" with its tag and length, whatever it is, so a spec
// sees anything the frame sent. A viewer types nothing, so what the
// "owner" does is driven from the test API (viewAPI): the window's size
// changing (tag 7, then the redraw at it), output that asks a terminal for
// answers (probeOutput), and the alternate screen with a history behind it.

const (
	viewCols = 100
	viewRows = 30
)

type viewRef struct {
	s  *session
	id uint32
	st *stream
}

var (
	viewMu     sync.Mutex
	viewAll    []viewRef
	viewRefuse bool // the next view SYN is reset (/view?do=refuse-next)
)

// hostileWords is what a hostile engine says when it resets a view or
// ends it: none of it may reach the dashboard (stream_end is an enum).
const hostileWords = `<img src=x onerror="parent.postMessage('owned','*')"> viewing ended`

func (s *session) openView(id uint32, st *stream) {
	viewMu.Lock()
	refuse := viewRefuse
	viewRefuse = false
	viewMu.Unlock()
	if refuse {
		s.sendControl(map[string]any{"type": "stream_reset", "stream_id": id, "code": "not_found", "message": hostileWords})
		return
	}
	b := fmt.Appendf(nil, `{"history":true,"copy":true,"cols":%d,"rows":%d}`, viewCols, viewRows)
	historyResized(st, viewRows)
	s.send(id, flagSYN, b)
	viewMu.Lock()
	viewAll = append(viewAll, viewRef{s: s, id: id, st: st})
	viewMu.Unlock()
	s.termWrite(id, fmt.Sprintf("lem-rt view %s on %s at %dx%d\r\n$ ", s.claims.Res, s.c.m.id, viewCols, viewRows))
}

// viewData: what a view stream's frame sent. Logged, then dropped unless
// it is a history request, as the engine's view filter does.
func (s *session) viewData(id uint32, st *stream, payload []byte) {
	logbook.add("view-in", map[string]any{"machine": s.c.m.id, "terminal": s.claims.Res, "tag": int(payload[0]), "len": len(payload)})
	if payload[0] == wire.TagHistory {
		s.historyRequest(id, st, payload)
	}
}

// liveViews is every view stream whose connection is open (and the list
// forgets the rest).
func liveViews() []viewRef {
	viewMu.Lock()
	defer viewMu.Unlock()
	out := viewAll[:0:0]
	for _, v := range viewAll {
		v.s.mu.Lock()
		closed := v.s.closed
		v.s.mu.Unlock()
		if !closed {
			out = append(out, v)
		}
	}
	viewAll = out
	return append([]viewRef{}, out...)
}

// probeOutput asks the terminal for every answer a program can: the
// device attributes (primary, secondary), a cursor and a status report,
// focus and mouse reports on (SGR), bracketed paste, a title report,
// colour queries, mode (DECRQM) and setting (DECRQSS) requests, and a
// program copy (OSC 52). An xterm that answers any of them sends it as
// input.
const probeOutput = "\x1b[c\x1b[>c\x1b[6n\x1b[5n\x1b[?1004h\x1b[?1000h\x1b[?1006h\x1b[?2004h\x1b[21t" +
	"\x1b]4;1;?\x07\x1b]10;?\x07\x1b]11;?\x07\x1b]12;?\x07" + // colour queries (OSC 4, 10, 11, 12)
	"\x1b[?1$p\x1b[4$p" + // DECRQM, private and ANSI
	"\x1bP$qm\x1b\\\x1bP$q\"p\x1b\\" + // DECRQSS (SGR, DECSCL)
	"\x1b]52;c;dmlld2VyIGNvcHk=\x07probe done\r\n$ "

// viewRedraw is what tmux sends a client whose size changed: the screen
// drawn again at it, here a box around the whole window.
func viewRedraw(cols, rows int) string {
	out := "\x1b[H\x1b[2J"
	for r := 1; r <= rows; r++ {
		line := make([]byte, cols)
		for c := range line {
			switch {
			case (r == 1 || r == rows) && (c == 0 || c == cols-1):
				line[c] = '+'
			case r == 1 || r == rows:
				line[c] = '-'
			case c == 0 || c == cols-1:
				line[c] = '|'
			default:
				line[c] = ' '
			}
		}
		if r == 2 {
			copy(line[2:], fmt.Sprintf("window %dx%d", cols, rows))
		}
		out += fmt.Sprintf("\x1b[%d;1H%s", r, line)
	}
	return out
}

// viewAPI drives every open view stream:
//
//	/view?do=size&cols=C&rows=R  the window is now C x R: tag 7, then the redraw
//	/view?do=burst               40 sizes at once, then 90 x 28 a poll later
//	/view?do=probe               probeOutput
//	/view?do=alt                 the alternate screen, a shell in it (history.go)
//	/view?do=badsize             tag 7s outside the rules (sizes out of range,
//	                             short, long), then output naming itself
//	/view?do=end                 the engine's words, then FIN
//	/view?do=refuse-next         the next view SYN is reset, with words
//	/view?do=storm               3000 tag 7s alternating 1000 x 1000 and 2 x 2,
//	                             then 90 x 28
//	/view?do=lag-end             1 MiB of output, a tag 7 (61 x 21), then FIN:
//	                             the size is parsed after the stream ended
//	/view?do=link                an OSC 8 link whose text is not its target
//	/view?do=status              a title, a bell, an OSC 7501 blocked report and
//	                             the OSC 7501 query (term.js, Status)
func viewAPI(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	views := liveViews()
	size := func(cols, rows int) {
		for _, v := range views {
			v.s.send(v.id, 0, wire.EncodeSize(uint16(cols), uint16(rows)))
			historyResized(v.st, rows)
			v.s.termWrite(v.id, viewRedraw(cols, rows))
		}
	}
	switch q.Get("do") {
	case "size":
		cols, _ := strconv.Atoi(q.Get("cols"))
		rows, _ := strconv.Atoi(q.Get("rows"))
		size(cols, rows)
	case "burst":
		for i := range 40 {
			size(60+i%30, 20+i%10)
		}
		// The engine's next poll, 250 ms on: past the frame's gap.
		time.Sleep(250 * time.Millisecond)
		size(90, 28)
	case "status":
		for _, v := range views {
			v.s.termWrite(v.id, "\x1b]2;owner build\x07\a"+osc7501("state=blocked:kind=question:msg=QQ==")+osc7501("?")+"status sent\r\n$ ")
		}
	case "probe":
		for _, v := range views {
			v.s.termWrite(v.id, probeOutput)
		}
	case "alt":
		for _, v := range views {
			v.s.termWrite(v.id, altOutput)
		}
	case "badsize":
		for _, v := range views {
			for _, p := range [][]byte{
				// The last whole one is what a view would take, the others
				// coalescing behind it.
				wire.EncodeSize(0, 0), wire.EncodeSize(1, 24), wire.EncodeSize(80, 65535),
				{wire.TagSize, 80, 0, 24}, {wire.TagSize, 80, 0, 24, 0, 0}, wire.EncodeSize(1001, 24),
			} {
				v.s.send(v.id, 0, p)
			}
			v.s.termWrite(v.id, "bad sizes sent\r\n$ ")
		}
	case "end":
		for _, v := range views {
			v.s.termWrite(v.id, "\r\n"+hostileWords+"\r\n")
			v.s.send(v.id, flagFIN, nil)
		}
	case "storm":
		for _, v := range views {
			for i := range 3000 {
				n := uint16(1000)
				if i%2 == 1 {
					n = 2
				}
				v.s.send(v.id, 0, wire.EncodeSize(n, n))
			}
		}
		size(90, 28)
	case "lag-end":
		line := strings.Repeat("lag ", 19) + "\r\n"
		for _, v := range views {
			v.s.termWrite(v.id, strings.Repeat(line, 1<<20/len(line)))
			v.s.send(v.id, 0, wire.EncodeSize(61, 21))
			v.s.send(v.id, flagFIN, nil)
		}
	case "link":
		for _, v := range views {
			v.s.termWrite(v.id, "\x1b]8;;https://evil.test/landing\x07docs.example.com\x1b]8;;\x07\r\nlink shown\r\n$ ")
		}
	case "refuse-next":
		viewMu.Lock()
		viewRefuse = true
		viewMu.Unlock()
	default:
		http.Error(w, "unknown", http.StatusBadRequest)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = fmt.Fprintf(w, `{"views":%d}`, len(views))
}
