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
	// The agent's own id of the conversation, what it calls it (SetNames; "" while not known),
	// and the folder it began in: the agent's words, not cleaned.
	ID, Name, Cwd string
	State         string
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
			out = append(out, Live{Terminal: id, ID: s.who.ID, Name: s.name, Cwd: s.who.Cwd, State: s.does, Since: s.since})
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

// SetNames gives the live sessions the names their agent has for them, by their ids. One that is
// not in names keeps the name it had.
func (h *Hub) SetNames(names map[string]string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, t := range h.terms {
		for _, s := range t.sessions {
			n, ok := names[s.who.ID]
			if n, _ = cutText(n, maxField); ok && n != s.name {
				s.name = n
				h.changed()
			}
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

// followsOn carries over what the list says of the same conversation told anew, as after a link
// that broke. The caller holds the hub's lock.
func (s *session) followsOn(before []*session) {
	for _, o := range before {
		if o != s && o.live && o.who.ID == s.who.ID {
			s.name = o.name
			if o.does == s.does {
				s.since = o.since
			}
		}
	}
}
