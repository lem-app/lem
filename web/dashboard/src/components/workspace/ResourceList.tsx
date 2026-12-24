// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { useMemo, useSyncExternalStore } from 'react';
import type { InventoryItem, MachineSummary } from '@/api/types';
import { useLem } from '@/app-context';
import { matches } from '@/components/dialogs/SearchDialog';
import { useInventory, type InventoryEntry } from '@/lib/inventory';
import { canOpen } from '@/lib/open-resource';
import { holds, type Item } from '@/runtime/layout/model';

export interface ResourceGroup {
  machine: MachineSummary;
  items: InventoryItem[];
}

export interface ResourceListing {
  groups: ResourceGroup[];
  openable: number;
  here: number;
  known: number;
  loading: boolean;
  unreadable: { machine: MachineSummary; message: string }[];
}

export function useResourceGroups(query: string, here: ReadonlySet<string>): ResourceListing {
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
    let shown = 0;
    const groups = inv.active
      .map((m): ResourceGroup => {
        const on = (es: readonly InventoryEntry[]) =>
          es.filter((e) => e.machine.machine_id === m.machine_id && canOpen(m, e.item)).map((e) => e.item);
        const all = [...on(inv.terminals), ...on(inv.apps)];
        const items = all.filter((item) => !here.has(item.ref.id));
        openable += items.length;
        shown += all.length - items.length;
        return { machine: m, items: items.filter((item) => hit(m, item)) };
      })
      .filter((g) => g.items.length > 0);
    return {
      groups,
      openable,
      here: shown,
      known: inv.terminals.length + inv.apps.length,
      loading: inv.loading,
      unreadable: inv.unreadable,
    };
  }, [inv, query, here]);
}

export function emptyText(r: Pick<ResourceListing, 'openable' | 'here' | 'known'>, query = ''): string {
  if (r.known === 0) return 'No terminals or apps yet.';
  if (r.openable === 0 && r.here > 0) return 'Nothing else to open.';
  if (r.openable === 0) return 'Nothing running to open.';
  return `Nothing matches “${query.trim()}”.`;
}

export interface OpenPane {
  id: string;
  liveIn: Item;
}

/** The resources, by ID, with a pane in the workspace shown, and those with one only in another. */
export function useOpenPanes(): { here: ReadonlySet<string>; elsewhere: ReadonlyMap<string, OpenPane> } {
  const { workspace } = useLem();
  const view = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot);
  return useMemo(() => {
    const here = new Set<string>();
    const elsewhere = new Map<string, OpenPane>();
    const { tabs, tiles } = view;
    for (const t of tabs) {
      const liveIn = tiles?.live.get(t.id);
      if (tiles?.current != null && holds(tiles.current, t.id)) here.add(t.ref.id);
      else if (liveIn !== undefined && !elsewhere.has(t.ref.id))
        elsewhere.set(t.ref.id, { id: t.id, liveIn });
    }
    return { here, elsewhere };
  }, [view]);
}
