// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agent

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/peer"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// What may wait for a page beyond what it was sent at its start. One that falls further behind
// is let go, and asks again from where it was.
const maxBehind = wire.MaxAgentBehind

var (
	// ErrOff ends a page's reading when the account may not have the agent view any more.
	ErrOff = errors.New("agent: off")
	// ErrBehind ends the reading of a page that does not take what it is sent.
	ErrBehind = errors.New("agent: the page is too far behind")
	// ErrClosed is what Next gives after Close.
	ErrClosed = errors.New("agent: closed")

	errOrder = errors.New("event out of order")
)

// Hub has the sessions of this machine's terminals and the pages that read them.
type Hub struct {
	on func() bool
	// Set before any session begins, never changed: who is told that a session calls for its
	// terminal's owner, and the clock that decides when.
	attention func(term, why string)
	pusher    Pusher
	now       func() time.Time
	after     func(time.Duration, func()) (stop func())

	mu    sync.Mutex
	terms map[string]*terminal
	// Who is told that the list of live sessions changed (Watch).
	watchers map[chan struct{}]struct{}
}

// terminal is what the hub has of one terminal, or of one pane of a terminal multiplexer: an
// agent in a pane is in no terminal's session. The session linked last is the one shown; when it
// ends, the one before it is.
type terminal struct {
	sessions []*session
	subs     map[*Sub]struct{}
	// The pane whose session this terminal shows before its own, while its multiplexer has that
	// pane in focus; "" for none (Follow).
	follow string
	// When the pages last started again because the pane shown changed: a press meant for the
	// session shown before can land on the new one's card in the same place.
	moved time.Time
}

// clock is the time, as the hub reads it; a test sets it.
var clock = time.Now

// NewHub makes a hub that passes on nothing while on says no.
func NewHub(on func() bool) *Hub {
	return &Hub{on: on, terms: map[string]*terminal{}, watchers: map[chan struct{}]struct{}{}, now: time.Now, after: func(d time.Duration, f func()) func() {
		t := time.AfterFunc(d, f)
		return func() { t.Stop() }
	}}
}

// A person at the terminal answers within moments, and a short turn is over before anyone has
// looked away: neither is worth a phone's buzz.
const (
	WaitedBeforeAttention = 10 * time.Second
	TurnWorthAttention    = 30 * time.Second
)

// Why a session calls for its terminal's owner.
const (
	NeedsYou = "needs_you"
	Done     = "done"
)

// OnAttention sets who is told when a terminal's shown session has waited for an approval or
// an answer for WaitedBeforeAttention, or has ended a turn longer than TurnWorthAttention. It is
// told the terminal and which of the two, never anything the session said. Call it before the
// hub serves.
func (h *Hub) OnAttention(f func(term, why string)) { h.attention = f }

// tell runs outside the hub's lock: the one told may write to a socket.
func (h *Hub) tell(term, why string) {
	if h.attention != nil && h.on() {
		go h.attention(term, why)
	}
}

// attend follows a live session's states for what its owner is to be told. The caller holds the
// hub's lock.
func (s *session) attend(e *Event) {
	h := s.h
	waiting := e.Status == "waiting"
	if waiting != s.waiting {
		s.waiting = waiting
		s.unwait()
		if waiting {
			s.waitGen++
			gen := s.waitGen
			s.stopWait = h.after(WaitedBeforeAttention, func() {
				h.mu.Lock()
				defer h.mu.Unlock()
				// Still the same wait, of the session the terminal's pages show.
				if t := h.terms[s.term]; t != nil && s.waiting && s.waitGen == gen && t.shown() == s {
					h.tell(s.term, NeedsYou)
				}
			})
		}
	}
	switch {
	case e.Status != "idle":
		if s.turnFrom.IsZero() {
			s.turnFrom = h.now()
		}
	case len(e.Queue) == 0:
		// With messages still queued the work goes on: the turn that matters ends with the last.
		from := s.turnFrom
		s.turnFrom = time.Time{}
		if t := h.terms[s.term]; !from.IsZero() && h.now().Sub(from) > TurnWorthAttention && t != nil && t.shown() == s {
			h.tell(s.term, Done)
		}
	}
}

