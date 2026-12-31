// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

// The engine's "agent" stream, as the page sees it: one session a terminal, held here, said by a
// spec through /agent (tests/lib/agent.ts) and sent to every page that has the stream open, and
// again, whole, to one that opens it later. Actions a page sends are logged ("agent") and
// answered. Who may open the stream, and where its events come from, is tested in internal/engine.

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
)

// Whether a terminal's SYN reply offers the stream, as the account switch does.
var agentOn atomic.Bool

// Whether terminals carry no files, as the engine answers a guest who may type.
var agentGuest atomic.Bool

// A terminal's SYN reply, with the stream offered where it is.
func withAgent(reply []byte) []byte {
	if !agentOn.Load() || len(reply) == 0 {
		return reply
	}
	if agentGuest.Load() {
		reply = bytes.Replace(reply, []byte(`,"files":true,"folder_checked":true,"read":true,"list":true`), nil, 1)
	}
	return append(bytes.TrimSuffix(reply, []byte("}")), `,"agent":true}`...)
}

type agentItem struct {
	seq    int
	whole  map[string]any
	result map[string]any
}

type agentStream struct {
	s  *session
	id uint32
	// Lines waiting for the page's credit, in order; closed when the stream ends.
	out  chan []byte
	stop chan struct{}
	st   *stream
	// The terminal whose focused pane it follows; "" for one of a session by its key.
	res string
	// Not begun yet: it is told nothing.
	held bool
}

type agentState struct {
	epoch   string
	seq     int
	session any
	can     []any
	order   []string
	items   map[string]*agentItem
	last    map[string]map[string]any // state, commands
	streams map[*agentStream]bool
	hold    bool
	// Bytes a DAT holds at most; what actions are answered with, nil for nothing.
	chunk   int
	outcome map[string]any
	ids     map[string]bool
}

var (
	agentMu sync.Mutex
	agents  = map[string]*agentState{}
	// By terminal, the key of the session in its focused pane. Said of a key, /agent speaks of that
	// session, whatever has the focus.
	agentFocus = map[string]string{}
)

var agentKey = regexp.MustCompile(`^[0-9a-f]{16}$`)

// Under agentMu: what a reading of the terminal is shown.
func agentShown(res string) *agentState {
	if key, ok := agentFocus[res]; ok {
		return agentOf(key)
	}
	return agentOf(res)
}

// Under agentMu: what the stream reads now.
func agentRead(st *stream) *agentState {
	for _, a := range agents {
		for to := range a.streams {
			if to.st == st {
				return a
			}
		}
	}
	return nil
}

func newEpoch() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

// Under agentMu.
func agentOf(res string) *agentState {
	a := agents[res]
	if a == nil {
		a = &agentState{streams: map[*agentStream]bool{}, chunk: 16384, can: []any{}, outcome: map[string]any{"ok": true}, ids: map[string]bool{}}
		a.begin(nil)
		agents[res] = a
	}
	return a
}

func (a *agentState) begin(session any) {
	a.epoch, a.seq, a.session = newEpoch(), 0, session
	a.order, a.items, a.last = nil, map[string]*agentItem{}, map[string]map[string]any{}
}

func (a *agentState) start(resumed bool) map[string]any {
	return map[string]any{"kind": "start", "epoch": a.epoch, "resumed": resumed, "cut": false, "can": a.can, "session": a.session}
}

// All that changed after from, whole, as a page that opens the stream is sent it.
func (a *agentState) since(from int) []map[string]any {
	var out []map[string]any
	for _, id := range a.order {
		it := a.items[id]
		if it.seq <= from {
			continue
		}
		out = append(out, it.whole)
		if it.result != nil {
			out = append(out, it.result)
		}
	}
	for _, e := range a.last {
		if seq, _ := e["seq"].(int); seq > from {
			out = append(out, e)
		}
	}
	return append(out, map[string]any{"kind": "ready"})
}

// Takes one event as the engine would, and gives it its number.
func (a *agentState) take(e map[string]any) {
	a.seq++
	e["seq"] = a.seq
	id := str(e, "id")
	switch str(e, "kind") {
	case "state", "commands", "choices":
		a.last[str(e, "kind")] = e
	case "delta":
		if it := a.items[id]; it != nil {
			whole := map[string]any{}
			for k, v := range it.whole {
				whole[k] = v
			}
			whole["text"], whole["seq"] = str(it.whole, "text")+str(e, "text"), a.seq
			it.whole, it.seq = whole, a.seq
		}
	case "result":
		if it := a.items[id]; it != nil {
			it.result, it.seq = e, a.seq
		}
	case "message", "tool", "question", "approval":
		if it := a.items[id]; it != nil {
			it.whole, it.seq = e, a.seq
			return
		}
		a.order = append(a.order, id)
		a.items[id] = &agentItem{seq: a.seq, whole: e}
	}
}

