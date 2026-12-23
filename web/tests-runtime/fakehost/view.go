// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	viewCols = 100
	viewRows = 30
)

type viewRef struct {
	s  *session
	id uint32
	st *stream
}

// A view that asks for frames gets them, from /view?do=frames until do=noframes.
var viewFrames atomic.Bool

var (
	viewMu     sync.Mutex
	viewAll    []viewRef
	viewRefuse bool
)

// None of it may reach the dashboard: stream_end is an enum.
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
	if snapshotOn.Load() {
		viewMu.Lock()
		viewAll = append(viewAll, viewRef{s: s, id: id, st: st})
		viewMu.Unlock()
		s.openSnapshot(id, fmt.Sprintf(`{"snapshot":true,"copy":true,"cols":%d,"rows":%d}`, viewCols, viewRows))
		return
	}
	b := fmt.Appendf(nil, `{"history":true,"copy":true,"cols":%d,"rows":%d}`, viewCols, viewRows)
	if ask, _ := st.syn["frames"].(map[string]any); ask != nil && viewFrames.Load() && s.openFrames(id, viewCols, viewRows, "") {
		s.frames(id).view = true
		b = fmt.Appendf(nil, `{"frames":{"v":1},"history":true,"copy":true,"cols":%d,"rows":%d}`, viewCols, viewRows)
	}
	historyResized(st, viewRows)
	// Offered here too, as no engine would: the page must not take it.
	s.send(id, flagSYN, withOpen(withAgent(b)))
	viewMu.Lock()
	viewAll = append(viewAll, viewRef{s: s, id: id, st: st})
	viewMu.Unlock()
	s.termWrite(id, fmt.Sprintf("lem-rt view %s on %s at %dx%d\r\n$ ", s.claims.Res, s.c.m.id, viewCols, viewRows))
}

func (s *session) viewData(id uint32, st *stream, payload []byte) {
	logbook.add("view-in", map[string]any{"machine": s.c.m.id, "terminal": s.claims.Res, "tag": int(payload[0]), "len": len(payload)})
	if payload[0] == wire.TagHistory {
		s.historyRequest(id, st, payload)
	}
}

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

const probeOutput = "\x1b[c\x1b[>c\x1b[6n\x1b[5n\x1b[?1004h\x1b[?1000h\x1b[?1006h\x1b[?2004h\x1b[21t" +
	"\x1b]4;1;?\x07\x1b]10;?\x07\x1b]11;?\x07\x1b]12;?\x07" + // colour queries (OSC 4, 10, 11, 12)
	"\x1b[?1$p\x1b[4$p" + // DECRQM, private and ANSI
	"\x1bP$qm\x1b\\\x1bP$q\"p\x1b\\" + // DECRQSS (SGR, DECSCL)
	"\x1b]52;c;dmlld2VyIGNvcHk=\x07probe done\r\n$ "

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
			// On the FIN itself: in a frame of its own, xterm can reach it before the FIN arrives.
			v.s.send(v.id, flagFIN, wire.EncodeSize(61, 21))
		}
	case "link":
		for _, v := range views {
			v.s.termWrite(v.id, "\x1b]8;;https://evil.test/landing\x07docs.example.com\x1b]8;;\x07\r\nlink shown\r\n$ ")
		}
	case "frames":
		viewFrames.Store(true)
	case "noframes":
		viewFrames.Store(false)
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
