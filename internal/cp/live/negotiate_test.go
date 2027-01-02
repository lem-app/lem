// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live

import (
	"encoding/json"
	"slices"
	"testing"

	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/engine/host"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The same list whether or not the deployment shares: a connection needs the newest version.
func TestNegotiate(t *testing.T) {
	t.Parallel()
	if v, ok := negotiate(SupportedProto, []int{1}); !ok || v != 1 {
		t.Fatal(v, ok)
	}
	if v, ok := negotiate(SupportedProto, []int{3, 1, 2}); !ok || v != 3 {
		t.Fatal(v, ok)
	}
	if _, ok := negotiate(SupportedProto, []int{wire.MaxVersion + 1}); ok {
		t.Fatal("no common version accepted")
	}
	// The engine of the last stable release lists one to seven and keeps working at seven.
	if v, ok := negotiate(SupportedProto, []int{1, 2, 3, 4, 5, 6, 7}); !ok || v != 7 {
		t.Fatal(v, ok)
	}
	if v, ok := negotiate(SupportedProto, []int{1, wire.VersionSealed}); !ok || v != wire.VersionSealed {
		t.Fatal(v, ok)
	}
	// Eight and nine are retired: an engine that lists them is not met at either, and falls back
	// to the highest version both still speak.
	if v, ok := negotiate(SupportedProto, []int{1, 8, 9}); !ok || v != 1 {
		t.Fatal(v, ok)
	}
	if _, ok := negotiate(SupportedProto, []int{8, 9}); ok {
		t.Fatal("a retired version accepted")
	}
}

// The engine and the control plane of a release are each met by what is built here as they met each other.
func TestEveryReleaseIsMetAsBefore(t *testing.T) {
	t.Parallel()
	upTo := func(newest int) []int {
		return slices.DeleteFunc(slices.Clone(SupportedProto), func(v int) bool { return v > newest })
	}
	for _, r := range []struct {
		name   string
		engine []int
		newest int // that its control plane takes
		want   int
	}{
		{"v0.2.3", []int{1, 2, 3, 4, 5, 6, 7}, 7, 7},
		{"v0.3.0", []int{1, 10, 11, 12, 13}, 13, 13},
		{"v0.3.1", []int{1, 10, 11, 12, 13, 14}, 14, 14},
		{"v0.3.2", []int{1, 10, 11, 12, 13, 14, 15}, 15, 15},
		{"v0.3.3", []int{1, 10, 11, 12, 13, 14, 15, 16}, 16, 16},
	} {
		if v, ok := negotiate(SupportedProto, r.engine); !ok || v != r.want {
			t.Errorf("the engine of %s is met at %d, want %d", r.name, v, r.want)
		}
		// A control plane from before operations were sealed meets every engine of 0.3 at 1.
		want := r.want
		if r.newest < wire.VersionSealed {
			want = wire.Version
		}
		if v, ok := negotiate(upTo(r.newest), host.Offered()); !ok || v != want {
			t.Errorf("the control plane of %s meets this engine at %d, want %d", r.name, v, want)
		}
	}
	if v, ok := negotiate(SupportedProto, host.Offered()); !ok || v != wire.VersionMachines {
		t.Errorf("the two of this build meet at %d", v)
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

func TestMergeInventory(t *testing.T) {
	t.Parallel()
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