// unwait ends a wait's count. The caller holds the hub's lock.
func (s *session) unwait() {
	s.waitGen++
	if s.stopWait != nil {
		s.stopWait()
		s.stopWait = nil
	}
}

// item is a message, or a tool's call with its result.
type item struct {
	seq    uint64
	ev     Event
	result *Event
	// The text of a message still being written.
	buf  []byte
	size int
}

// session is one link's account of its agent. All under the hub's lock.
type session struct {
	h    *Hub
	term string
	link *link
	// What the plugin calls the conversation, and the actions it takes in it.
	conv uint64
	can  []string

	// Its history is whole, and pages may read it.
	live  bool
	who   Session
	epoch string
	cut   bool
	seq   uint64
	size  int
	// In order of arrival; dropped from the front.
	order []*item
	byID  map[string]*item
	state *Event
	// What the session last said it has; each is whole.
	commands, choices *Event

	// For telling the owner (attend): whether it waits, which wait it is, and when the turn
	// under way began; zero for none.
	waiting  bool
	waitGen  uint64
	stopWait func()
	turnFrom time.Time

	// For the list of live sessions (Live).
	key   string
	agent peer.Process
	title string
	does  string
	since time.Time
}

func (h *Hub) terminal(id string) *terminal {
	t := h.terms[id]
	if t == nil {
		t = &terminal{subs: map[*Sub]struct{}{}}
		h.terms[id] = t
	}
	return t
}

func (h *Hub) tidy(id string) {
	if t := h.terms[id]; t != nil && len(t.sessions) == 0 && len(t.subs) == 0 && t.follow == "" {
		delete(h.terms, id)
	}
}

// shown is the session a terminal's pages read; nil for none.
func (t *terminal) shown() *session {
	for i := len(t.sessions) - 1; i >= 0; i-- {
		if t.sessions[i].live {
			return t.sessions[i]
		}
	}
	return nil
}

// shownIn is the session the pages of t read: that of the pane t follows, else its own.
func (h *Hub) shownIn(t *terminal) *session {
	if t.follow != "" {
		if p := h.terms[t.follow]; p != nil {
			if s := p.shown(); s != nil {
				return s
			}
		}
	}
	return t.shown()
}

// keyed is the live session of key, wherever it runs; nil for none.
func (h *Hub) keyed(key string) *session {
	for _, t := range h.terms {
		for i := len(t.sessions) - 1; i >= 0; i-- {
			if s := t.sessions[i]; s.live && s.key == key {
				return s
			}
		}
	}
	return nil
}

// Where is the terminal or pane that the session of key runs in, and its agent's process.
func (h *Hub) Where(key string) (in string, agent peer.Process, ok bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.keyed(key)
	if s == nil {
		return "", peer.Process{}, false
	}
	return s.term, s.agent, true
}

// shownTo is the session page sub reads: the one it named, else what its terminal shows.
func (h *Hub) shownTo(sub *Sub) *session {
	if sub.key != "" {
		return h.keyed(sub.key)
	}
	return h.shownIn(h.terms[sub.term])
}

// reshow sends each page that reads another session now that one from its start.
func (h *Hub) reshow() {
	for _, t := range h.terms {
		for sub := range t.subs {
			if s := h.shownTo(sub); s != sub.shows {
				// The page takes what it asked for and had no answer to as not known.
				clear(sub.waits)
				sub.shows = s
				sub.put(sub.snapshot(s, "", 0), false)
			}
		}
	}
}

// Follow has each terminal of terms show the session of pane key before its own, "" for none: its
// multiplexer has that pane in focus. Their pages start again when what they read changes, so an
// action asked for the session shown before goes nowhere: it names that session's epoch.
func (h *Hub) Follow(key string, terms ...string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, term := range terms {
		t := h.terminal(term)
		if t.follow != key {
			was := h.shownIn(t)
			t.follow = key
			if h.shownIn(t) != was {
				h.changed()
				t.moved = clock()
			}
		}
		h.tidy(term)
	}
	h.reshow()
}

