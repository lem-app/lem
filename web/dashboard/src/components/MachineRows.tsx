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
 * The machine list (docs/design/dashboard-workspace.md §2, §5): a list
 * named "Machines" whose rows read as a table on wide screens (machine,
 * status, View) and stack below sm. Each row is one link to the machine's
 * page, and holds the alias, "online" or "offline", and the engine's
 * version ("Update available" when it is behind the latest release).
 * Removed machines are a list of their own, "Removed machines" (MachineList).
 */

import { CaretRightIcon, HardDrivesIcon, ProhibitIcon } from '@phosphor-icons/react';
import type { MachineSummary } from '@/api/types';
import { useLem } from '@/app-context';
import { Dot } from '@/components/brand';
import { Badge } from '@/components/ui/card';
import { engineStanding, engineVersionText } from '@/lib/engine-version';
import { machinePath, navigate } from '@/lib/router';
import { cn, since } from '@/lib/utils';

/** Online, or offline and when it was last seen. The words are lower case in
 * the text ("online"), capitalised by style. */
export function MachineStatus({ m, className }: { m: MachineSummary; className?: string }) {
  if (m.status === 'revoked')
    return (
      <span className={cn('flex items-center gap-1.5 text-xs text-muted-foreground', className)}>
        <Badge variant="destructive">Removed</Badge>
        {m.last_seen !== undefined && <span>last seen {since(m.last_seen)}</span>}
      </span>
    );
  return (
    <span className={cn('flex items-center gap-1.5 text-xs text-muted-foreground', className)}>
      <Dot tone={m.online ? 'green' : 'grey'} />
      <span className={cn('capitalize', m.online && 'font-medium text-green-800')}>
        {m.online ? 'online' : 'offline'}
      </span>
      {!m.online && (
        <span>· {m.last_seen !== undefined ? `last seen ${since(m.last_seen)}` : 'never seen'}</span>
      )}
    </span>
  );
}

/** The machine's engine version, as its last hello said it, and "Update
 * available" when it is known to be older than the latest release (only
 * shown: the owner updates it on the machine, engineUpdateWay). Nothing for
 * a removed machine or one that has not said it. */
export function EngineVersion({ m, className }: { m: MachineSummary; className?: string }) {
  const { session } = useLem();
  const text = engineVersionText(m.engine_version);
  if (m.status === 'revoked' || text === null) return null;
  const behind = engineStanding(m.engine_version, session.latest_engine_version) === 'behind';
  return (
    <span className={cn('flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground', className)}>
      <span className="truncate">Engine {text}</span>
      {behind && <Badge variant="outline">Update available</Badge>}
    </span>
  );
}

const columns = 'sm:grid sm:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_auto] sm:items-center sm:gap-4';

export function MachineRows({
  machines,
  label = 'Machines',
  className,
}: {
  machines: MachineSummary[];
  /** The list's name: "Machines", "Removed machines". */
  label?: string;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'overflow-hidden rounded-xl border border-border bg-surface shadow-[0_1px_2px_rgba(12,12,12,0.04)]',
        className,
      )}
    >
      <div
        aria-hidden="true"
        className={cn(
          'hidden border-b border-border bg-subtle px-4 py-2 font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground',
          columns,
        )}
      >
        <span>Machine</span>
        <span>Status</span>
        <span className="w-14" />
      </div>
      <ul className="divide-y divide-border" aria-label={label}>
        {machines.map((m) => {
          const href = machinePath(m.machine_id);
          const revoked = m.status === 'revoked';
          return (
            <li key={m.machine_id}>
              <a
                href={href}
                className={cn(
                  'group flex items-center gap-3.5 px-4 py-3 transition-colors hover:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
                  columns,
                )}
                onClick={(e) => {
                  e.preventDefault();
                  navigate(href);
                }}
              >
                <span className="flex min-w-0 flex-1 items-center gap-3">
                  <span
                    aria-hidden="true"
                    className={cn(
                      'grid size-9 shrink-0 place-items-center rounded-lg border',
                      m.online && !revoked
                        ? 'border-foreground bg-foreground text-background'
                        : 'border-border bg-subtle text-muted-foreground',
                    )}
                  >
                    {revoked ? <ProhibitIcon className="size-4" /> : <HardDrivesIcon className="size-4" />}
                  </span>
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className={cn('truncate font-medium', revoked && 'text-muted-foreground')}>
                      {m.alias}
                    </span>
                    <MachineStatus m={m} className="sm:hidden" />
                    <EngineVersion m={m} />
                  </span>
                </span>
                <MachineStatus m={m} className="max-sm:hidden" />
                <span className="flex w-14 shrink-0 items-center justify-end gap-1 text-sm text-muted-foreground group-hover:text-foreground">
                  <span className="max-sm:sr-only">View</span>
                  <CaretRightIcon
                    className="size-4 transition-transform group-hover:translate-x-0.5"
                    aria-hidden="true"
                  />
                </span>
              </a>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
