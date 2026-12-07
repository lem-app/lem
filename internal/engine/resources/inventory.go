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
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Snapshot is the inventory.snapshot body (the envelope is filled by
// wire.Encode). ok is false while degraded: send none.
func (m *Manager) Snapshot() (wire.InventorySnapshot, bool) {
	st := m.cfg.Store.Snapshot()
	if st == nil {
		return wire.InventorySnapshot{}, false
	}
	// grants and attached_by are v2 members: the engine's control session
	// drops them on a version 1 session.
	return wire.InventorySnapshot{StateID: st.StateID, Seq: st.InventorySeq, Resources: m.items(st),
		Grants: m.shareItems(st), AttachedBy: m.attachedBy()}, true
}

// items is the §9 InventoryItem allowlist, built field by field: nothing
// outside it (cwd, tmux names, PIDs, pins, addresses beyond the port and
// family, error detail) can leave the engine. Quarantined rows are not
// served.
func (m *Manager) items(st *state.State) []wire.InventoryItem {
	out := make([]wire.InventoryItem, 0, len(st.Resources))
	for _, r := range st.Resources {
		it := wire.InventoryItem{
			Ref:       wire.Ref{Kind: string(r.Ref.Kind), ID: r.Ref.ID},
			Label:     r.Label,
			CreatedAt: r.CreatedAt.UnixMilli(),
			UpdatedAt: r.UpdatedAt.UnixMilli(),
		}
		if r.Recovered {
			t := true
			it.Recovered = &t
		}
		switch {
		case r.Terminal != nil:
			s := r.Terminal.Status
			it.State = string(s.State)
			if s.ExitCode != nil && *s.ExitCode >= 0 && *s.ExitCode <= 255 {
				c := *s.ExitCode
				it.ExitCode = &c
			}
			n := min(m.Attached(r.Ref.ID), 64)
			it.Attached = &n
			if s.LastAttachedAt != nil {
				ms := s.LastAttachedAt.UnixMilli()
				it.LastAttachedAt = &ms
			}
			if s.Unavailable {
				u := true
				it.Unavailable = &u
			}
		case r.App != nil:
			fam := "v4"
			if r.App.Spec.Upstream.Addr.Addr().Is6() {
				fam = "v6"
			}
			pub := true
			it.Upstream = &wire.Upstream{Kind: string(r.App.Spec.Upstream.Kind), Port: int(r.App.Spec.Upstream.Addr.Port()), Family: fam}
			it.Published = &pub
			it.Reachability = string(r.App.Reachability)
			if it.Reachability == "" {
				it.Reachability = "unreachable"
			}
		}
		out = append(out, it)
	}
	return out
}
