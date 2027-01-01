// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agent

import (
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/peer"
)

// What a live session does, in the words the dashboard has for a terminal's program.
const (
	Idle    = "idle"
	Working = "working"
	Blocked = "blocked" // it waits for a person
)

// Live is the session a terminal shows, as the list of a machine's sessions has it.
type Live struct {
	// A terminal's id, or a pane's key (Config.Pane).
	Terminal string
	// Where the agent itself runs: Terminal, or the pane Terminal follows.
	In string
	// What names the session to a page: random digits, the same for as long as the agent's process
	// runs, whatever conversation it has and however often its link is made anew.
	Key string
	// The agent's own process, by the kernel's word.
	peer.Process
	// Which agent it is, its own id of the conversation, the folder it began in, and what it calls
	// it, "" where it sent no title: its words, not cleaned.
	Agent, ID, Cwd, Title string
	State                 string
	// When State began, or when the hub first heard of the session if that is later.
	Since time.Time
}

// Live has the shown session of each terminal and pane, in no order.
func (h *Hub) Live() []Live {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.live(h.shownIn)
}

// Apart has the shown session of each terminal and pane once, where it runs: a terminal that follows
// a pane has its own here, or none.
func (h *Hub) Apart() []Live {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.live((*terminal).shown)
}

// live is what shown gives of each terminal and pane. The caller holds the hub's lock.
func (h *Hub) live(shown func(*terminal) *session) (out []Live) {
	for id, t := range h.terms {
		if s := shown(t); s != nil {
			out = append(out, Live{Terminal: id, In: s.term, Key: s.key, Process: s.agent, Agent: s.who.Agent, ID: s.who.ID, Cwd: s.who.Cwd, Title: s.title, State: s.does, Since: s.since})
		}
	}
	return out
}

// Watch tells of every change to what Live says, many at once as one. It costs the sessions
// nothing while nobody watches.
func (h *Hub) Watch() (changed <-chan struct{}, stop func()) {
	c := make(chan struct{}, 1)
	h.mu.Lock()
	defer h.mu.Unlock()
	h.watchers[c] = struct{}{}
	return c, func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		delete(h.watchers, c)
	}
}

// changed wakes those who watch. The caller holds the hub's lock.
func (h *Hub) changed() {
	for c := range h.watchers {
		select {
		case c <- struct{}{}:
		default:
		}
	}
}

// called takes what the agent calls the session, in place of what it called it before.
func (s *session) called(title string) {
	s.h.mu.Lock()
	defer s.h.mu.Unlock()
	if title == s.title {
		return
	}
	s.title = title
	if s.live {
		s.h.changed()
	}
}

// doing takes a session's state for the list. The caller holds the hub's lock.
func (s *session) doing(status string) {
	does := Idle
	switch status {
	case "busy":
		does = Working
	case "waiting":
		does = Blocked
	}
	if does == s.does {
		return
	}
	s.does, s.since = does, s.h.now()
	if s.live {
		s.h.changed()
	}
}

// followsOn carries over since when the same conversation, told anew as after a link that broke,
// has done what it does. The caller holds the hub's lock.
func (s *session) followsOn(before []*session) {
	for _, o := range before {
		if o != s && o.live && o.who.ID == s.who.ID && o.does == s.does {
			s.since = o.since
		}
	}
}
