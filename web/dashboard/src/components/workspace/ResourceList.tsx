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

/**
 * What an empty pane's picker lists (PaneHeader.tsx): the terminals and
 * apps that can be opened now (canOpen: a running terminal
 * or a connected app, on a machine that is online), by machine, terminals
 * then apps, those open in a tab marked. Nothing else: a stopped terminal,
 * or anything on an offline machine, is left out, and so is a machine with
 * nothing to open. One open in a tab that can no longer be opened goes too:
 * its tab says what happened. The other lists (Home, Terminals, Apps, a
 * machine's page, search) still show everything, with its state.
 * Choosing one opens it in the pane, or shows its pane.
 */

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
  /** By machine, filtered by the query; a machine with none left is not here. */
  groups: ResourceGroup[];
  /** Terminals and apps that can be opened, whatever the query. */
  openable: number;
  /** Terminals and apps the inventory lists, openable or not. */
  known: number;
  loading: boolean;
  unreadable: { machine: MachineSummary; message: string }[];
}

/** The groups, filtered by `query` (every word in the name, the machine's
 * alias or the kind), and what the inventory says of its reading. */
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

/** What an empty list says, once read: nothing at all, nothing that can be
 * opened, or nothing that matches `query`. */
export function emptyText(r: Pick<ResourceListing, 'openable' | 'known'>, query = ''): string {
  if (r.known === 0) return 'No terminals or apps yet.';
  if (r.openable === 0) return 'Nothing running to open.';
  return `Nothing matches “${query.trim()}”.`;
}

/** The resource IDs open in a tab of the workspace; re-renders when they change. */
export function useOpenIds(): ReadonlySet<string> {
  const { workspace } = useLem();
  const tabs = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot.tabs);
  return useMemo(() => new Set(tabs.map((t) => t.ref.id)), [tabs]);
}