// begin adds a session to a terminal: its history follows, then goLive.
func (h *Hub) begin(term string, l *link, m message) *session {
	h.mu.Lock()
	defer h.mu.Unlock()
	s := &session{h: h, term: term, link: l, conv: m.Conv, can: []string{}, who: *m.Session, epoch: digits(), cut: m.Cut, byID: map[string]*item{},
		does: Idle, since: h.now()}
	if l != nil {
		s.agent, s.key = l.agent, l.key
	}
	for _, do := range takes {
		if oneOf(do, m.Can...) {
			s.can = append(s.can, do)
		}
	}
	t := h.terminal(term)
	t.sessions = append(t.sessions, s)
	return s
}

func (s *session) end() {
	h := s.h
	h.mu.Lock()
	defer h.mu.Unlock()
	t := h.terms[s.term]
	if t == nil {
		return
	}
	s.waiting = false
	s.unwait()
	for i, o := range t.sessions {
		if o == s {
			t.sessions = append(t.sessions[:i:i], t.sessions[i+1:]...)
			break
		}
	}
	h.reshow()
	h.tidy(s.term)
	if s.live {
		h.changed()
	}
}

// digits are 16 random hexadecimal ones.
func digits() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

// goLive shows the session to the terminal's pages.
func (s *session) goLive() error {
	s.h.mu.Lock()
	defer s.h.mu.Unlock()
	if s.live {
		return errOrder
	}
	if t := s.h.terms[s.term]; t != nil {
		s.followsOn(t.sessions)
	}
	s.live = true
	s.h.reshow()
	s.h.changed()
	return nil
}

// snapshot is what a page is sent first: everything, or what changed since it was sent seq of
// the same epoch. Its lines are still to be encoded, so that a long session neither holds the
// hub up nor is in memory once more for every page that opens it. A page that is not the
// owner's is not told that the session takes decisions: it does not, from that page.
func (sub *Sub) snapshot(s *session, epoch string, seq uint64) []any {
	st := start{Kind: "start", Can: []string{}, Epoch: "0000000000000000"}
	if s == nil {
		return []any{st, Event{Kind: "ready"}}
	}
	st.Epoch, st.Cut, st.Session = s.epoch, s.cut, &pageSession{Session: s.who}
	if sub.owner {
		st.Session.Key = s.key
	}
	// Only a page that may send files is told that the session takes them, and only the owner's
	// that it takes decisions, a model and commands.
	for _, do := range s.can {
		if (do != "attach" || sub.offer) && (!oneOf(do, ownersOnly...) || sub.owner) {
			st.Can = append(st.Can, do)
		}
	}
	st.Resumed = epoch == s.epoch && seq <= s.seq
	if !st.Resumed {
		seq = 0
	}
	out := []any{st}
	for _, it := range s.order {
		if it.seq > seq {
			out = append(out, it.lines()...)
		}
	}
	for _, e := range []*Event{s.commands, s.choices, s.state} {
		if e != nil && e.Seq > seq {
			out = append(out, *e)
		}
	}
	return append(out, Event{Kind: "ready"})
}

func (it *item) lines() []any {
	ev := it.ev
	ev.Seq = it.seq
	if it.buf != nil {
		t := string(it.buf)
		ev.Text = &t
	}
	out := []any{ev}
	if it.result != nil {
		r := *it.result
		r.Seq = it.seq
		out = append(out, r)
	}
	return out
}

