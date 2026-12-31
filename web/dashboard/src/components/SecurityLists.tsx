// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { DesktopIcon, DeviceMobileIcon, HardDrivesIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import { Badge } from '@lem/design-system/react/card';
import { cn } from '@lem/design-system/react/cn';
import type { MachineNotice, SessionInfo } from '@/api/types';
import { noticeText, useCurrentNames } from '@/components/MachineNotices';
import { since } from '@/lib/utils';

export const NOT_YOU =
  'Not you? Remove the machine, sign out everywhere, and secure your sign-in provider account.';

export function SessionList({
  sessions,
  label,
  own,
  compact = false,
}: {
  sessions: SessionInfo[];
  label: string;
  // Under this browser's own sign-in.
  own?: ReactNode;
  compact?: boolean;
}) {
  return (
    <ul className="divide-y divide-border" aria-label={label}>
      {sessions.map((s) => {
        const Icon = /iOS|Android|iPhone|iPad/i.test(s.agent ?? '') ? DeviceMobileIcon : DesktopIcon;
        return (
          <li
            key={s.session_id}
            className={cn(
              'flex flex-wrap items-center gap-x-3.5 gap-y-2 text-sm',
              compact ? 'px-3.5 py-3' : 'px-5 py-3.5',
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                'grid size-9 shrink-0 place-items-center rounded-lg border',
                s.current
                  ? 'border-foreground bg-foreground text-background'
                  : 'border-border bg-subtle text-muted-foreground',
              )}
            >
              <Icon className="size-4" />
            </span>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="font-medium">
                {s.agent ?? 'Unknown browser'}, from {s.network ?? 'an unknown network'}
              </span>
              <span className="truncate text-xs text-muted-foreground">
                Signed in {since(s.signed_in_at)} ·{' '}
                <code className="font-mono text-[11px]">{s.session_id}</code>
              </span>
            </div>
            <span className="flex shrink-0 flex-wrap justify-end gap-1.5 max-sm:flex-col max-sm:items-end">
              {s.short !== true && <Badge variant="muted">Trusted</Badge>}
              {s.current && <Badge variant="success">This session</Badge>}
            </span>
            {s.current && own !== undefined && <div className="basis-full pl-[3.125rem]">{own}</div>}
          </li>
        );
      })}
    </ul>
  );
}

export function MachineChangeList({
  changes,
  label,
  compact = false,
}: {
  changes: MachineNotice[];
  label: string;
  compact?: boolean;
}) {
  const current = useCurrentNames();
  return (
    <ul className="divide-y divide-border" aria-label={label}>
      {changes.map((n) => (
        <li key={n.seq} className={cn('flex items-start gap-3.5 py-3 text-sm', compact ? 'px-3.5' : 'px-5')}>
          <HardDrivesIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1">{noticeText(n, current(n.machine_id))}</span>
        </li>
      ))}
    </ul>
  );
}
