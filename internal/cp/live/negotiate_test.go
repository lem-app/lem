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
	"encoding/json"
	"testing"

	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Version negotiation: the highest common version, or none (4003). The
// contract makes every hello list 1, so with a v1-only control plane the
// "none" case is reached only by a future engine that drops 1.
func TestNegotiate(t *testing.T) {
	if v, ok := negotiate(SupportedProto, []int{1}); !ok || v != 1 {
		t.Fatal(v, ok)
	}
	if v, ok := negotiate(SupportedProto, []int{3, 1, 2}); !ok || v != 1 {
		t.Fatal(v, ok)
	}
	if _, ok := negotiate(SupportedProto, []int{2, 3}); ok {
		t.Fatal("no common version accepted")
	}
	// Sharing on (ADR-0010 §6.2): 2 with an engine that offers it, 1 with
	// one that does not.
	if v, ok := negotiate(SharingProto, []int{1, 2}); !ok || v != 2 {
		t.Fatal(v, ok)
	}
	if v, ok := negotiate(SharingProto, []int{1}); !ok || v != 1 {
		t.Fatal(v, ok)
	}
}

func items(ids ...string) []wire.InventoryItem {
	var out []wire.InventoryItem
	for _, id := range ids {
		out = append(out, wire.InventoryItem{Ref: wire.Ref{Kind: "terminal", ID: id}, Label: "t", State: "running"})
	}
	return out
}

func stored(state string, seq uint64, res []wire.InventoryItem, unknown []wire.Ref) *store.Inventory {
	r, _ := json.Marshal(res)
	if unknown == nil {
		unknown = []wire.Ref{}
	}
	u, _ := json.Marshal(unknown)
	return &store.Inventory{StateID: state, Seq: seq, Resources: r, Unknown: u}
}

// ADR-0004 §8 / T37: a snapshot never deletes; a changed state_id turns
// absent resources unknown; a reappearing ID is the same resource, shown
// recovered, its unknown entry cleared; a stale seq is ignored.
func TestMergeInventory(t *testing.T) {
	prev := stored("S1", 5, items("trm_A", "trm_B"), nil)
	if _, _, ok, _ := mergeInventory(prev, &wire.InventorySnapshot{StateID: "S1", Seq: 4, Resources: items("trm_A")}); ok {
		t.Fatal("stale snapshot applied")
	}
	got, unknown, ok, err := mergeInventory(prev, &wire.InventorySnapshot{StateID: "S1", Seq: 6, Resources: items("trm_A")})
	if !ok || err != nil || len(got) != 1 || len(unknown) != 0 {
		t.Fatalf("same state: %v %v %v", got, unknown, err)
	}
	got, unknown, _, _ = mergeInventory(prev, &wire.InventorySnapshot{StateID: "S2", Seq: 0, Resources: items("trm_A")})
	if len(unknown) != 1 || unknown[0].ID != "trm_B" || got[0].Recovered == nil || !*got[0].Recovered {
		t.Fatalf("state lost: %+v unknown %+v", got, unknown)
	}
	prev2 := stored("S2", 0, got, unknown)
	got, unknown, _, _ = mergeInventory(prev2, &wire.InventorySnapshot{StateID: "S2", Seq: 1, Resources: items("trm_A", "trm_B")})
	if len(unknown) != 0 || len(got) != 2 {
		t.Fatalf("reappeared: %+v unknown %+v", got, unknown)
	}
}