// event takes one checked event of the plugin's.
func (s *session) event(e Event) error {
	h := s.h
	h.mu.Lock()
	defer h.mu.Unlock()
	s.seq++
	e.Seq = s.seq
	switch e.Kind {
	case "state":
		s.state = &e
		s.doing(e.Status)
		// Only what happens now: a history being read in tells of waits long over.
		if s.live {
			s.attend(&e)
		}
	case "commands":
		// Nor a command no page may run.
		commands := []Command{}
		for _, c := range *e.Commands {
			if !changesAsking(c.Name) {
				commands = append(commands, c)
			}
		}
		e.Commands = &commands
		s.commands = &e
	case "choices":
		// A page offers what it is told: a mode no page may set is not told.
		modes := []Choice{}
		for _, c := range *e.Modes {
			if oneOf(c.Name, settableModes[s.who.Agent]...) {
				modes = append(modes, c)
			}
		}
		e.Modes = &modes
		s.choices = &e
	case "message", "tool", "question", "approval":
		it := s.byID[e.ID]
		if it == nil {
			it = &item{}
			s.byID[e.ID] = it
			s.order = append(s.order, it)
		} else if it.ev.Kind != e.Kind {
			return errOrder
		} else if it.answered() {
			// Once answered or gone, a card stays so: none is offered twice.
			return nil
		} else if (e.Kind == "question" || e.Kind == "approval") && !sameCard(it.ev, e) {
			// A card's id names what it asks: an answer given to what was shown must never reach
			// something else under the same name.
			return errOrder
		}
		it.seq, it.ev, it.buf = e.Seq, e, nil
		if e.Kind == "message" && !*e.Done {
			it.buf = []byte(*e.Text)
		}
		s.weigh(it)
	case "delta":
		it := s.byID[e.ID]
		if it == nil {
			// Of an item dropped for room, or before the history began.
			return nil
		}
		if it.ev.Kind != "message" || it.buf == nil {
			return errOrder
		}
		if it.ev.Cut {
			return nil
		}
		it.seq = e.Seq
		if room := maxText - len(it.buf); len(*e.Text) > room {
			t, _ := cutText(*e.Text, room)
			it.buf = append(it.buf, t...)
			it.ev.Cut = true
			s.weigh(it)
			s.pass(it.lines()...)
			return nil
		}
		it.buf = append(it.buf, *e.Text...)
		s.weigh(it)
	case "result":
		it := s.byID[e.ID]
		if it == nil {
			return nil
		}
		if it.ev.Kind != "tool" {
			return errOrder
		}
		it.seq, it.result, it.ev.State = e.Seq, &e, e.State
		s.weigh(it)
	}
	s.pass(e)
	return nil
}

// sameCard says whether two of a card's events ask the same: all but how it was answered.
func sameCard(was, now Event) bool {
	strip := func(e Event) []byte {
		e.Seq, e.At, e.State, e.By, e.Answers = 0, 0, "", "", nil
		return encode(e)
	}
	return string(strip(was)) == string(strip(now))
}

// answered says whether it is a card that is no longer open.
func (it *item) answered() bool {
	return (it.ev.Kind == "question" || it.ev.Kind == "approval") && it.ev.State != "open"
}

// weigh counts item it anew and drops the oldest items past the session's bounds.
func (s *session) weigh(it *item) {
	n := itemCost + len(it.buf) + len(it.ev.Input)
	if it.ev.Kind == "question" || it.ev.Kind == "approval" {
		n += len(encode(it.ev))
	}
	if it.buf == nil && it.ev.Text != nil {
		n += len(*it.ev.Text)
	}
	if it.result != nil {
		n += len(*it.result.Text) + patchSize(it.result.Patch)
	}
	s.size += n - it.size
	it.size = n
	for len(s.order) > 1 && (s.size > maxSession || len(s.order) > maxItems) {
		old := s.order[0]
		s.order[0] = nil
		s.order = s.order[1:]
		delete(s.byID, old.ev.ID)
		s.size -= old.size
		s.cut = true
	}
}

// pass sends lines to the pages that read this session.
func (s *session) pass(lines ...any) {
	if !s.live {
		return
	}
	encoded := false
	for _, t := range s.h.terms {
		for sub := range t.subs {
			if sub.shows != s {
				continue
			}
			if !encoded {
				for i, l := range lines {
					lines[i] = encode(l)
				}
				encoded = true
			}
			sub.put(lines, true)
		}
	}
}

// Sub is one page's reading of a terminal's agent, or of the one session it named by its key: that
// one is read for as long as it lasts, whatever the terminal shows.
type Sub struct {
	h    *Hub
	term string
	key  string
	wake chan struct{}
	done chan struct{}

	// Under the hub's lock. The session the page was last sent, nil for none.
	shows *session
	// Each is a line, or what makes one.
	lines []any
	// How many lines at the front are a session's start, and the bytes of the rest.
	first, behind int
	// The page's actions that have no outcome yet, and the link each went to.
	waits map[string]*link
	err   error

	// What says, for each action that names files, whether they may go with it: "" when they
	// may, else the outcome's code. None: no files. offer: the page is told the session takes them.
	attach Attach
	offer  bool
	// The page is the terminal's owner's, who alone answers what the agent asks.
	owner bool
}

