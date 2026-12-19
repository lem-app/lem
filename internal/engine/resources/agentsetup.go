// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"encoding/json"
	"log"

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
	Plan  *agentsetup.Plan `json:"plan,omitempty"`
	Error agentsetup.Code  `json:"error,omitempty"`
}

// HasAgentSetup says whether pages of the owner's may ask about the agent view's plugin.
func (m *Manager) HasAgentSetup() bool { return m.agentView() && m.cfg.AgentSetup != nil }

// AgentSetup answers one ask about the agent view's plugin, for the owner's typing permit of
// terminal ref: whoever has it could do the same by typing. Anyone else, a guest who may type
// included, is refused as if the terminal did not exist, and so is everyone while the switch
// is off.
func (m *Manager) AgentSetup(l *protocol.ConnectionLease, ref protocol.Ref, do, digest string) ([]byte, error) {
	return m.agentSetup(l, ref, do, digest)
}

func (m *Manager) agentSetup(l lease, ref protocol.Ref, do, digest string) ([]byte, error) {
	if !m.HasAgentSetup() {
		return nil, resource.NotFound()
	}
	if err := m.admitOwner(l, ref); err != nil {
		return nil, err
	}
	s := m.cfg.AgentSetup
	writes := do == SetupInstall || do == SetupRemove
	if writes != (digest != "") {
		return nil, resource.Errorf(resource.ErrInvalidArgument, "a digest goes with a change and nothing else", "")
	}
	var a AgentSetupAnswer
	var err error
	switch do {
	case SetupState:
	case SetupPlanInstall:
		a.Plan, err = s.Plan(agentsetup.Install)
	case SetupPlanRemove:
		a.Plan, err = s.Plan(agentsetup.Remove)
	case SetupInstall:
		err = s.Apply(agentsetup.Install, digest)
	case SetupRemove:
		err = s.Apply(agentsetup.Remove, digest)
	default:
		return nil, resource.Errorf(resource.ErrInvalidArgument, "no such ask", "")
	}
	outcome := "ok"
	if err != nil {
		a.Error = agentsetup.CodeOf(err)
		outcome = string(a.Error)
		log.Printf("agent-setup: %s: %v", do, err)
	}
	if writes {
		g, _ := l.Grant()
		m.journal(state.Entry{Event: "agent-setup", Principal: resource.PrincipalString(g.Principal), PermitID: g.PermitID,
			Resource: ref.ID, Action: do, Outcome: outcome, Detail: digest})
	}
	st, serr := s.Look()
	if serr != nil {
		if a.Error == "" {
			a.Error = agentsetup.CodeOf(serr)
		}
		st.State = agentsetup.NotInstalled
	}
	a.Status = st
	b, merr := json.Marshal(a)
	if merr != nil {
		return nil, resource.Errorf(resource.ErrInternal, "internal error", merr.Error())
	}
	return b, nil
}
