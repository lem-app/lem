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
 * A terminal or an app as a card (docs/design/dashboard-workspace.md §2):
 * icon, name, "<machine> · Web app" or "· Terminal", its state, and the
 * open action, a button named "Open <label>" (app) or "Resume <label>"
 * (terminal) whose hit area covers the card. "More: <label>" opens the
 * resource dialog. One that cannot be opened (a terminal not running, an
 * app not connected) shows why, and does not open.
 */

import { AppWindow, Ellipsis, SquareTerminal } from 'lucide-react';
import type { AppItem, InventoryItem, MachineSummary, TerminalItem } from '@/api/types';
import { useLem } from '@/app-context';
import { Dot, type Tone } from '@/components/brand';
import { useDialogs } from '@/components/dialogs/controller';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { canOpen, openInWorkspace } from '@/lib/open-resource';

export const TERMINAL_TONE: Record<TerminalItem['state'], Tone> = {
  starting: 'amber',
  running: 'green',
  stopping: 'amber',
  stopped: 'grey',
  exited: 'grey',
  lost: 'red',
  failed: 'red',
};

export const REACHABILITY: Record<AppItem['reachability'], string> = {
  reachable: 'reachable',
  unreachable: 'not reachable',
  foreign_listener: 'served by another user',
};

/** An app's loopback address: 127.0.0.1:port, or [::1]:port. */
export function loopback(item: Pick<AppItem, 'upstream'>): string {
  return `${item.upstream.family === 'v6' ? '[::1]' : '127.0.0.1'}:${item.upstream.port}`;
}

/** The state line's dot and words. */
export function resourceStatus(item: InventoryItem): { tone: Tone; text: string; pulse: boolean } {
  if ('state' in item)
    return {
      tone: TERMINAL_TONE[item.state],
      text: item.state,
      pulse: item.state === 'starting' || item.state === 'stopping',
    };
  if (!item.published) return { tone: 'grey', text: 'not connected', pulse: false };
  return {
    tone: item.reachability === 'reachable' ? 'green' : 'amber',
    text: REACHABILITY[item.reachability],
    pulse: false,
  };
}

export function ResourceCard({
  machine,
  item,
  className,
}: {
  machine: MachineSummary;
  item: InventoryItem;
  className?: string;
}) {
  const { workspace } = useLem();
  const dialogs = useDialogs();
  const terminal = item.ref.kind === 'terminal';
  const Icon = terminal ? SquareTerminal : AppWindow;
  const status = resourceStatus(item);
  const openable = canOpen(item);
  const verb = terminal ? 'Resume' : 'Open';
  return (
    <article
      className={cn(
        'group relative flex min-w-0 flex-col gap-4 rounded-xl border border-border bg-surface p-4 shadow-[0_1px_2px_rgba(12,12,12,0.04)] transition-all',
        openable ? 'hover:border-input hover:shadow-md' : 'bg-subtle shadow-none',
        className,
      )}
    >
      <div className="flex items-start gap-3">
        <span
          aria-hidden="true"
          className={cn(
            'grid size-10 shrink-0 place-items-center rounded-lg border',
            openable
              ? 'border-foreground bg-foreground text-background'
              : 'border-border bg-subtle text-muted-foreground',
          )}
        >
          <Icon className="size-[18px]" />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h3 className="truncate font-medium">{item.label}</h3>
          <p className="truncate text-xs text-muted-foreground">
            {machine.alias} · {terminal ? 'Terminal' : 'Web app'}
          </p>
        </div>
        <Button
          size="icon-sm"
          variant="ghost"
          className="relative z-10 -mt-1 -mr-1"
          aria-label={`More: ${item.label}`}
          title="More"
          onClick={() => dialogs.open({ kind: 'resource', machineId: machine.machine_id, ref: item.ref })}
        >
          <Ellipsis aria-hidden="true" />
        </Button>
      </div>
      <div className="flex items-center justify-between gap-3">
        <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <Dot tone={status.tone} pulse={status.pulse} />
          <span className="block truncate first-letter:uppercase">{status.text}</span>
          {'upstream' in item && <code className="truncate font-mono">· {loopback(item)}</code>}
          {!machine.online && <span className="truncate">· machine offline</span>}
        </span>
        <Button
          size="xs"
          variant={openable ? 'default' : 'outline'}
          disabled={!openable}
          aria-label={`${verb} ${item.label}`}
          // The card is the button's hit area (the More button sits above it).
          className="after:absolute after:inset-0 after:rounded-xl"
          onClick={() => void openInWorkspace(workspace, machine, item)}
        >
          {verb}
        </Button>
      </div>
    </article>
  );
}

/** Cards as a list named `label` ("Apps", "Terminals"). */
export function ResourceGrid({
  label,
  entries,
  className,
}: {
  label: string;
  entries: { machine: MachineSummary; item: InventoryItem }[];
  className?: string;
}) {
  return (
    <ul className={cn('grid gap-3 sm:grid-cols-2 lg:grid-cols-3', className)} aria-label={label}>
      {entries.map(({ machine, item }) => (
        <li key={`${machine.machine_id}/${item.ref.id}`} className="flex">
          <ResourceCard machine={machine} item={item} className="flex-1" />
        </li>
      ))}
    </ul>
  );
}
