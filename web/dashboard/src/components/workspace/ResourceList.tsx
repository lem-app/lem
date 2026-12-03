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
 * Every terminal and app, by machine, as the workspace rail and the "Add to
 * workspace" picker list them: machines that are up first
 * (lib/resource-status.ts), terminals then apps, those open in a tab marked.
 * Activating one opens it in the workspace, or shows its tab. One that
 * cannot be opened (its machine offline among the reasons) shows its state
 * and is disabled; one open in a tab can always be shown.
 */

import { AppWindow, SquareTerminal } from 'lucide-react';
import { useMemo, useSyncExternalStore } from 'react';
import type { InventoryItem, MachineSummary } from '@/api/types';
import { useLem } from '@/app-context';
import { Dot } from '@/components/brand';
import { matches } from '@/components/dialogs/SearchDialog';
import { useInventory } from '@/lib/inventory';
import { canOpen } from '@/lib/open-resource';
import { machineUp, resourceStatus, upFirst } from '@/lib/resource-status';
import { cn } from '@/lib/utils';

export interface ResourceGroup {
  machine: MachineSummary;
  items: InventoryItem[];
}

/** The groups, filtered by `query` (every word in the name, the machine's
 * alias or the kind), and what the inventory says of its reading. */
export function useResourceGroups(query = '') {
  const inv = useInventory();
  const groups = useMemo(() => {
    const q = query.trim();
    const hit = (m: MachineSummary, item: InventoryItem) =>
      q === '' ||
      matches(
        { text: `${item.label} ${m.alias} ${item.ref.kind === 'app' ? 'app' : 'terminal'}`.toLowerCase() },
        q,
      );
    return upFirst(inv.active.map((m) => ({ machine: m })))
      .map(
        ({ machine: m }): ResourceGroup => ({
          machine: m,
          items: [
            ...inv.terminals.filter((e) => e.machine.machine_id === m.machine_id).map((e) => e.item),
            ...inv.apps.filter((e) => e.machine.machine_id === m.machine_id).map((e) => e.item),
          ].filter((item) => hit(m, item)),
        }),
      )
      .filter((g) => g.items.length > 0);
  }, [inv, query]);
  return { groups, loading: inv.loading, unreadable: inv.unreadable };
}

/** The resource IDs open in a tab of the workspace; re-renders when they change. */
export function useOpenIds(): ReadonlySet<string> {
  const { workspace } = useLem();
  const tabs = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot.tabs);
  return useMemo(() => new Set(tabs.map((t) => t.ref.id)), [tabs]);
}

function ResourceItem({
  machine,
  item,
  isOpen,
  onOpen,
}: {
  machine: MachineSummary;
  item: InventoryItem;
  isOpen: boolean;
  onOpen: (machine: MachineSummary, item: InventoryItem) => void;
}) {
  const terminal = item.ref.kind === 'terminal';
  const Icon = terminal ? SquareTerminal : AppWindow;
  // One open in a tab is shown, whatever its machine says now: showing a
  // tab opens nothing (a direct connection outlives the machine's control
  // channel). A new open needs canOpen.
  const openable = isOpen || canOpen(machine, item);
  const status = resourceStatus(machine, item);
  const said = status.detail !== undefined ? `${status.text}, ${status.detail}` : status.text;
  return (
    <li>
      <button
        type="button"
        disabled={!openable}
        className={cn(
          'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          openable ? 'hover:bg-muted' : 'cursor-not-allowed text-muted-foreground',
          !machineUp(machine) && 'text-muted-foreground',
          isOpen && 'bg-muted font-medium',
        )}
        title={openable ? (isOpen ? 'Open in a tab: show it' : 'Open in a new tab') : `Cannot open: ${said}`}
        onClick={() => onOpen(machine, item)}
      >
        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{item.label}</span>
        {/* Seen here, said by the sr-only line below. */}
        {isOpen ? (
          <span
            aria-hidden="true"
            className="shrink-0 font-mono text-[10px] uppercase tracking-wide text-muted-foreground"
          >
            open
          </span>
        ) : (
          !openable && (
            <span aria-hidden="true" className="shrink-0 truncate text-xs">
              {status.text}
            </span>
          )
        )}
        <Dot tone={status.tone} pulse={status.pulse} />
        <span className="sr-only">
          {terminal ? ', terminal' : ', app'}
          {isOpen ? ', open in a tab' : `, ${said}`}
        </span>
      </button>
    </li>
  );
}

/** The groups as lists, one per machine, named by its alias. */
export function ResourceGroups({
  groups,
  openIds,
  onOpen,
}: {
  groups: ResourceGroup[];
  openIds: ReadonlySet<string>;
  onOpen: (machine: MachineSummary, item: InventoryItem) => void;
}) {
  return groups.map((g) => (
    <div key={g.machine.machine_id} className="flex flex-col gap-0.5">
      <p className="flex items-center gap-1.5 px-2 text-xs text-muted-foreground">
        <span className="truncate">{g.machine.alias}</span>
      </p>
      <ul aria-label={g.machine.alias} className="flex flex-col gap-0.5">
        {g.items.map((item) => (
          <ResourceItem
            key={item.ref.id}
            machine={g.machine}
            item={item}
            isOpen={openIds.has(item.ref.id)}
            onOpen={onOpen}
          />
        ))}
      </ul>
    </div>
  ));
}
