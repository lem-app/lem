// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

// agentView is the one switch of the agent view: without it no agent's helper is linked, no
// page is told of an agent and no stream of one is opened or goes on.
func (m *Manager) agentView() bool { return m.cfg.AgentView != nil && m.cfg.AgentView() }