func agentLines(events ...map[string]any) []byte {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	for _, e := range events {
		_ = enc.Encode(e)
	}
	return b.Bytes()
}

// Under agentMu. Cut every a.chunk bytes, wherever that falls.
func (a *agentState) tell(to *agentStream, b []byte) {
	if to.held {
		return
	}
	for len(b) > 0 {
		n := min(len(b), a.chunk)
		select {
		case to.out <- b[:n:n]:
		default: // more than a spec ever says
		}
		b = b[n:]
	}
}

func (a *agentState) tellAll(b []byte) {
	for to := range a.streams {
		a.tell(to, b)
	}
}

func (s *session) openAgent(id uint32, st *stream) {
	line := map[string]any{"machine": s.c.m.id, "terminal": s.claims.Res, "stream": id, "open": true}
	from, _ := st.syn["from"].(map[string]any)
	if from != nil {
		line["from"] = from
	}
	key, keyed := st.syn["session"].(string)
	if keyed {
		line["session"] = key
	}
	logbook.add("agent", line)
	if !agentOn.Load() {
		s.sendControl(map[string]any{"type": "stream_reset", "stream_id": id, "code": "not_found", "message": "not found"})
		return
	}
	agentMu.Lock()
	defer agentMu.Unlock()
	if keyed && (agents[key] == nil || agents[key].session == nil) {
		s.sendControl(map[string]any{"type": "stream_reset", "stream_id": id, "code": "not_found", "message": "not found"})
		return
	}
	s.send(id, flagSYN, []byte(`{"v":1}`))
	to := &agentStream{s: s, id: id, out: make(chan []byte, 1<<16), stop: make(chan struct{}), st: st}
	go func() {
		for {
			select {
			case b := <-to.out:
				if !s.waitCredit(id, len(b), to.stop) {
					return
				}
				s.send(id, 0, b)
			case <-to.stop:
				return
			}
		}
	}()
	var a *agentState
	if keyed {
		a = agentOf(key)
	} else {
		to.res = s.claims.Res
		a = agentShown(to.res)
	}
	seq, _ := from["seq"].(float64)
	resumed := from != nil && str(from, "epoch") == a.epoch
	if !resumed {
		seq = 0
	}
	a.streams[to], to.held = true, a.hold
	a.tell(to, agentLines(append([]map[string]any{a.start(resumed)}, a.since(int(seq))...)...))
}

func (s *session) agentData(st *stream, flags uint16, payload []byte) {
	if flags&flagSYN != 0 {
		return
	}
	agentMu.Lock()
	defer agentMu.Unlock()
	a := agentRead(st)
	if a == nil {
		return
	}
	st.body.Write(payload)
	for {
		i := bytes.IndexByte(st.body.Bytes(), '\n')
		if i < 0 {
			return
		}
		var do map[string]any
		if json.Unmarshal(st.body.Next(i+1), &do) != nil {
			continue
		}
		logbook.add("agent", map[string]any{"machine": s.c.m.id, "terminal": s.claims.Res, "action": do})
		// An id used before, by any page of the terminal, costs the stream.
		if id := str(do, "id"); id == "" || a.ids[id] {
			for to := range a.streams {
				if to.st == st {
					close(to.stop)
					delete(a.streams, to)
					s.sendControl(map[string]any{"type": "stream_reset", "stream_id": to.id, "code": "invalid_argument", "message": "id"})
				}
			}
			return
		}
		a.ids[str(do, "id")] = true
		if a.outcome == nil {
			continue
		}
		out := map[string]any{"kind": "outcome", "re": do["id"]}
		for k, v := range a.outcome {
			out[k] = v
		}
		if code := a.refuses(do); code != "" {
			out = map[string]any{"kind": "outcome", "re": do["id"], "ok": false, "code": code}
		}
		for to := range a.streams {
			if to.st == st {
				a.tell(to, agentLines(out))
			}
		}
	}
}

