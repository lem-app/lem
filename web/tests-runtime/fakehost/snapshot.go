// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

// An engine that keeps the terminal's screen itself: while /snapshot?do=on holds, every terminal
// stream opened is a snapshot stream (its SYN reply says so, and its first DATs are a snapshot).
// The specs drive the rest by name; nothing here is typed, so the stdin log holds only what the
// frame sent of its own accord.

import (
	"encoding/base64"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/lem-app/lem/internal/protocol/wire"
)

var snapshotOn atomic.Bool

// A stream opened meanwhile is answered and sent no screen: do=fresh sends it one, or /print to a stream of bytes.
var snapshotHeld atomic.Bool

type snapRef struct {
	s  *session
	id uint32
}

var (
	snapMu  sync.Mutex
	snapAll []snapRef
)

// The streams the specs drive: those of the newest attachment alone. A page that is gone stays
// a live session here until its connection is seen to fail, and it grants no credit: sent a
// snapshot past its window, it would hold up the pages after it for good.
func liveSnapshots() []snapRef {
	snapMu.Lock()
	defer snapMu.Unlock()
	out := snapAll[:0:0]
	for _, v := range snapAll {
		v.s.mu.Lock()
		closed := v.s.closed
		v.s.mu.Unlock()
		if !closed {
			out = append(out, v)
		}
	}
	snapAll = out
	var newest []snapRef
	for _, v := range out {
		if v.s == out[len(out)-1].s {
			newest = append(newest, v)
		}
	}
	return newest
}

type snapshotOf struct {
	name   string
	lines  int
	title  string
	status string
	extra  string
	paste  bool
}

// What a holder would send: the title and the program's state first, then the rows oldest first.
func (o snapshotOf) text() string {
	var b strings.Builder
	if o.paste {
		b.WriteString("\x1b[?2004h")
	}
	if o.title != "" {
		b.WriteString("\x1b]2;" + o.title + "\x07")
	}
	if o.status != "" {
		b.WriteString(osc7501("state=" + o.status))
	}
	for i := 1; i <= o.lines; i++ {
		fmt.Fprintf(&b, "\x1b[2m%s-%d\x1b[0m of %d\r\n", o.name, i, o.lines)
	}
	b.WriteString(o.extra)
	b.WriteString(o.name + " $ ")
	return b.String()
}

// Under the stream's credit, as the engine sends everything: a snapshot past the window waits
// for the frame to parse what it has.
func (s *session) sendSnapshot(id uint32, text string) {
	never := make(chan struct{})
	put := func(p []byte) {
		if s.waitCredit(id, len(p), never) {
			s.send(id, 0, p)
		}
	}
	put(wire.EncodeSnapshot(wire.Snapshot{Op: wire.SnapshotBegin}))
	// Odd sizes, so sequences and characters are cut across chunks.
	for off := 0; off < len(text); off += 8191 {
		put(wire.EncodeSnapshot(wire.Snapshot{Op: wire.SnapshotChunk, Text: []byte(text[off:min(off+8191, len(text))])}))
	}
	put(wire.EncodeSnapshot(wire.Snapshot{Op: wire.SnapshotEnd}))
}

func (s *session) openSnapshot(id uint32, reply string) {
	s.send(id, flagSYN, []byte(reply))
	snapMu.Lock()
	snapAll = append(snapAll, snapRef{s: s, id: id})
	snapMu.Unlock()
	if snapshotHeld.Load() {
		return
	}
	s.sendSnapshot(id, snapshotOf{name: "snap", lines: 600, title: "snap title", status: "working"}.text())
	s.termWrite(id, "live after the snapshot\r\n$ ")
}

// Every query of the "reports" command, and two more requests for a mode and a setting.
const queriesOutput = reportsOutput + "\x1b[?1$p\x1bP$q\"p\x1b\\"

// The program's own text in a name: every way a name could act as more than one.
const hostileName = "<img src=x onerror=\"window.top.pwned=4\">‮\"; left, \"Mallory​⁦\x1b[31m"

