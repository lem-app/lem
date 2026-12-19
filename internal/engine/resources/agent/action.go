// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agent

import (
	"encoding/json"
	"errors"
	"strings"
	"unicode"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	// Actions of one page that have no outcome yet. A message that waits for a long turn's end
	// is one for as long.
	maxWaits = wire.MaxAgentWaits
	// Actions on their way to one link: a plugin that takes none of them is not given more.
	maxOut = 16
	// The actions a link remembers, so that none is taken twice.
	maxSeen   = 4096
	maxQueued = wire.MaxAgentWaits
)

// ErrAction is an action that is none: it has no name of its own to be answered by, or one that
// was given before.
var ErrAction = errors.New("agent: not an action")

// The codes of an outcome that say the action was not done. Only the last leaves it open.
var refusals = []string{"invalid", "unsupported", "gone", "busy", "stopped", "failed", "unknown"}

var actions = []string{"send", "queue", "interrupt"}

// action is what a page wants done, as the plugin is told it.
type action struct {
	Do   string `json:"do"`
	ID   string `json:"id"`
	Text string `json:"text,omitempty"`

	// The session the page showed as it was asked for.
	epoch string
}

type outcome struct {
	Kind string `json:"kind"`
	Re   string `json:"re"`
	OK   bool   `json:"ok"`
	Code string `json:"code,omitempty"`
}

// parseAction reads a page's line. An action with a name and a fault is returned with the code
// it is answered by.
func parseAction(line []byte) (a action, code string, err error) {
	m, err := protocol.ParseStrictObject(line)
	if err != nil {
		return a, "", ErrAction
	}
	text := func(name string) (s string, ok bool) {
		raw := m[name]
		return s, len(raw) > 0 && raw[0] == '"' && json.Unmarshal(raw, &s) == nil
	}
	a.ID, _ = text("id")
	if !validID(a.ID) || len(a.ID) > 64 {
		return a, "", ErrAction
	}
	do, ok := text("do")
	if !ok {
		return a, "invalid", nil
	}
	if !oneOf(do, actions...) {
		return a, "unsupported", nil
	}
	a.Do = do
	want := 3
	if do != "interrupt" {
		want = 4
		words, ok := text("text")
		if a.Text = typed(words); !ok || strings.TrimSpace(a.Text) == "" {
			return a, "invalid", nil
		}
	}
	if a.epoch, ok = text("epoch"); !ok || len(m) != want {
		return a, "invalid", nil
	}
	return a, "", nil
}

// typed is a message as a keyboard could have written it. Anything else that controls a terminal
// is left out: pasted with the rest, it shows nowhere, and Claude Code draws the message in one.
func typed(s string) string {
	s = strings.ReplaceAll(strings.ReplaceAll(s, "\r\n", "\n"), "\r", "\n")
	return strings.Map(func(r rune) rune {
		if unicode.IsControl(r) && r != '\n' && r != '\t' {
			return -1
		}
		return r
	}, s)
}

// link is the way down to one plugin. All but out under the hub's lock.
type link struct {
	out  chan []byte
	seen map[string]struct{}
	// In order, to forget the oldest.
	ids []string
}

func newLink() *link { return &link{out: make(chan []byte, maxOut), seen: map[string]struct{}{}} }

func (l *link) remember(id string) {
	l.seen[id] = struct{}{}
	if l.ids = append(l.ids, id); len(l.ids) > maxSeen {
		delete(l.seen, l.ids[0])
		l.ids = l.ids[1:]
	}
}

// Do hands one action of the page's to the session it names, if that is still the one shown. It
// is written to that session's link once or not at all, and is answered by one outcome, unless
// the page is sent a new start first: whether it was done is then not known.
func (sub *Sub) Do(line []byte) error {
	a, code, err := parseAction(line)
	if err != nil {
		return err
	}
	h := sub.h
	h.mu.Lock()
	defer h.mu.Unlock()
	if sub.err != nil {
		return sub.err
	}
	if _, waits := sub.waits[a.ID]; waits {
		return ErrAction
	}
	s := h.terms[sub.term].shown()
	if s != nil {
		if _, seen := s.link.seen[a.ID]; seen {
			return ErrAction
		}
	}
	switch {
	case code != "":
	case s == nil || s.epoch != a.epoch:
		code = "gone"
	case !oneOf(a.Do, s.can...):
		code = "unsupported"
	case len(sub.waits) >= maxWaits:
		code = "busy"
	default:
		select {
		case s.link.out <- encode(message{T: "do", Conv: s.conv, Do: &a}):
			s.link.remember(a.ID)
			sub.waits[a.ID] = s.link
			return nil
		default:
			code = "busy"
		}
	}
	sub.answer(outcome{Re: a.ID, Code: code})
	return nil
}

func (sub *Sub) answer(o outcome) {
	o.Kind = "outcome"
	sub.put([]any{encode(o)}, true)
}

// outcome takes a plugin's word on an action. It counts for the page that asked this link, and
// for one that still waits.
func (h *Hub) outcome(term string, l *link, o outcome) {
	h.mu.Lock()
	defer h.mu.Unlock()
	t := h.terms[term]
	if t == nil {
		return
	}
	for sub := range t.subs {
		if sub.waits[o.Re] == l {
			delete(sub.waits, o.Re)
			sub.answer(o)
		}
	}
}
