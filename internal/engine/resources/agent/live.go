// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agent

import "time"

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
	// The agent's own process, by the kernel's word.
	PID int
	// The agent's own id of the conversation, and the folder it began in: its words, not cleaned.
	ID, Cwd string
	State   string
	// When State began, or when the hub first heard of the session if that is later.
	Since time.Time
}

// Live has the shown session of each terminal and pane, in no order.
func (h *Hub) Live() []Live {
	h.mu.Lock()
	defer h.mu.Unlock()
	var out []Live
	for id, t := range h.terms {
		if s := h.shownIn(t); s != nil {
			out = append(out, Live{Terminal: id, PID: s.pid, ID: s.who.ID, Cwd: s.who.Cwd, State: s.does, Since: s.since})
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
