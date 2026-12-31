// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"log"
	"slices"
	"strings"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/agent"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

// agentView is the one switch of the agent view: without it no agent's helper is linked, no
// page is told of an agent and no stream of one is opened or goes on.
func (m *Manager) agentView() bool { return m.cfg.AgentView != nil && m.cfg.AgentView() }

type whoser interface {
	Whose(ctx context.Context, pid int) (string, error)
}

func (m *Manager) serveAgents(ctx context.Context) {
	err := agent.Serve(ctx, agent.Config{Hub: m.agents, Socket: m.cfg.AgentSocket, Terminal: m.terminalOf, Pane: m.paneOf, Logf: log.Printf})
	if err != nil {
		log.Printf("agent: no agent can link: %v", err)
	}
}

// terminalOf is the terminal of this engine's that process pid runs in, by the holder's word.
func (m *Manager) terminalOf(ctx context.Context, pid int) (string, error) {
	w, ok := m.terminals.(whoser)
	if !ok {
		return "", agent.ErrNoTerminal
	}
	id, err := w.Whose(ctx, pid)
	switch ptyholder.CodeOf(err) {
	case ptyholder.CodeNotFound, ptyholder.CodeUnsupported, ptyholder.CodeInvalid:
		return "", agent.ErrNoTerminal
	}
	if err != nil {
		return "", err
	}
	// The holder may keep a terminal this engine does not have.
	if !m.ResourceExists(protocol.Ref{Kind: protocol.KindTerminal, ID: id}) {
		return "", agent.ErrNoTerminal
	}
	return id, nil
}

// HasAgents says whether pages that may type in a terminal may ask for its agent.
func (m *Manager) HasAgents() bool { return m.agentView() }

// admitAgent admits a typing permit of terminal ref, the owner's own or a guest's: who may type
// there already has the agent's whole conversation and its prompt. A guest who may only watch
// does not, and is refused.
func (m *Manager) admitAgent(l lease, ref protocol.Ref) (protocol.Grant, error) {
	g, live := l.Grant()
	_, err := m.admit(g, live, protocol.ActTerminalAttach, ref, resource.KindTerminal)
	if err == nil && g.Principal == m.cfg.Owner && g.Via != "" {
		err = resource.NotFound()
	}
	return g, err
}

// MaxGuestAgents bounds a guest's readings of one terminal's agent, all their pages together:
// twice their attachments, as one opened again may come before the last has gone.
const MaxGuestAgents = 2 * MaxGuestStreams

// joinAgent takes a guest's reading in only while they are attached to type, so that they are
// among those the owner is shown, and never so many that the owner's own streams find no room.
func (m *Manager) joinAgent(id, person string, sub *agent.Sub) error {
	m.attMu.Lock()
	defer m.attMu.Unlock()
	if !m.typesLocked(id, person) {
		return resource.NotFound()
	}
	mine := 0
	for _, p := range m.guestAgents[id] {
		if p == person {
			mine++
		}
	}
	if mine >= MaxGuestAgents {
		return resource.Errorf(resource.ErrUnavailable, "agent stream refused", attachLimitMsg)
	}
	if m.guestAgents[id] == nil {
		m.guestAgents[id] = map[*agent.Sub]string{}
	}
	m.guestAgents[id][sub] = person
	return nil
}

func (m *Manager) leaveAgent(id string, sub *agent.Sub) {
	m.attMu.Lock()
	defer m.attMu.Unlock()
	delete(m.guestAgents[id], sub)
	if len(m.guestAgents[id]) == 0 {
		delete(m.guestAgents, id)
	}
}

// typesLocked says whether guest person is attached to terminal id to type.
func (m *Manager) typesLocked(id, person string) bool {
	for _, p := range m.who[id] {
		if p.guest && p.sub == person && p.mode == string(provider.AttachControl) {
			return true
		}
	}
	return false
}

// agentsLeftLocked are guest person's readings, once they are attached to type no more.
func (m *Manager) agentsLeftLocked(id, person string) (left []*agent.Sub) {
	if m.typesLocked(id, person) {
		return nil
	}
	for sub, p := range m.guestAgents[id] {
		if p == person {
			left = append(left, sub)
		}
	}
	return left
}

