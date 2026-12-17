// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

// One terminal shared by every typing frame opened while /follow?do=on holds, as the engine
// shares one between windows: a snapshot stream whose size is the newest window's, until
// another is typed in. Its program is full screen and draws every row again at each size, by
// cursor moves and never by clearing, as such programs do: whatever a frame keeps of an older
// grid stays beside what it draws. A frame whose SYN asked to follow (and the reply said so) is
// sent tag 7 before its first snapshot and at every size after; any other is sent none, as an
// engine sends an older page.

import (
	"fmt"
	"net/http"
	"sync"
	"sync/atomic"

	"github.com/lem-app/lem/internal/protocol/wire"
)

var followOn atomic.Bool

type followRef struct {
	s      *session
	id     uint32
	follow bool
	asked  [2]int
	told   [2]int
}

var (
	followMu   sync.Mutex
	followAll  []*followRef
	followSize [2]int
	followBy   *followRef
)

// What the program draws at a size: a box the size of the screen, its size written in it.
func followScreen(cols, rows int) string {
	out := ""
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
		if r == 2 && cols > 20 {
			copy(line[2:], fmt.Sprintf("screen %dx%d", cols, rows))
		}
		out += fmt.Sprintf("\x1b[%d;1H%s", r, line)
	}
	return out + "\x1b[2;3H"
}

func liveFollowers() []*followRef {
	out := followAll[:0:0]
	for _, v := range followAll {
		v.s.mu.Lock()
		closed := v.s.closed
		v.s.mu.Unlock()
		if !closed {
			out = append(out, v)
		}
	}
	followAll = out
	return append([]*followRef{}, out...)
}

// With followMu held: the frame is told the size, where it asked to be, before what is drawn at it.
func (v *followRef) tell() {
	if v.follow && v.told != followSize {
		v.told = followSize
		v.s.send(v.id, 0, wire.EncodeSize(uint16(followSize[0]), uint16(followSize[1])))
	}
}

// With followMu held: the terminal takes a size, and the program draws again at it.
func followResize(size [2]int, by *followRef) {
	followSize, followBy = size, by
	for _, v := range liveFollowers() {
		if v == by {
			continue
		}
		v.tell()
		v.s.termWrite(v.id, followScreen(size[0], size[1]))
	}
}

// With followMu held: the frame is drawn afresh, as the engine draws one whose size came back.
func (v *followRef) fresh() {
	v.tell()
	v.s.sendSnapshot(v.id, "\x1b[?1049h"+followScreen(followSize[0], followSize[1]))
}

func (s *session) openFollow(id uint32, st *stream) {
	cols, _ := st.syn["cols"].(float64)
	rows, _ := st.syn["rows"].(float64)
	asks, _ := st.syn["follow"].(bool)
	v := &followRef{s: s, id: id, follow: asks, asked: [2]int{int(cols), int(rows)}}
	reply := `{"snapshot":true,"copy":true}`
	if asks {
		reply = `{"snapshot":true,"copy":true,"follow":true}`
	}
	s.send(id, flagSYN, []byte(reply))
	followMu.Lock()
	defer followMu.Unlock()
	// A frame just opened is the window in use.
	followResize(v.asked, v)
	followAll = append(followAll, v)
	v.fresh()
}

func (s *session) followData(id uint32, payload []byte) {
	if len(payload) < 1 {
		return
	}
	followMu.Lock()
	defer followMu.Unlock()
	var v *followRef
	for _, r := range liveFollowers() {
		if r.s == s && r.id == id {
			v = r
		}
	}
	if v == nil {
		return
	}
	switch {
	case payload[0] == 4 && len(payload) == 5:
		size := [2]int{int(payload[1]) | int(payload[2])<<8, int(payload[3]) | int(payload[4])<<8}
		logbook.add("resize", map[string]any{"machine": s.c.m.id, "terminal": s.claims.Res, "cid": s.cid, "cols": size[0], "rows": size[1]})
		v.asked = size
		// Only the window in use sizes the terminal.
		if followBy == v && followSize != size {
			followResize(size, v)
			v.tell()
			v.s.termWrite(v.id, followScreen(size[0], size[1]))
		}
	case payload[0] == 0:
		logbook.add("stdin", map[string]any{"machine": s.c.m.id, "terminal": s.claims.Res, "cid": s.cid, "data": string(payload[1:])})
		// Typed in at another size: the terminal takes this window's, and it is drawn afresh.
		if followSize != v.asked {
			followResize(v.asked, v)
			v.fresh()
		}
	}
}

func followAPI(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Query().Get("do") {
	case "on":
		followOn.Store(true)
	case "off":
		followOn.Store(false)
		followMu.Lock()
		followAll, followBy, followSize = nil, nil, [2]int{}
		followMu.Unlock()
	default:
		http.Error(w, "unknown", http.StatusBadRequest)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = fmt.Fprintf(w, `{"size":[%d,%d]}`, followSize[0], followSize[1])
}