// Attach checks the files an action names, for its page, as it comes: "" when they may go with
// it, else the code of the outcome that refuses it.
type Attach func(paths []string) (code string)

// Subscribe opens a page's reading of terminal term, from what it was last sent: epoch "" for
// everything. Its actions name no files. owner is whether the page is the terminal owner's.
func (h *Hub) Subscribe(term, epoch string, seq uint64, owner bool) *Sub {
	return h.SubscribeAttach(term, "", epoch, seq, nil, owner)
}

// SubscribeAttach is Subscribe for a page whose actions may name files, each checked by attach.
// owner is whether the page is the terminal owner's: only that page is told the session takes
// files, and only it may decide. key is the session the page named, "" for what the terminal shows.
func (h *Hub) SubscribeAttach(term, key, epoch string, seq uint64, attach Attach, owner bool) *Sub {
	h.mu.Lock()
	defer h.mu.Unlock()
	t := h.terminal(term)
	sub := &Sub{h: h, term: term, key: key, wake: make(chan struct{}, 1), done: make(chan struct{}), waits: map[string]*link{},
		attach: attach, offer: owner && attach != nil, owner: owner}
	t.subs[sub] = struct{}{}
	sub.shows = h.shownTo(sub)
	sub.put(sub.snapshot(sub.shows, epoch, seq), false)
	return sub
}

// put adds lines for the page, counted against what may wait for it or, for a session's start,
// in place of all that still waits.
func (sub *Sub) put(lines []any, counted bool) {
	if sub.err != nil {
		return
	}
	if !counted {
		sub.lines, sub.first, sub.behind = lines, len(lines), 0
	} else {
		for _, l := range lines {
			sub.behind += len(l.([]byte))
		}
		sub.lines = append(sub.lines, lines...)
		if sub.behind > maxBehind {
			sub.lines, sub.err = nil, ErrBehind
		}
	}
	select {
	case sub.wake <- struct{}{}:
	default:
	}
}

// Next waits for lines for the page.
func (sub *Sub) Next() ([]byte, error) {
	for {
		sub.h.mu.Lock()
		if sub.err != nil {
			err := sub.err
			sub.h.mu.Unlock()
			return nil, err
		}
		if len(sub.lines) > 0 {
			l := sub.lines[0]
			sub.lines[0] = nil
			sub.lines = sub.lines[1:]
			if sub.first > 0 {
				sub.first--
			} else {
				sub.behind -= len(l.([]byte))
			}
			sub.h.mu.Unlock()
			if !sub.h.on() {
				return nil, ErrOff
			}
			if b, ok := l.([]byte); ok {
				return b, nil
			}
			return encode(l), nil
		}
		sub.h.mu.Unlock()
		<-sub.wake
	}
}

// Done is closed when the reading was ended by Close, or by the switch.
func (sub *Sub) Done() <-chan struct{} { return sub.done }

// Close ends the reading; it may be called more than once.
func (sub *Sub) Close() { sub.fail(ErrClosed) }

func (sub *Sub) fail(err error) {
	sub.h.mu.Lock()
	defer sub.h.mu.Unlock()
	if sub.err == nil {
		sub.err = err
	}
	sub.lines, sub.shows = nil, nil
	if t := sub.h.terms[sub.term]; t != nil {
		if _, there := t.subs[sub]; there {
			delete(t.subs, sub)
			close(sub.done)
		}
		sub.h.tidy(sub.term)
	}
	select {
	case sub.wake <- struct{}{}:
	default:
	}
}

// off ends every page's reading: the account may not have the agent view any more.
func (h *Hub) off() {
	h.mu.Lock()
	h.changed()
	var subs []*Sub
	for _, t := range h.terms {
		for sub := range t.subs {
			subs = append(subs, sub)
		}
	}
	h.mu.Unlock()
	for _, sub := range subs {
		sub.fail(ErrOff)
	}
}
