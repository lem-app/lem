// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"bytes"
	"cmp"
	"encoding/json"
	"path"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/lem-app/lem/internal/engine/resources/agent"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The machine's live agent sessions, for its owner's own pages: which terminals have one, what it
// is called, its folder, and whether it works, waits for a person or is idle. Nothing it was asked
// or said. A title is a summary of a conversation and a folder's name may tell as much, so neither
// is ever logged, written to a file or sent to the control plane.

// SessionRow is a session in the list: one terminal's, or, in a list of every pane, one of its own,
// with its key (agent.Live) and every terminal that shows it, Terminal the first.
type SessionRow struct {
	Session   string   `json:"session,omitempty"`
	Terminal  string   `json:"terminal"`
	Terminals []string `json:"terminals,omitempty"`
	Title     string   `json:"title"`
	Folder    string   `json:"folder"`
	// agent.Idle, agent.Working or agent.Blocked.
	State string `json:"state"`
	// When that began, in milliseconds since 1970 by the machine's clock.
	Since int64 `json:"since"`
}

type sessionList struct {
	Sessions []SessionRow `json:"sessions"`
	// There are sessions past what is given.
	More bool `json:"more"`
	// The agents set up on the machine, by the names their sessions have.
	Agents []string `json:"agents,omitempty"`
}

const (
	// The least time between two lists to one page.
	sessionsFloor = 500 * time.Millisecond
	// How often a list is made anew with nothing told: Claude Code's titles change without a word to the engine.
	sessionsEvery = 3 * time.Second
	// How long a title is kept over a file that is caught half written each time.
	titleKept = 10 * time.Second
)

// SessionsPage is one page's reading of the list.
type SessionsPage struct {
	m       *Manager
	l       lease
	ref     protocol.Ref
	every   bool
	changed <-chan struct{}
	done    chan struct{}
	close   func()

	// The last list sent, and when one was last made.
	last   []byte
	at     time.Time
	titles map[agentRun]title

	// The terminals followed for this page, and what ends each (followPanes).
	followMu sync.Mutex
	follows  map[string]func()
}

// agentRun is a session in the process that has it. The one alone does not say which file a title
// came from: a session taken up again has its old id in a new process.
type agentRun struct {
	pid int
	id  string
}

type title struct {
	text string
	read time.Time
}

// OpenSessions opens the list for the owner's permit to list the machine's sessions, ref the
// machine, or for the owner's typing permit of any one of its terminals, ref: whoever has that can
// type in the terminal, and so ask the machine all of this. Anyone else, a guest who may type
// included, is refused as if ref did not exist, and so is everyone while the switch is off. every asks
// for the session of each pane of a terminal multiplexer, and not of the one in focus alone.
func (m *Manager) OpenSessions(l *protocol.ConnectionLease, ref protocol.Ref, every bool) (*SessionsPage, error) {
	return m.openSessions(l, ref, every)
}

func (m *Manager) openSessions(l lease, ref protocol.Ref, every bool) (*SessionsPage, error) {
	if !m.agentView() {
		return nil, resource.NotFound()
	}
	act, kind := listing(ref)
	g, err := m.ownerMay(l, act, ref, kind)
	m.logAdmission(g, act, ref, err)
	if err != nil {
		return nil, err
	}
	changed, unwatch := m.agents.Watch()
	p := &SessionsPage{m: m, l: l, ref: ref, every: every, changed: changed, done: make(chan struct{}), follows: map[string]func(){}}
	p.close = sync.OnceFunc(func() {
		close(p.done)
		unwatch()
		p.setPanes(nil)
	})
	unregister, ok := m.register(ref.ID, p.close)
	if !ok {
		p.close()
		return nil, resource.NotFound()
	}
	go func() {
		select {
		case <-l.Done():
		case <-p.done:
		}
		p.close()
		unregister()
	}()
	return p, nil
}

// listing is what a permit for ref must allow to be told the list.
func listing(ref protocol.Ref) (protocol.Action, resource.Kind) {
	if ref.Kind == resource.KindMachine {
		return protocol.ActSessionsList, resource.KindMachine
	}
	return protocol.ActTerminalAttach, resource.KindTerminal
}

func (p *SessionsPage) Done() <-chan struct{} { return p.done }

// Close ends the reading; it may be called more than once.
func (p *SessionsPage) Close() { p.close() }

// Next is the list, on a line of its own: at once the first time, then whenever it is another than
// the last, and no sooner than sessionsFloor after it. A page that is slow to take one is given
// the newest next, so nothing piles up for it. Who may is asked anew each time.
func (p *SessionsPage) Next() ([]byte, error) {
	for {
		if p.last != nil {
			again := time.NewTimer(sessionsEvery)
			select {
			case <-p.done:
			case <-again.C:
			case <-p.changed:
				select {
				case <-p.done:
				case <-time.After(sessionsFloor - time.Since(p.at)):
				}
			}
			again.Stop()
		}
		select {
		case <-p.done:
			return nil, agent.ErrClosed
		default:
		}
		p.followPanes()
		act, kind := listing(p.ref)
		if _, err := p.m.ownerMay(p.l, act, p.ref, kind); err != nil || !p.m.agentView() {
			return nil, agent.ErrOff
		}
		p.at = time.Now()
		if line := p.line(); !bytes.Equal(line, p.last) {
			p.last = line
			return line, nil
		}
	}
}

