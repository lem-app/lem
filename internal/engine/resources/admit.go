// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
)

// Every failure is NotFound(), indistinguishable from a missing resource.
func (m *Manager) admit(g protocol.Grant, live bool, act protocol.Action, target resource.Ref, kind resource.Kind) (*state.Resource, error) {
	if err := m.admitGrant(g, live, act, target); err != nil {
		return nil, err
	}
	return m.admitResource(target, kind)
}

func (m *Manager) admitGrant(g protocol.Grant, live bool, act protocol.Action, target resource.Ref) error {
	// While degraded the persisted epoch and revocations are unknown; the request is
	// refused below with state_unavailable regardless.
	degraded := m.cfg.Store.Degraded() != ""
	if !live || (!degraded && (g.PolicyEpoch < m.cfg.Store.PolicyEpochMax() || m.cfg.Store.Revoked(g.PermitID))) {
		return resource.NotFound()
	}
	if act == protocol.ActServiceConnect {
		if degraded || !m.machineAdmitted(g, act, target) {
			return resource.NotFound()
		}
	} else if g.Principal != m.cfg.Owner && (degraded || !m.guestAdmitted(g, act, target)) {
		return resource.NotFound()
	}
	if g.Machine != m.cfg.MachineID || !inScope(g, target, act) {
		return resource.NotFound()
	}
	if degraded {
		return state.ErrUnavailable
	}
	return nil
}

func (m *Manager) admitResource(target resource.Ref, kind resource.Kind) (*state.Resource, error) {
	if target.Kind == resource.KindMachine {
		if target.ID != m.cfg.MachineID || kind != resource.KindMachine {
			return nil, resource.NotFound()
		}
		return nil, nil
	}
	st := m.cfg.Store.Snapshot()
	i := st.Find(target.ID)
	if target.Kind != kind || i < 0 || st.Resources[i].Ref.Kind != kind || !active(st.Resources[i]) {
		return nil, resource.NotFound()
	}
	r := st.Resources[i]
	return &r, nil
}

// Any state: a stopped or exited terminal still holds its name.
func (m *Manager) admitNamed(target resource.Ref, kind resource.Kind) error {
	st := m.cfg.Store.Snapshot()
	i := st.Find(target.ID)
	if target.Kind != kind || i < 0 || st.Resources[i].Ref.Kind != kind {
		return resource.NotFound()
	}
	return nil
}

func inScope(g protocol.Grant, target resource.Ref, act protocol.Action) bool {
	for _, s := range g.Scopes {
		if s.Resource != target {
			continue
		}
		for _, a := range s.Actions {
			if a == act {
				return true
			}
		}
	}
	return false
}
