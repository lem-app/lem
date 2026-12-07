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
 * app not connected, its machine offline) shows why, and does not open.
 * One whose machine is offline is dimmed, and says what it last reported
 * (lib/resource-status.ts).
 */

import { AppWindowIcon, DotsThreeIcon, TerminalWindowIcon } from '@phosphor-icons/react';
import type { AppItem, InventoryItem, MachineSummary } from '@/api/types';
import { useLem } from '@/app-context';
import { Dot } from '@/components/brand';
import { useDialogs } from '@/components/dialogs/controller';
import { Button } from '@/components/ui/button';
import { useSharing } from '@/lib/share-store';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/card';
import { canOpen, openInWorkspace } from '@/lib/open-resource';
import { machineUp, resourceStatus } from '@/lib/resource-status';

/** An app's loopback address: 127.0.0.1:port, or [::1]:port. */
export function loopback(item: Pick<AppItem, 'upstream'>): string {
  return `${item.upstream.family === 'v6' ? '[::1]' : '127.0.0.1'}:${item.upstream.port}`;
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
  const Icon = terminal ? TerminalWindowIcon : AppWindowIcon;
  const status = resourceStatus(machine, item);
  const openable = canOpen(machine, item);
  const up = machineUp(machine);
  const verb = terminal ? 'Resume' : 'Open';
  const { owned } = useSharing();
  // An app's shares are in the list only where apps are shared.
  const shared =
    owned.state === 'ok' &&
    owned.value.some(
      (s) => s.state === 'active' && s.machine_id === machine.machine_id && s.resource === item.ref.id,
    );
  return (
    <article
      className={cn(
        'group relative flex min-w-0 flex-col gap-4 rounded-xl border border-border bg-surface p-4 shadow-[0_1px_2px_rgba(12,12,12,0.04)] transition-all',
        openable ? 'hover:border-input hover:shadow-md' : 'bg-subtle shadow-none',
        !up && 'border-dashed border-input',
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
            !up && 'opacity-60',
          )}
        >
          <Icon className="size-[18px]" />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h3 className={cn('truncate font-medium', !up && 'text-secondary-foreground')}>{item.label}</h3>
          <p className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <span className="truncate">
              {machine.alias} · {terminal ? 'Terminal' : 'Web app'}
            </span>
            {shared && (
              <Badge variant="success" className="px-1.5 py-0 text-[11px]">
                Shared
              </Badge>
            )}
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
          <DotsThreeIcon aria-hidden="true" />
        </Button>
      </div>
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-0.5 text-xs text-muted-foreground">
          <span className="flex min-w-0 items-center gap-1.5">
            <Dot tone={status.tone} pulse={status.pulse} />
            <span className="block truncate first-letter:uppercase">{status.text}</span>
          </span>
          {status.detail !== undefined && (
            <span className="block truncate pl-3.5 first-letter:uppercase">{status.detail}</span>
          )}
          {/* Its own line: on a narrow card the state reads whole, and the
              address is what gives way. */}
          {'upstream' in item && <code className="block truncate pl-3.5 font-mono">{loopback(item)}</code>}
        </div>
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