// line is the list as it goes to the page.
func (p *SessionsPage) line() []byte {
	rows, titles := []SessionRow{}, map[agentRun]title{}
	add := func(s agent.Live, key string, terminals []string) {
		t := p.title(s)
		titles[agentRun{s.PID, s.ID}] = t
		r := sessionRow(s, t.text)
		r.Session, r.Terminals = key, terminals
		rows = append(rows, r)
	}
	if p.every {
		p.m.eachSession(add)
	} else {
		p.m.eachTerminal(add)
	}
	p.titles = titles
	return encodeSessions(rows, p.m.cfg.AgentSetup.Ready())
}

// eachTerminal gives the session each terminal shows. A pane of a terminal multiplexer is in it by
// the terminal that shows it, and in none while no terminal does. Of several that show it, that is
// the one made first, whatever the page and however often it asks: an id begins with when it was made.
func (m *Manager) eachTerminal(add func(s agent.Live, key string, terminals []string)) {
	live, listed := m.agents.Live(), map[string]bool{}
	slices.SortFunc(live, func(a, b agent.Live) int { return cmp.Compare(a.Terminal, b.Terminal) })
	for _, s := range live {
		if !listed[s.In] && m.ResourceExists(protocol.Ref{Kind: protocol.KindTerminal, ID: s.Terminal}) {
			listed[s.In] = true
			add(s, "", nil)
		}
	}
}

// eachSession gives every session once, with the terminals that show it: its own, or those whose
// multiplexer has its pane, in focus or not. One that no terminal shows is left out.
func (m *Manager) eachSession(add func(s agent.Live, key string, terminals []string)) {
	live := m.agents.Apart()
	for i, terminals := range m.terminalsOf(live) {
		if len(terminals) == 0 {
			continue
		}
		terminals = terminals[:min(len(terminals), wire.MaxSessionTerminals)]
		s := live[i]
		s.Terminal = terminals[0]
		add(s, s.Key, terminals)
	}
}

// title is what the agent calls session s now, "" while it does not say. Claude Code's plugin is
// not told the title, so for that agent's process alone it is read where Claude keeps it.
func (p *SessionsPage) title(s agent.Live) title {
	if s.Title != "" {
		return title{text: s.Title}
	}
	setup := p.m.cfg.AgentSetup.Claude
	if setup == nil || s.Agent != agent.ClaudeCode {
		return title{}
	}
	text, torn := setup.SessionTitle(s.PID, s.ID)
	if !torn {
		return title{text, time.Now()}
	}
	if was := p.titles[agentRun{s.PID, s.ID}]; time.Since(was.read) < titleKept {
		return was
	}
	return title{}
}

func sessionRow(s agent.Live, title string) SessionRow {
	r := SessionRow{Terminal: s.Terminal, Title: listText(title, wire.MaxSessionTitle), Folder: folderText(s.Cwd),
		State: s.State, Since: s.Since.UnixMilli()}
	if r.Title == "" {
		r.Title = listText(path.Base(s.Cwd), wire.MaxSessionTitle)
	}
	return r
}

// encodeSessions puts those that wait for a person first, then those that work, the newest of each
// first, and drops from the end what is past a bound.
func encodeSessions(rows []SessionRow, agents []string) []byte {
	rank := map[string]int{agent.Blocked: 0, agent.Working: 1, agent.Idle: 2}
	slices.SortFunc(rows, func(a, b SessionRow) int {
		return cmp.Or(cmp.Compare(rank[a.State], rank[b.State]), cmp.Compare(b.Since, a.Since), cmp.Compare(a.Terminal, b.Terminal), cmp.Compare(a.Session, b.Session))
	})
	l := sessionList{Sessions: rows, Agents: agents}
	if len(rows) > wire.MaxSessions {
		l.Sessions, l.More = rows[:wire.MaxSessions], true
	}
	for {
		var b bytes.Buffer
		e := json.NewEncoder(&b)
		e.SetEscapeHTML(false)
		_ = e.Encode(l) // every type here encodes
		if b.Len() <= wire.MaxSessionsLine {
			return b.Bytes()
		}
		l.Sessions, l.More = l.Sessions[:len(l.Sessions)-1], true
	}
}

// listText cleans s as a page cleans a terminal's title: line ends and tabs are spaces, so that two
// words stay two; what is no text, or would change how the rest reads, is left out.
func listText(s string, most int) string {
	s = strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) {
			return ' '
		}
		return r
	}, s)
	s = strings.Join(strings.Fields(wire.SanitizeText(s, len(s))), " ")
	return strings.TrimSpace(wire.SanitizeText(s, most))
}

// folderText is a folder to be shown, not one to be opened: one too long is its end, after "…".
func folderText(s string) string {
	const cut = "…"
	whole := listText(s, len(s))
	if len(whole) <= wire.MaxSessionFolder {
		return whole
	}
	end := whole[len(whole)-(wire.MaxSessionFolder-len(cut)):]
	for !utf8.RuneStart(end[0]) {
		end = end[1:]
	}
	return cut + end
}
