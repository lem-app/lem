// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"log"

	"github.com/lem-app/lem/internal/engine/resources/agent"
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
	err := agent.Serve(ctx, agent.Config{Hub: m.agents, Socket: m.cfg.AgentSocket, Terminal: m.terminalOf, Logf: log.Printf})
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
func (m *Manager) admitAgent(l lease, ref protocol.Ref) error {
	g, live := l.Grant()
	_, err := m.admit(g, live, protocol.ActTerminalAttach, ref, resource.KindTerminal)
	if err == nil && g.Principal == m.cfg.Owner && g.Via != "" {
		err = resource.NotFound()
	}
	m.logAdmission(g, protocol.ActTerminalAttach, ref, err)
	return err
}

// OpenAgent opens the reading of terminal ref's agent for a permit to type in it, from what the
// page was last sent. Anyone else is refused as if the terminal did not exist, and so is
// everyone while the switch of the machine's owner is off.
func (m *Manager) OpenAgent(l *protocol.ConnectionLease, ref protocol.Ref, epoch string, seq uint64) (*AgentPage, error) {
	return m.openAgent(l, ref, epoch, seq)
}

func (m *Manager) openAgent(l lease, ref protocol.Ref, epoch string, seq uint64) (*AgentPage, error) {
	if !m.agentView() {
		return nil, resource.NotFound()
	}
	if err := m.admitAgent(l, ref); err != nil {
		return nil, err
	}
	sub := m.agents.Subscribe(ref.ID, epoch, seq)
	unregister, ok := m.register(ref.ID, sub.Close)
	if !ok {
		sub.Close()
		return nil, resource.NotFound()
	}
	go func() {
		select {
		case <-l.Done():
		case <-sub.Done():
		}
		sub.Close()
		unregister()
	}()
	return &AgentPage{Sub: sub, m: m, l: l, ref: ref}, nil
}

// AgentPage is one page's reading of a terminal's agent, and its way to act in it.
type AgentPage struct {
	*agent.Sub
	m   *Manager
	l   lease
	ref protocol.Ref
}

// Do passes one action on. Who may is asked for each: a permit or a switch that has gone stops
// the next, whether or not the stream has been told yet.
func (p *AgentPage) Do(line []byte) error {
	if !p.m.agentView() {
		return resource.NotFound()
	}
	if err := p.m.admitAgent(p.l, p.ref); err != nil {
		return err
	}
	return p.Sub.Do(line)
}