// OpenAgent opens the reading of terminal ref's agent for a permit to type in it, from what the
// page was last sent. Anyone else is refused as if the terminal did not exist, and so is
// everyone while the switch of the machine's owner is off. key, of the owner's page alone, is the
// one session to read, whatever the terminal shows: the terminal's own, or that of a pane its
// multiplexer has. Any other is refused as if there were none.
func (m *Manager) OpenAgent(l *protocol.ConnectionLease, ref protocol.Ref, key, epoch string, seq uint64) (*AgentPage, error) {
	return m.openAgent(l, ref, key, epoch, seq)
}

func (m *Manager) openAgent(l lease, ref protocol.Ref, key, epoch string, seq uint64) (*AgentPage, error) {
	if !m.agentView() {
		return nil, resource.NotFound()
	}
	g, err := m.admitReading(l, ref, key)
	m.logAdmission(g, protocol.ActTerminalAttach, ref, err)
	if err != nil {
		return nil, err
	}
	if key != "" && !m.hasSession(l, ref.ID, key) {
		return nil, resource.NotFound()
	}
	// Only the owner is told the session takes files or decisions; each action is asked anew.
	sub := m.agents.SubscribeAttach(ref.ID, key, epoch, seq, m.attachments(l, ref, key), m.ownsTerminal(g))
	leave := func() {}
	if g.Principal != m.cfg.Owner {
		if err := m.joinAgent(ref.ID, g.Principal.Subject, sub); err != nil {
			sub.Close()
			return nil, err
		}
		leave = func() { m.leaveAgent(ref.ID, sub) }
	}
	unregister, ok := m.register(ref.ID, sub.Close)
	if !ok {
		sub.Close()
		leave()
		return nil, resource.NotFound()
	}
	unfollow := func() {}
	if key == "" {
		_, unfollow = m.followFocus(ref.ID)
	}
	go func() {
		select {
		case <-l.Done():
		case <-sub.Done():
		}
		sub.Close()
		unfollow()
		leave()
		unregister()
	}()
	return &AgentPage{Sub: sub, m: m, l: l, ref: ref, key: key}, nil
}

// admitReading is admitAgent for a reading of the session of key, which only the owner may name.
func (m *Manager) admitReading(l lease, ref protocol.Ref, key string) (protocol.Grant, error) {
	g, err := m.admitAgent(l, ref)
	if err == nil && key != "" && !m.ownsTerminal(g) {
		err = resource.NotFound()
	}
	return g, err
}

// hasSession says whether the session of key is terminal id's own, or in a pane of the multiplexer in
// front of it. A terminal nobody followed before is waited for, for a while.
func (m *Manager) hasSession(l lease, id, key string) bool {
	in, pid, ok := m.agents.Where(key)
	if !ok || in == id {
		return ok
	}
	if !strings.HasPrefix(in, panePrefix) {
		return false
	}
	found, unfollow := m.followFocus(id)
	defer unfollow()
	select {
	case <-found:
	case <-l.Done():
	case <-time.After(followWait):
	}
	srv, ok := m.serverOf(in, pid)
	return ok && slices.Contains(m.showing(srv), id)
}

// AgentPage is one page's reading of a terminal's agent, and its way to act in it.
type AgentPage struct {
	*agent.Sub
	m   *Manager
	l   lease
	ref protocol.Ref
	key string
}

// Do passes one action on. Who may is asked for each: a permit or a switch that has gone stops
// the next, whether or not the stream has been told yet. Only a refusal is journalled, as the
// terminal's own input is not: a page's many messages would push the rest out of the journal.
func (p *AgentPage) Do(line []byte) error {
	if !p.m.agentView() {
		return resource.NotFound()
	}
	g, err := p.m.admitReading(p.l, p.ref, p.key)
	if err != nil {
		p.m.logAdmission(g, protocol.ActTerminalAttach, p.ref, err)
		return err
	}
	return p.Sub.DoAs(line, p.m.ownsTerminal(g))
}

// ownsTerminal says whether grant g is the owner's own, not a share: only the owner answers what
// an agent asks, as only the owner could at the terminal itself before a guest came.
func (m *Manager) ownsTerminal(g protocol.Grant) bool {
	return g.Principal == m.cfg.Owner && g.Via == ""
}
