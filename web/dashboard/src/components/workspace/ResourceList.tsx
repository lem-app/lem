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

import { useMemo, useSyncExternalStore } from 'react';
import type { InventoryItem, MachineSummary } from '@/api/types';
import { useLem } from '@/app-context';
import { matches } from '@/components/dialogs/SearchDialog';
import { useInventory, type InventoryEntry } from '@/lib/inventory';
import { canOpen } from '@/lib/open-resource';

export interface ResourceGroup {
  machine: MachineSummary;
  items: InventoryItem[];
}

export interface ResourceListing {
  groups: ResourceGroup[];
  openable: number;
  known: number;
  loading: boolean;
  unreadable: { machine: MachineSummary; message: string }[];
}

export function useResourceGroups(query = ''): ResourceListing {
  const inv = useInventory();
  return useMemo(() => {
    const q = query.trim();
    const hit = (m: MachineSummary, item: InventoryItem) =>
      q === '' ||
      matches(
        { text: `${item.label} ${m.alias} ${item.ref.kind === 'app' ? 'app' : 'terminal'}`.toLowerCase() },
        q,
      );
    let openable = 0;
    const groups = inv.active
      .map((m): ResourceGroup => {
        const on = (es: readonly InventoryEntry[]) =>
          es.filter((e) => e.machine.machine_id === m.machine_id && canOpen(m, e.item)).map((e) => e.item);
        const items = [...on(inv.terminals), ...on(inv.apps)];
        openable += items.length;
        return { machine: m, items: items.filter((item) => hit(m, item)) };
      })
      .filter((g) => g.items.length > 0);
    return {
      groups,
      openable,
      known: inv.terminals.length + inv.apps.length,
      loading: inv.loading,
      unreadable: inv.unreadable,
    };
  }, [inv, query]);
}

export function emptyText(r: Pick<ResourceListing, 'openable' | 'known'>, query = ''): string {
  if (r.known === 0) return 'No terminals or apps yet.';
  if (r.openable === 0) return 'Nothing running to open.';
  return `Nothing matches “${query.trim()}”.`;
}

export function useOpenIds(): ReadonlySet<string> {
  const { workspace } = useLem();
  const tabs = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot.tabs);
  return useMemo(() => new Set(tabs.map((t) => t.ref.id)), [tabs]);
}
