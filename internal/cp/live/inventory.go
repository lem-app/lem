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

package live

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"

	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// mergeInventory applies a snapshot to the stored view (ADR-0004 §8, the
// control-plane contract T37):
//
//   - a snapshot never deletes anything: it replaces the view;
//   - on a changed state_id, resources of the previous view absent from the
//     new snapshot become unknown, until the owner dismisses them;
//   - an ID that reappears under the new state_id is the same resource:
//     the new fields win, it is shown recovered, and its unknown entry is
//     cleared;
//   - under the same state_id, a snapshot older than the stored one is
//     ignored.
//
// It reports false for a stale snapshot.
func mergeInventory(prev *store.Inventory, snap *wire.InventorySnapshot) (items []wire.InventoryItem, unknown []wire.Ref, ok bool, err error) {
	// Never nil: an empty snapshot is stored as [], not null.
	items = append(make([]wire.InventoryItem, 0, len(snap.Resources)), snap.Resources...)
	present := map[string]bool{}
	for _, it := range items {
		present[it.Ref.ID] = true
	}
	if prev == nil {
		return items, []wire.Ref{}, true, nil
	}
	if prev.StateID == snap.StateID && snap.Seq < prev.Seq {
		return nil, nil, false, nil
	}
	var old []wire.InventoryItem
	if err := json.Unmarshal(prev.Resources, &old); err != nil {
		return nil, nil, false, err
	}
	if err := json.Unmarshal(prev.Unknown, &unknown); err != nil {
		return nil, nil, false, err
	}
	kept := unknown[:0]
	for _, r := range unknown {
		if !present[r.ID] {
			kept = append(kept, r)
		}
	}
	unknown = kept
	if prev.StateID != snap.StateID {
		seen := map[string]bool{}
		for _, r := range unknown {
			seen[r.ID] = true
		}
		oldIDs := map[string]bool{}
		for _, it := range old {
			oldIDs[it.Ref.ID] = true
			if !present[it.Ref.ID] && !seen[it.Ref.ID] {
				unknown = append(unknown, it.Ref)
				seen[it.Ref.ID] = true
			}
		}
		yes := true
		for i := range items {
			if oldIDs[items[i].Ref.ID] {
				items[i].Recovered = &yes
			}
		}
	}
	if unknown == nil {
		unknown = []wire.Ref{}
	}
	return items, unknown, true, nil
}

// intake stores a snapshot, reconciles a version-2 engine's grants with
// the control plane's shares (ADR-0010 §6.4), and acknowledges its seq.
// The ack carries seq and nothing else (ADR-0004 §6.3: inventory flows
// one way).
func (h *Hub) intake(ctx context.Context, a *engineSession, snap *wire.InventorySnapshot) {
	var prev *store.Inventory
	inv, err := h.db.InventoryOf(ctx, a.machineID)
	switch {
	case err == nil:
		prev = &inv
	case !errors.Is(err, store.ErrNotFound):
		slog.Error("cp: inventory", "machine", a.machineID, "err", err)
		return
	}
	items, unknown, fresh, err := mergeInventory(prev, snap)
	if err != nil {
		slog.Error("cp: inventory", "machine", a.machineID, "err", err)
		return
	}
	if fresh {
		ri, err1 := json.Marshal(items)
		ru, err2 := json.Marshal(unknown)
		if err := errors.Join(err1, err2); err != nil {
			slog.Error("cp: inventory", "machine", a.machineID, "err", err)
			return
		}
		if err := h.db.PutInventory(ctx, store.Inventory{MachineID: a.machineID, StateID: snap.StateID,
			Seq: snap.Seq, Resources: ri, Unknown: ru, UpdatedAt: h.now()}); err != nil {
			slog.Error("cp: inventory", "machine", a.machineID, "err", err)
			return
		}
	}
	h.reconcile(ctx, a, snap, fresh)
	a.p.send(&wire.InventoryAck{Envelope: env(), Seq: snap.Seq})
}

// resourceKind returns the inventory kind of a resource on a machine, or
// "" if the stored view does not list it (review 2, I3: the CP checks the
// resource is on that machine before it mints a permit for it). A view
// that cannot be read is an error, not an absence: the dashboard takes a
// not_found for a resent stop or delete as a sign the resource is gone.
func (h *Hub) resourceKind(ctx context.Context, machineID, resourceID string) (string, error) {
	items, err := h.inventoryItems(ctx, machineID)
	if err != nil {
		return "", err
	}
	for _, it := range items {
		if it.Ref.ID == resourceID {
			return it.Ref.Kind, nil
		}
	}
	return "", nil
}

// inventoryItems is the machine's stored view (none before its first
// snapshot).
func (h *Hub) inventoryItems(ctx context.Context, machineID string) ([]wire.InventoryItem, error) {
	inv, err := h.db.InventoryOf(ctx, machineID)
	if errors.Is(err, store.ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var items []wire.InventoryItem
	if err := json.Unmarshal(inv.Resources, &items); err != nil {
		return nil, err
	}
	return items, nil
}