// Why the engine would take no such action, whatever the spec answers with.
func (a *agentState) refuses(do map[string]any) string {
	members := map[string]int{"send": 4, "queue": 4, "interrupt": 3, "decide": 5}
	n, known := members[str(do, "do")]
	// An approval's answer may have words with it.
	if _, words := do["comment"]; words && str(do, "do") == "decide" {
		n = 6
	}
	if text := strings.TrimSpace(str(do, "text")); !known || len(do) != n || str(do, "epoch") == "" || (n == 4 && text == "") {
		return "invalid"
	}
	if str(do, "epoch") != a.epoch {
		return "gone"
	}
	return ""
}

func agentReset() {
	agentOn.Store(false)
	agentMu.Lock()
	defer agentMu.Unlock()
	for _, a := range agents {
		for to := range a.streams {
			close(to.stop)
		}
	}
	agents, agentFocus = map[string]*agentState{}, map[string]string{}
}

// /agent?terminal=…&do=…:
//
//	on, off   offer the stream to terminals opened from now on, or not
//	session   the body, a session object or null, begins: a new epoch, nothing held
//	can       the body, a list: the actions taken, from the next start
//	say       the body's events, one a line and without seq, held and sent
//	chunk     n: bytes a DAT holds at most from now on
//	outcome   the body answers every action from now on; null answers none
//	break     code: every open stream is reset with it; forget=1: in a new epoch, all still held
//	hold      the body true: streams opened from now on begin at the body false
//	end       every open stream ends, as with its terminal
//	focus     the body, a session's key: the terminal's focused pane is that session's now; empty,
//	          the terminal has no panes, and one session at a time
func agentAPI(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	body, _ := io.ReadAll(io.LimitReader(r.Body, 64<<20))
	agentMu.Lock()
	defer agentMu.Unlock()
	a := agentOf(q.Get("terminal"))
	bad := func(err error) bool {
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
		}
		return err != nil
	}
	finish := func(last func(*agentStream)) {
		for to := range a.streams {
			close(to.stop)
			last(to)
			delete(a.streams, to)
		}
	}
	switch q.Get("do") {
	case "on", "off":
		agentOn.Store(q.Get("do") == "on")
		agentGuest.Store(false)
	case "guest":
		agentGuest.Store(true)
	case "session":
		var session any
		if bad(json.Unmarshal(body, &session)) {
			return
		}
		a.begin(session)
		a.tellAll(agentLines(append([]map[string]any{a.start(false)}, a.since(0)...)...))
	case "can":
		if bad(json.Unmarshal(body, &a.can)) {
			return
		}
	case "say":
		var events []map[string]any
		for _, l := range strings.Split(strings.TrimSpace(string(body)), "\n") {
			var e map[string]any
			if bad(json.Unmarshal([]byte(l), &e)) {
				return
			}
			events = append(events, e)
		}
		for _, e := range events {
			a.take(e)
		}
		a.tellAll(agentLines(events...))
	case "chunk":
		n, err := strconv.Atoi(q.Get("n"))
		if bad(err) {
			return
		}
		a.chunk = max(1, min(n, 16384))
	case "outcome":
		a.outcome = nil
		if bad(json.Unmarshal(body, &a.outcome)) {
			return
		}
	case "break":
		if q.Get("forget") == "1" {
			a.epoch = newEpoch()
		}
		code := q.Get("code")
		finish(func(to *agentStream) {
			to.s.sendControl(map[string]any{"type": "stream_reset", "stream_id": to.id, "code": code, "message": strings.ReplaceAll(code, "_", " ")})
		})
	case "focus":
		was, key := agentShown(q.Get("terminal")), string(body)
		if key == "" {
			delete(agentFocus, q.Get("terminal"))
			break
		}
		if !agentKey.MatchString(key) {
			http.Error(w, "focus: a session's key", http.StatusBadRequest)
			return
		}
		agentFocus[q.Get("terminal")] = key
		now := agentShown(q.Get("terminal"))
		for to := range was.streams {
			if to.res == q.Get("terminal") && now != was {
				delete(was.streams, to)
				now.streams[to] = true
				now.tell(to, agentLines(append([]map[string]any{now.start(false)}, now.since(0)...)...))
			}
		}
	case "hold":
		if bad(json.Unmarshal(body, &a.hold)) {
			return
		}
		for to := range a.streams {
			if to.held && !a.hold {
				to.held = false
				a.tell(to, agentLines(append([]map[string]any{a.start(false)}, a.since(0)...)...))
			}
		}
	case "end":
		finish(func(to *agentStream) { to.s.send(to.id, flagFIN, nil) })
	default:
		http.Error(w, "do: on, off, guest, session, can, say, chunk, outcome, break, focus, hold or end", http.StatusBadRequest)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
