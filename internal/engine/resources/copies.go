// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import "time"

const (
	// The frame writes at most one copy every 250 ms; a program that makes them faster
	// only loses copies.
	CopyRate  = 4
	CopyBurst = 4
	// A copy is the user's only just after the user typed.
	CopyInputWindow = 4 * time.Second
)

// A typist who reconnects within it costs no pause and resume.
var copyResumeDelay = 3 * time.Second

// While a guest who can type is attached, and a moment after, no copy goes to anyone.
func (m *Manager) copiesPaused(id string) bool {
	m.cpMu.Lock()
	defer m.cpMu.Unlock()
	return m.typists[id] > 0 || m.resuming[id] != nil
}

// The frame counts only the user's own acts as input; a program that queries the terminal
// would otherwise keep the watch reading for as long as it runs. What could be a key counts.
func userInput(p []byte) bool {
	for len(p) > 0 {
		n := notUserInput(p)
		if n == 0 {
			return true
		}
		p = p[n:]
	}
	return false
}

// ESC [ 1 ; m R is not skipped as a cursor report: it is also F3 with modifier m.
func notUserInput(p []byte) int {
	if len(p) < 3 || p[0] != 0x1b {
		return 0
	}
	switch p[1] {
	case ']', 'P':
		return stringReply(p)
	case '[':
	default:
		return 0
	}
	if p[2] == 'M' {
		if len(p) < 6 {
			return 0
		}
		if b := int(p[3]) - 32; b >= 0 && b&(32|64) != 0 {
			return 6
		}
		return 0
	}
	i, lead := 2, byte(0)
	if c := p[i]; c == '<' || c == '?' || c == '>' || c == '=' {
		lead = c
		i++
	}
	var params []int
	cur, num := 0, false
	for ; i < len(p) && i < 64; i++ {
		c := p[i]
		if c >= '0' && c <= '9' {
			cur, num = min(cur*10+int(c-'0'), 1<<20), true
			continue
		}
		if c == ';' {
			params, cur, num = append(params, cur), 0, false
			continue
		}
		break
	}
	if num {
		params = append(params, cur)
	}
	inter := byte(0)
	if i < len(p) && p[i] >= 0x20 && p[i] <= 0x2f {
		inter = p[i]
		i++
	}
	if i >= len(p) || p[i] < 0x40 || p[i] > 0x7e {
		return 0
	}
	final, n := p[i], i+1
	reply := false
	switch {
	case lead == '<' && inter == 0 && (final == 'M' || final == 'm'):
		reply = len(params) == 3 && params[0]&(32|64) != 0
	case inter == '$' && final == 'y':
		reply = lead == 0 || lead == '?'
	case inter != 0:
	case final == 'R':
		reply = len(params) == 2 && (lead == '?' || lead == 0 && !(params[0] == 1 && params[1] >= 2 && params[1] <= 16))
	case final == 'n':
		reply = lead == 0 && len(params) == 1 && params[0] == 0
	case final == 'c':
		reply = lead == '?' || lead == '>'
	case final == 't':
		reply = lead == 0 && len(params) >= 1
	case final == 'I', final == 'O':
		reply = lead == 0 && len(params) == 0
	}
	if !reply {
		return 0
	}
	return n
}

func stringReply(p []byte) int {
	for i := 2; i < len(p) && i < 4096; i++ {
		switch {
		case p[i] == 0x07 && p[1] == ']':
			return i + 1
		case p[i] == 0x1b:
			if i+1 < len(p) && p[i+1] == '\\' {
				return i + 2
			}
			return 0
		case p[i] < 0x20:
			return 0
		}
	}
	return 0
}

// With someone else typing, a copy the owner's keystroke let through could come from
// the typist's program.
func (m *Manager) pauseCopies(id string) bool {
	m.cpMu.Lock()
	defer m.cpMu.Unlock()
	m.typists[id]++
	if m.typists[id] > 1 {
		return false
	}
	if t := m.resuming[id]; t != nil {
		t.Stop()
		delete(m.resuming, id)
		return false
	}
	return true
}

func (m *Manager) resumeCopies(id string) {
	m.cpMu.Lock()
	defer m.cpMu.Unlock()
	if m.typists[id]--; m.typists[id] > 0 {
		return
	}
	delete(m.typists, id)
	if m.cpClosed {
		return
	}
	var t *time.Timer
	t = time.AfterFunc(copyResumeDelay, func() {
		m.cpMu.Lock()
		defer m.cpMu.Unlock()
		if m.resuming[id] == t {
			delete(m.resuming, id)
		}
	})
	m.resuming[id] = t
}

func (m *Manager) closeCopies() {
	m.cpMu.Lock()
	defer m.cpMu.Unlock()
	m.cpClosed = true
	for id, t := range m.resuming {
		t.Stop()
		delete(m.resuming, id)
	}
}
