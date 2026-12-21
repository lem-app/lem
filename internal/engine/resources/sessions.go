// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"log"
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

// SessionRow is one terminal's session in the list.
type SessionRow struct {
	Terminal string `json:"terminal"`
	Title    string `json:"title"`
	Folder   string `json:"folder"`
	// agent.Idle, agent.Working or agent.Blocked.
	State string `json:"state"`
	// When that began, in milliseconds since 1970 by the machine's clock.
	Since int64 `json:"since"`
}

type sessionList struct {
	Sessions []SessionRow `json:"sessions"`
	// There are sessions past what is given.
	More bool `json:"more"`
}

// The least time between two lists to one page.
const sessionsFloor = 500 * time.Millisecond

// SessionsPage is one page's reading of the list.
type SessionsPage struct {
	m       *Manager
	l       lease
	ref     protocol.Ref
	changed <-chan struct{}
	done    chan struct{}
	close   func()

	// The last list sent, and when one was last made.
	last []byte
	at   time.Time
}

// OpenSessions opens the list for the owner's typing permit of any one terminal of the machine,
// ref: whoever has it can type in that terminal, and so ask the machine all of this. Anyone else,
// a guest who may type included, is refused as if the terminal did not exist, and so is everyone
// while the switch is off.
func (m *Manager) OpenSessions(l *protocol.ConnectionLease, ref protocol.Ref) (*SessionsPage, error) {
	return m.openSessions(l, ref)
}

func (m *Manager) openSessions(l lease, ref protocol.Ref) (*SessionsPage, error) {
	if !m.agentView() {
		return nil, resource.NotFound()
	}
	if err := m.admitOwner(l, ref); err != nil {
		return nil, err
	}
	changed, unwatch := m.agents.Watch()
	unname := m.followNames()
	p := &SessionsPage{m: m, l: l, ref: ref, changed: changed, done: make(chan struct{})}
	p.close = sync.OnceFunc(func() {
		close(p.done)
		unwatch()
		unname()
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

func (p *SessionsPage) Done() <-chan struct{} { return p.done }

// Close ends the reading; it may be called more than once.
func (p *SessionsPage) Close() { p.close() }

// Next is the list, on a line of its own: at once the first time, then whenever it is another than
// the last, and no sooner than sessionsFloor after it. A page that is slow to take one is given
// the newest next, so nothing piles up for it. Who may is asked anew each time.
func (p *SessionsPage) Next() ([]byte, error) {
	for {
		if p.last != nil {
			select {
			case <-p.done:
			case <-p.changed:
				select {
				case <-p.done:
				case <-time.After(sessionsFloor - time.Since(p.at)):
				}
			}
		}
		select {
		case <-p.done:
			return nil, agent.ErrClosed
		default:
		}
		if _, err := p.m.ownerOnly(p.l, p.ref); err != nil || !p.m.agentView() {
			return nil, agent.ErrOff
		}
		p.at = time.Now()
		if line := p.m.listSessions(); !bytes.Equal(line, p.last) {
			p.last = line
			return line, nil
		}
	}
}

// listSessions is the list as it goes to a page. A pane of a terminal multiplexer is in it by the
// terminal that shows it, and in none while no terminal does.
func (m *Manager) listSessions() []byte {
	rows := []SessionRow{}
	for _, s := range m.agents.Live() {
		if !m.ResourceExists(protocol.Ref{Kind: protocol.KindTerminal, ID: s.Terminal}) {
			continue
		}
		rows = append(rows, sessionRow(s))
	}
	return encodeSessions(rows)
}

func sessionRow(s agent.Live) SessionRow {
	r := SessionRow{Terminal: s.Terminal, Title: listText(s.Name, wire.MaxSessionTitle), Folder: folderText(s.Cwd),
		State: s.State, Since: s.Since.UnixMilli()}
	if r.Title == "" {
		r.Title = listText(path.Base(s.Cwd), wire.MaxSessionTitle)
	}
	return r
}

// encodeSessions puts those that wait for a person first, then those that work, the newest of each
// first, and drops from the end what is past a bound.
func encodeSessions(rows []SessionRow) []byte {
	rank := map[string]int{agent.Blocked: 0, agent.Working: 1, agent.Idle: 2}
	slices.SortFunc(rows, func(a, b SessionRow) int {
		return cmp.Or(cmp.Compare(rank[a.State], rank[b.State]), cmp.Compare(b.Since, a.Since), cmp.Compare(a.Terminal, b.Terminal))
	})
	l := sessionList{Sessions: rows}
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
	// Enough for most bytes of what is left, without going through a text of any length.
	if len(s) > 8*most {
		s = s[:8*most]
	}
	s = strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) {
			return ' '
		}
		return r
	}, s)
	s = strings.Join(strings.Fields(wire.SanitizeText(s, 8*most)), " ")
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

// --- what the agent calls its sessions ---

// How soon after a change Claude Code is asked for its sessions' names: a new one gets its name
// moments after its first message, from a model. How long after one asking the next may come at the
// soonest, a renaming nothing tells of is found at the latest, and one that failed is tried again.
const (
	namesSettle = 3 * time.Second
	namesFloor  = 10 * time.Second
	namesEvery  = time.Minute
	namesRetry  = 5 * time.Minute
)

// sessionNames asks for the names while a page reads the list, and never otherwise.
type sessionNames struct {
	mu     sync.Mutex
	pages  int
	cancel context.CancelFunc

	// One asking at a time, and none before this, whichever page it is for.
	turn    sync.Mutex
	soonest time.Time
	failed  bool
}

func (m *Manager) followNames() (stop func()) {
	if m.cfg.AgentSetup == nil {
		return func() {}
	}
	n := &m.names
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.pages++; n.pages == 1 {
		var ctx context.Context
		ctx, n.cancel = context.WithCancel(context.Background())
		go m.askNames(ctx)
	}
	return func() {
		n.mu.Lock()
		defer n.mu.Unlock()
		if n.pages--; n.pages == 0 {
			n.cancel()
		}
	}
}

func (m *Manager) askNames(ctx context.Context) {
	n := &m.names
	n.turn.Lock()
	defer n.turn.Unlock()
	changed, unwatch := m.agents.Watch()
	defer unwatch()
	due := n.soonest
	t := time.NewTimer(time.Until(due))
	defer t.Stop()
	was := ""
	for {
		select {
		case <-ctx.Done():
			return
		case <-changed:
			// Not for a change of the names themselves.
			if now := m.sessionsNow(); now != was {
				was = now
				at := time.Now().Add(namesSettle)
				if at.Before(n.soonest) {
					at = n.soonest
				}
				if at.Before(due) {
					due = at
					t.Reset(time.Until(due))
				}
			}
			continue
		case <-t.C:
		}
		due = time.Now().Add(namesEvery)
		if was = m.sessionsNow(); was != "" {
			names, err := m.cfg.AgentSetup.Names(ctx)
			if ctx.Err() != nil {
				return
			}
			n.soonest = time.Now().Add(namesFloor)
			if err != nil {
				n.soonest = time.Now().Add(namesRetry)
				due = n.soonest
				if !n.failed {
					log.Printf("agent: Claude Code does not name its sessions: %v", err)
				}
			}
			n.failed = err != nil
			m.agents.SetNames(names)
		}
		t.Reset(time.Until(due))
	}
}

// sessionsNow tells one set of live sessions, and what each does, from another; "" for none.
func (m *Manager) sessionsNow() string {
	var all []string
	for _, s := range m.agents.Live() {
		all = append(all, s.ID+" "+s.State)
	}
	slices.Sort(all)
	return strings.Join(all, "\n")
}
