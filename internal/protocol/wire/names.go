// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package wire

import (
	"cmp"
	"slices"
)

// LeaveOffNames makes a message with these items at least over bytes shorter, as far as their names
// go, and says how many it took off. An item without its name is still listed, so the names go
// where they are missed least: from the terminals that ended, the longest ago first, and then from
// what was left alone longest.
func LeaveOffNames(items []InventoryItem, over int) (left int) {
	if over <= 0 {
		return 0
	}
	order := make([]*InventoryItem, 0, len(items))
	for i := range items {
		if items[i].Name != "" {
			order = append(order, &items[i])
		}
	}
	live := func(it *InventoryItem) int {
		switch it.State {
		case "stopped", "exited", "lost", "failed":
			return 0
		}
		return 1
	}
	slices.SortStableFunc(order, func(a, b *InventoryItem) int {
		return cmp.Or(cmp.Compare(live(a), live(b)), cmp.Compare(a.UpdatedAt, b.UpdatedAt))
	})
	for _, it := range order {
		if over <= 0 {
			break
		}
		over -= len(`"name":"",`) + len(it.Name)
		it.Name = ""
		left++
	}
	return left
}
