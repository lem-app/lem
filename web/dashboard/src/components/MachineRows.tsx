// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import {
  CaretRightIcon,
  DotsThreeIcon,
  HardDrivesIcon,
  PencilSimpleIcon,
  ProhibitIcon,
  TrashIcon,
} from '@phosphor-icons/react';
import { Dot } from '@lem/design-system/react/brand';
import { Badge } from '@lem/design-system/react/card';
import { cn } from '@lem/design-system/react/cn';
import { MenuButton } from '@lem/design-system/react/menu';
import type { MachineSummary } from '@/api/types';
import { useLem } from '@/app-context';
import { useDialogs } from '@/components/dialogs/controller';
import { UpdateButton, UpdateStatus } from '@/components/UpdateMachine';
import { engineStanding, engineVersionText } from '@/lib/engine-version';
import { canUpdate } from '@/lib/machine-update';
import { machinePath, navigate } from '@/lib/router';
import { since } from '@/lib/utils';

export function MachineStatus({ m, className }: { m: MachineSummary; className?: string }) {
  if (m.status === 'revoked')
    return (
      <span className={cn('flex items-center gap-1.5 text-xs text-muted-foreground', className)}>
        <Badge variant="destructive">Removed</Badge>
        <span>
          {[
            m.removed_by === 'machine' && 'by itself',
            m.last_seen !== undefined && `last seen ${since(m.last_seen)}`,
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </span>
    );
  return (
    <span className={cn('flex items-center gap-1.5 text-xs text-muted-foreground', className)}>
      <Dot tone={m.outdated ? 'amber' : m.online ? 'green' : 'grey'} />
      <span className={cn('capitalize', m.online && !m.outdated && 'font-medium text-green-800')}>
        {m.online ? 'online' : 'offline'}
      </span>
      {m.outdated && <span>· Cannot be opened until Lem is updated on it</span>}
      {!m.online && (
        <span>· {m.last_seen !== undefined ? `last seen ${since(m.last_seen)}` : 'never seen'}</span>
      )}
    </span>
  );
}

export function EngineVersion({ m, className }: { m: MachineSummary; className?: string }) {
  const { session } = useLem();
  const text = engineVersionText(m.engine_version);
  if (m.status === 'revoked' || text === null) return null;
  // Beside the Update button the badge would say it twice.
  const behind =
    engineStanding(m.engine_version, session.latest_engine_version) === 'behind' &&
    !(m.online && canUpdate(m, session.latest_engine_version));
  return (
    <span
      className={cn(
        'flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground',
        className,
      )}
    >
      <span className="whitespace-nowrap">Engine {text}</span>
      {/* Plain text: an outlined pill here reads as a button. */}
      {behind && (
        <>
          <span aria-hidden="true">·</span>
          <span className="whitespace-nowrap">Update available</span>
        </>
      )}
    </span>
  );
}

function MachineMenu({ m }: { m: MachineSummary }) {
  const dialogs = useDialogs();
  const { machine_id: machineId, alias } = m;
  return (
    <MenuButton
      size="icon-sm"
      variant="ghost"
      aria-label={`More: ${alias}`}
      title="More"
      menuLabel={alias}
      items={[
        { label: 'Open', icon: <HardDrivesIcon />, onSelect: () => navigate(machinePath(machineId)) },
        {
          label: 'Rename',
          icon: <PencilSimpleIcon />,
          onSelect: () => dialogs.open({ kind: 'rename-machine', machineId }),
        },
        {
          label: 'Remove',
          icon: <TrashIcon />,
          onSelect: () => dialogs.open({ kind: 'remove-machine', machineId }),
        },
      ]}
    >
      <DotsThreeIcon aria-hidden="true" />
    </MenuButton>
  );
}

const columns = 'sm:grid sm:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_auto] sm:items-center sm:gap-4';

export function MachineRows({
  machines,
  label = 'Machines',
  className,
}: {
  machines: MachineSummary[];
  label?: string;
  className?: string;
}) {
  const { session } = useLem();
  // One column for every row's button, so the columns stay under their heads.
  const slot = machines.some((m) => canUpdate(m, session.latest_engine_version));
  const menus = machines.some((m) => m.status !== 'revoked');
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
          menus && (slot ? 'sm:pr-[8.5rem]' : 'sm:pr-14'),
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
            // The hover is the row's, so it also covers the Update column beside the link; over
            // the button the row lets go, and the button's own hover is the one that shows.
            <li
              key={m.machine_id}
              className="flex flex-wrap items-center transition-colors hover:bg-subtle has-[button:hover]:bg-transparent"
            >
              <a
                href={href}
                className={cn(
                  'group flex min-w-0 flex-1 items-center gap-3.5 px-4 py-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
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
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className={cn('truncate font-medium', revoked && 'text-muted-foreground')}>
                      {m.alias}
                    </span>
                    <MachineStatus m={m} className="sm:hidden" />
                    <EngineVersion m={m} />
                  </span>
                </span>
                <MachineStatus m={m} className="max-sm:hidden" />
                <span
                  className={cn(
                    'flex w-4 shrink-0 items-center justify-end gap-1 text-sm text-muted-foreground group-hover:text-foreground sm:w-14',
                    !revoked && 'max-sm:hidden',
                  )}
                >
                  <span className="max-sm:sr-only">View</span>
                  <CaretRightIcon
                    className="size-4 transition-transform group-hover:translate-x-0.5"
                    aria-hidden="true"
                  />
                </span>
              </a>
              {/* A phone has no room for a column beside the name: the button takes a line under it. */}
              {slot && (
                <span className="flex shrink-0 pr-2 max-sm:order-1 max-sm:-mt-1.5 max-sm:basis-full max-sm:pb-3 max-sm:pl-16 max-sm:empty:hidden sm:w-20 sm:justify-end">
                  {!revoked && <UpdateButton m={m} />}
                </span>
              )}
              {!revoked && (
                <span className="flex w-10 shrink-0">
                  <MachineMenu m={m} />
                </span>
              )}
              <UpdateStatus m={m} className="order-2 -mt-1.5 basis-full pb-3 pl-16 pr-4" />
            </li>
          );
        })}
      </ul>
    </div>
  );
}