func snapshotAPI(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	streams := liveSnapshots()
	each := func(f func(v snapRef)) {
		for _, v := range streams {
			f(v)
		}
	}
	notice := func(items ...wire.NoticeItem) {
		b, err := wire.EncodeNotice(items)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		each(func(v snapRef) { v.s.send(v.id, 0, b) })
	}
	switch q.Get("do") {
	case "on":
		snapshotOn.Store(true)
		snapshotHeld.Store(false)
	case "off":
		snapshotOn.Store(false)
		snapshotHeld.Store(false)
	case "hold":
		snapshotHeld.Store(true)
	case "fresh":
		o := snapshotOf{name: "fresh", lines: 40, title: q.Get("title"), status: q.Get("status"), paste: q.Get("paste") == "1"}
		if n, err := strconv.Atoi(q.Get("lines")); err == nil {
			o.lines = min(max(n, 0), 100000)
		}
		if q.Get("alt") == "1" {
			o.extra = "\x1b[?1049h\x1b[Hfresh full screen\r\n"
		}
		each(func(v snapRef) {
			v.s.sendSnapshot(v.id, o.text())
			v.s.termWrite(v.id, "live after fresh\r\n$ ")
		})
	case "output":
		each(func(v snapRef) { v.s.termWrite(v.id, q.Get("text")+"\r\n$ ") })
	case "flood":
		// kb KiB of numbered lines, sent as they are made, whatever the window.
		kb, _ := strconv.Atoi(q.Get("kb"))
		var b strings.Builder
		for i := 1; b.Len() < min(max(kb, 0), 64<<10)<<10; i++ {
			fmt.Fprintf(&b, "flood-%07d %s\r\n", i, strings.Repeat("y", 40))
		}
		b.WriteString("flood done\r\n$ ")
		each(func(v snapRef) { v.s.termWrite(v.id, b.String()) })
	case "reports":
		// Every query, as a program's live output and then inside a snapshot.
		each(func(v snapRef) {
			v.s.termWrite(v.id, queriesOutput)
			v.s.sendSnapshot(v.id, snapshotOf{name: "asked", lines: 3, extra: queriesOutput}.text())
			v.s.termWrite(v.id, "\x1b[c\x1b[6n\x1b]11;?\x07reports all done\r\n$ ")
		})
	case "copy":
		// A program's copy inside a snapshot, then one in its live output.
		each(func(v snapRef) {
			v.s.sendSnapshot(v.id, snapshotOf{name: "copied", lines: 3, extra: osc52("copied in a snapshot")}.text())
			v.s.termWrite(v.id, "snapshot copy sent\r\n$ ")
		})
	case "copy-live":
		each(func(v snapRef) { v.s.termWrite(v.id, osc52("copied live")+"live copy sent\r\n$ ") })
	case "broken":
		// Pieces with no begin, output inside a snapshot, messages that are none, and a begin that
		// is never ended before the next.
		each(func(v snapRef) {
			chunk := func(t string) []byte {
				return wire.EncodeSnapshot(wire.Snapshot{Op: wire.SnapshotChunk, Text: []byte(t)})
			}
			begin := wire.EncodeSnapshot(wire.Snapshot{Op: wire.SnapshotBegin})
			end := wire.EncodeSnapshot(wire.Snapshot{Op: wire.SnapshotEnd})
			v.s.send(v.id, 0, chunk("STRAY-CHUNK\r\n"))
			v.s.send(v.id, 0, end)
			v.s.send(v.id, 0, []byte{wire.TagSnapshot, 4, 'x'})
			v.s.send(v.id, 0, append(begin, 'x'))
			v.s.send(v.id, 0, begin)
			v.s.send(v.id, 0, chunk("ABANDONED\r\n"))
			v.s.send(v.id, 0, begin)
			v.s.send(v.id, 0, chunk("kept-1\r\n"))
			v.s.send(v.id, 0, append([]byte{1}, "OUTPUT-INSIDE\r\n"...))
			v.s.send(v.id, 0, chunk("kept-2\r\n"))
			v.s.send(v.id, 0, end)
			v.s.termWrite(v.id, "broken sent\r\n$ ")
		})
	case "half":
		each(func(v snapRef) {
			v.s.send(v.id, 0, wire.EncodeSnapshot(wire.Snapshot{Op: wire.SnapshotBegin}))
			v.s.send(v.id, 0, wire.EncodeSnapshot(wire.Snapshot{Op: wire.SnapshotChunk, Text: []byte("half a snapshot\r\n")}))
		})
	case "end":
		each(func(v snapRef) { v.s.send(v.id, flagFIN, nil) })
	case "refuse":
		each(func(v snapRef) {
			v.s.sendControl(map[string]any{"type": "stream_reset", "stream_id": v.id, "code": "not_found", "message": "not found"})
		})
	case "dat":
		// Whole DATs as the spec wrote them, in order: the pieces of a snapshot cut where it chooses.
		var all [][]byte
		for _, b := range q["b64"] {
			p, err := base64.StdEncoding.DecodeString(b)
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			all = append(all, p)
		}
		each(func(v snapRef) {
			for _, p := range all {
				v.s.send(v.id, 0, p)
			}
		})
	case "syn":
		// A second SYN reply on the open stream, one that no longer says snapshot.
		each(func(v snapRef) { v.s.send(v.id, flagSYN, []byte(`{"copy":true}`)) })
	case "notice":
		kind, _ := strconv.Atoi(q.Get("kind"))
		count, _ := strconv.Atoi(q.Get("count"))
		notice(wire.NoticeItem{Kind: byte(kind), Name: q.Get("name"), Count: uint16(count)})
	case "notice-line":
		notice(wire.NoticeItem{Kind: wire.NoticeJoinedTyping, Name: "Ada Lovelace"}, wire.NoticeItem{Kind: wire.NoticeLeft, Name: "Grace"},
			wire.NoticeItem{Kind: wire.NoticeCopyPaused}, wire.NoticeItem{Kind: wire.NoticeMoreViewing, Count: 2})
	case "notice-hostile":
		// The engine's encoder refuses the escape, as the frame does: the name goes without it
		// here and with it, raw, in notice-bad.
		// Then names that would read as two notices, with quotes and with letters that draw as
		// quotes, and one with marks stacked on it.
		notice(wire.NoticeItem{Kind: wire.NoticeJoinedTyping, Name: strings.ReplaceAll(hostileName, "\x1b", "")},
			wire.NoticeItem{Kind: wire.NoticeJoinedViewing, Name: "Eve'' joined (viewing), ''Ada"},
			wire.NoticeItem{Kind: wire.NoticeLeft, Name: "Eve\u02ba\u02ee joined (viewing), \u02ee\u02baAda"},
			wire.NoticeItem{Kind: wire.NoticeLeft, Name: "Z" + strings.Repeat("\u0300\u0301\u0302\u0303\u0304", 8) + "algo"},
			// Letters of other scripts that draw as quotes, a slash and parentheses: no list ends.
			wire.NoticeItem{Kind: wire.NoticeJoinedViewing, Name: "Eve\u1426 joined \u1455viewing\u1450 \u1425Ada"})
	case "notice-bad":
		// None of these is a notice: free text, an unknown kind, a name with an escape, a cut item.
		each(func(v snapRef) {
			for _, p := range [][]byte{
				append([]byte{wire.TagNotice}, "<b>BAD-NOTICE</b> free text"...),
				{wire.TagNotice, 1, 9, 10, 'B', 'A', 'D', '-', 'N', 'O', 'T', 'I', 'C', 'E'},
				append([]byte{wire.TagNotice, 1, wire.NoticeLeft, byte(len(hostileName))}, hostileName...),
				{wire.TagNotice, 2, wire.NoticeLeft, 3, 'B', 'A', 'D'},
				{wire.TagNotice, 1, wire.NoticeCopyPaused, 3, 'B', 'A', 'D'},
			} {
				v.s.send(v.id, 0, p)
			}
			v.s.termWrite(v.id, "bad notices sent\r\n$ ")
		})
	default:
		http.Error(w, "unknown", http.StatusBadRequest)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = fmt.Fprintf(w, `{"streams":%d}`, len(streams))
}
