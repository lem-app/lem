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
 * The workspace's rail (md and up): every terminal and app, by machine,
 * those open in a tab marked; activating one opens it here. One that cannot
 * be opened (its machine offline among the reasons) shows its state and is
 * disabled; one open in a tab can always be shown. Machines that are up come
 * first. Whether the rail is shown is kept in localStorage (RAIL_KEY).
 */

import { AppWindow, Plus, SquareTerminal } from 'lucide-react';
import { useState } from 'react';
import type { InventoryItem, MachineSummary } from '@/api/types';
import { useLem } from '@/app-context';
import { Dot } from '@/components/brand';
import { useDialogs } from '@/components/dialogs/controller';
import { Button } from '@/components/ui/button';
import { useInventory } from '@/lib/inventory';
import { cn } from '@/lib/utils';
import { canOpen, openInWorkspace } from '@/lib/open-resource';
import { machineUp, resourceStatus, upFirst } from '@/lib/resource-status';

export const RAIL_KEY = 'lem.workspace.rail';

/** Whether the rail is shown: kept per browser, shown unless hidden. */
export function useRailOpen(store: () => Storage | null = () => localStorage): [boolean, () => void] {
  const [open, setOpen] = useState(() => {
    try {
      return store()?.getItem(RAIL_KEY) !== 'closed';
    } catch {
      return true; // storage refused (privacy settings): the default
    }
  });
  const toggle = () => {
    const next = !open;
    setOpen(next);
    try {
      store()?.setItem(RAIL_KEY, next ? 'open' : 'closed');
    } catch {
      // Not kept; this page still follows it.
    }
  };
  return [open, toggle];
}

function RailItem({
  machine,
  item,
  isOpen,
}: {
  machine: MachineSummary;
  item: InventoryItem;
  isOpen: boolean;
}) {
  const { workspace } = useLem();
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
        onClick={() => void openInWorkspace(workspace, machine, item)}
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

export function Rail({
  openIds,
  actions,
  className,
}: {
  openIds: ReadonlySet<string>;
  /** Connect app and New terminal; off while the empty workspace offers them. */
  actions: boolean;
  className?: string;
}) {
  const inv = useInventory();
  const dialogs = useDialogs();
  // Machines that are up first (lib/resource-status.ts).
  const groups = upFirst(inv.active.map((m) => ({ machine: m })))
    .map(({ machine: m }) => ({
      machine: m,
      items: [
        ...inv.terminals.filter((e) => e.machine.machine_id === m.machine_id).map((e) => e.item),
        ...inv.apps.filter((e) => e.machine.machine_id === m.machine_id).map((e) => e.item),
      ],
    }))
    .filter((g) => g.items.length > 0);
  return (
    <aside
      aria-label="Resources"
      className={cn(
        'flex w-60 shrink-0 flex-col gap-3 overflow-y-auto rounded-xl border border-border bg-surface p-2',
        className,
      )}
    >
      <h2 className="px-2 pt-1 font-mono text-[11px] uppercase tracking-wide text-muted-foreground">
        Resources
      </h2>
      {groups.length === 0 && (
        <p className="px-2 text-sm text-muted-foreground">
          {inv.loading ? 'Loading…' : 'No terminals or apps yet.'}
        </p>
      )}
      {groups.map((g) => (
        <div key={g.machine.machine_id} className="flex flex-col gap-0.5">
          <p className="flex items-center gap-1.5 px-2 text-xs text-muted-foreground">
            <span className="truncate">{g.machine.alias}</span>
          </p>
          <ul aria-label={g.machine.alias} className="flex flex-col gap-0.5">
            {g.items.map((item) => (
              <RailItem key={item.ref.id} machine={g.machine} item={item} isOpen={openIds.has(item.ref.id)} />
            ))}
          </ul>
        </div>
      ))}
      {inv.unreadable.map((u) => (
        <p key={u.machine.machine_id} className="px-2 text-xs text-muted-foreground">
          {u.machine.alias}: {u.message}
        </p>
      ))}
      <div className={cn('mt-auto flex flex-col gap-1 border-t border-border pt-2', !actions && 'hidden')}>
        <Button
          size="sm"
          variant="ghost"
          className="justify-start"
          onClick={() => dialogs.open({ kind: 'app' })}
        >
          <Plus aria-hidden="true" />
          Connect app
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="justify-start"
          onClick={() => dialogs.open({ kind: 'terminal' })}
        >
          <Plus aria-hidden="true" />
          New terminal
        </Button>
      </div>
    </aside>
  );
}
