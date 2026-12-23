// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"encoding/json"
	"log"
	"sync"

	"github.com/lem-app/lem/internal/agentsetup"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
)

// What an "agent-setup" stream may ask for. The two that write take the digest of the plan the
// user was shown and said yes to.
const (
	SetupState       = "state"
	SetupPlanInstall = "plan-install"
	SetupPlanRemove  = "plan-remove"
	SetupInstall     = "install"
	SetupRemove      = "remove"
)

// AgentSetupAnswer is one of: the state, with or without a plan, or the code of a refusal.
type AgentSetupAnswer struct {
	agentsetup.Status
	// Claude Code's version under the name that pages of before other agents read.
	Claude string `json:"claude,omitempty"`
	// Each agent found, told with the state where no agent was named.
	Agents []AgentState     `json:"agents,omitempty"`
	Plan   *agentsetup.Plan `json:"plan,omitempty"`
	Error  agentsetup.Code  `json:"error,omitempty"`
}

type AgentState struct {
	Agent string `json:"agent"`
	agentsetup.Status
}

// agentStates is the agents found on the machine.
func (m *Manager) agentStates() []AgentState {
	var found []AgentState
	for _, a := range m.cfg.AgentSetup.All() {
		if st, err := a.Look(); err == nil && a.Here() {
			found = append(found, AgentState{a.ID(), st})
		}
	}
	return found
}

// shownPlan is the last plan a page was shown. A yes is to that one, on the connection it was
// shown on, and once: the digest alone would be good again whenever everything is as it was.
type shownPlan struct {
	mu     sync.Mutex
	to     lease
	digest string
}

func (s *shownPlan) set(to lease, digest string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.to, s.digest = to, digest
}

func (s *shownPlan) take(to lease, digest string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.to != to || s.digest == "" || s.digest != digest {
		return false
	}
	s.to, s.digest = nil, ""
	return true
}

// HasAgentSetup says whether pages of the owner's may ask about the agent view's plugin.
func (m *Manager) HasAgentSetup() bool { return m.agentView() && len(m.cfg.AgentSetup.All()) > 0 }

// AgentSetup answers one ask about the agent view's plugin for agent, for the owner's typing permit of
// terminal ref: whoever has it could do the same by typing. Anyone else, a guest who may type
// included, is refused as if the terminal did not exist, and so is everyone while the switch
// is off.
func (m *Manager) AgentSetup(l *protocol.ConnectionLease, ref protocol.Ref, agent, do, digest string) ([]byte, error) {
	return m.agentSetup(l, ref, agent, do, digest)
}

func (m *Manager) agentSetup(l lease, ref protocol.Ref, agent, do, digest string) ([]byte, error) {
	if !m.HasAgentSetup() {
		return nil, resource.NotFound()
	}
	if err := m.admitOwner(l, ref); err != nil {
		return nil, err
	}
	s := m.cfg.AgentSetup.Find(agent)
	if s == nil {
		return nil, resource.Errorf(resource.ErrInvalidArgument, "no such agent", "")
	}
	writes := do == SetupInstall || do == SetupRemove
	if writes != (digest != "") {
		return nil, resource.Errorf(resource.ErrInvalidArgument, "a digest goes with a change and nothing else", "")
	}
	plan := func(of agentsetup.Action) (*agentsetup.Plan, error) {
		m.shown.set(nil, "")
		p, err := s.Plan(of)
		if err == nil {
			m.shown.set(l, p.Digest)
		}
		return p, err
	}
	apply := func(of agentsetup.Action) error {
		if !m.shown.take(l, digest) {
			return agentsetup.ErrChanged
		}
		return s.Apply(of, digest)
	}
	var a AgentSetupAnswer
	var err error
	switch do {
	case SetupState:
	case SetupPlanInstall:
		a.Plan, err = plan(agentsetup.Install)
	case SetupPlanRemove:
		a.Plan, err = plan(agentsetup.Remove)
	case SetupInstall:
		err = apply(agentsetup.Install)
	case SetupRemove:
		err = apply(agentsetup.Remove)
	default:
		return nil, resource.Errorf(resource.ErrInvalidArgument, "no such ask", "")
	}
	outcome := "ok"
	if err != nil {
		a.Error = agentsetup.CodeOf(err)
		outcome = string(a.Error)
		log.Printf("agent-setup: %s: %s: %v", agent, do, err)
	}
	if writes {
		g, _ := l.Grant()
		m.journal(state.Entry{Event: "agent-setup", Principal: resource.PrincipalString(g.Principal), PermitID: g.PermitID,
			Resource: ref.ID, Action: do, Outcome: outcome, Detail: agent + " " + digest})
	}
	st, serr := s.Look()
	if serr != nil {
		if a.Error == "" {
			a.Error = agentsetup.CodeOf(serr)
		}
		st.State = agentsetup.NotInstalled
	}
	a.Status = st
	if agent == agentsetup.ClaudeCode {
		a.Claude = st.Version
		if do == SetupState {
			a.Agents = m.agentStates()
		}
	}
	b, merr := json.Marshal(a)
	if merr != nil {
		return nil, resource.Errorf(resource.ErrInternal, "internal error", merr.Error())
	}
	return b, nil
}
