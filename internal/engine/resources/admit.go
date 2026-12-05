// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

package resources

import (
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
)

// admit runs ADR-0004 §6.3 steps 1-5 in order, for a stream (live is
// Lease.Grant's bool) or an operation (live is checked here against CP
// time). Every failure is NotFound(), indistinguishable from a missing
// resource. A degraded state answers state_unavailable once the grant
// itself has passed steps 1-4. On success it returns the row (nil for
// *.create, whose target is the machine).
func (m *Manager) admit(g protocol.Grant, live bool, act protocol.Action, target resource.Ref, kind resource.Kind) (*state.Resource, error) {
	if err := m.admitGrant(g, live, act, target); err != nil {
		return nil, err
	}
	return m.admitResource(target, kind)
}

// admitGrant is steps 1-4, then the degraded check.
func (m *Manager) admitGrant(g protocol.Grant, live bool, act protocol.Action, target resource.Ref) error {
	// 1. The grant is live: not expired, not revoked, epoch current. While
	// degraded the persisted epoch and revocations are unknown; the
	// request is refused below with state_unavailable regardless.
	degraded := m.cfg.Store.Degraded() != ""
	if !live || (!degraded && (g.PolicyEpoch < m.cfg.Store.PolicyEpochMax() || m.cfg.Store.Revoked(g.PermitID))) {
		return resource.NotFound()
	}
	// 2. The principal is the enrolled owner, or (ADR-0010 §6.3) a Lem
	// user whose connection the verifier admitted through a share that,
	// read again here, still admits this target and action.
	if g.Principal != m.cfg.Owner && (degraded || !m.guestAdmitted(g, act, target)) {
		return resource.NotFound()
	}
	// 3. The target is in the grant's scopes, on this machine. 4. The
	// action is in that scope.
	if g.Machine != m.cfg.MachineID || !inScope(g, target, act) {
		return resource.NotFound()
	}
	if degraded {
		return state.ErrUnavailable
	}
	return nil
}

// admitResource is step 5.
func (m *Manager) admitResource(target resource.Ref, kind resource.Kind) (*state.Resource, error) {
	if target.Kind == resource.KindMachine {
		if target.ID != m.cfg.MachineID || kind != resource.KindMachine {
			return nil, resource.NotFound()
		}
		return nil, nil
	}
	// 5. The resource exists, is active, and is of the kind the purpose
	// needs.
	st := m.cfg.Store.Snapshot()
	i := st.Find(target.ID)
	if target.Kind != kind || i < 0 || st.Resources[i].Ref.Kind != kind || !active(st.Resources[i]) {
		return nil, resource.NotFound()
	}
	r := st.Resources[i]
	return &r, nil
}

// admitNamed is step 5 for a rename: the resource exists, of the kind,
// in any state, since a stopped or exited terminal still holds its name.
// A quarantined row is not one (it is not in Resources).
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
