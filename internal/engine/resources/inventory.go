// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func (m *Manager) Snapshot() (wire.InventorySnapshot, bool) {
	st := m.cfg.Store.Snapshot()
	if st == nil {
		return wire.InventorySnapshot{}, false
	}
	return m.snapshotOf(st), true
}

// Inventory is the snapshot and, of the same moment, the services of other machines this one uses, whose
// names are not sealed yet.
func (m *Manager) Inventory() (inv wire.InventorySnapshot, links []NamedLink, ok bool) {
	st := m.cfg.Store.Snapshot()
	if st == nil {
		return inv, nil, false
	}
	return m.snapshotOf(st), namedLinks(st), true
}

func (m *Manager) snapshotOf(st *state.State) wire.InventorySnapshot {
	return wire.InventorySnapshot{StateID: st.StateID, Seq: st.InventorySeq, Resources: m.items(st),
		Grants: m.shareItems(st), AttachedBy: m.attachedBy(), TerminalsLack: m.terminalsLack(),
		AccessRev: st.AccessRev, MachineGrants: machineGrantItems(st)}
}

// An allowlist built field by field: nothing else (cwd, session names, PIDs, pins, addresses)
// may leave the engine.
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
		case r.Service != nil:
			it.Upstream = upstreamItem(r.Service.Spec.Upstream)
		case r.App != nil:
			pub := true
			it.Upstream = upstreamItem(r.App.Spec.Upstream)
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

func upstreamItem(u resource.Upstream) *wire.Upstream {
	fam := "v4"
	if u.Addr.Addr().Is6() {
		fam = "v6"
	}
	return &wire.Upstream{Kind: string(u.Kind), Port: int(u.Addr.Port()), Family: fam}
}
