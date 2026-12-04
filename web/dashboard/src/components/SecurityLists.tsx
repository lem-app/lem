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
 * The rows Settings & security and the Security activity dialog both show
 * (ADR-0007 §3.4): sign-ins by their public ID, and machines added or
 * re-keyed. Neither has a per-row action: the list shows what is there,
 * and Sign out everywhere or Remove machine is the containment.
 */

import { DesktopIcon, DeviceMobileIcon, HardDrivesIcon } from '@phosphor-icons/react';
import type { MachineNotice, SessionInfo } from '@/api/types';
import { noticeText, useCurrentNames } from '@/components/MachineNotices';
import { Badge } from '@/components/ui/card';
import { cn, since } from '@/lib/utils';

/** What to do about a machine change the user did not make. */
export const NOT_YOU =
  'Not you? Remove the machine, sign out everywhere, and secure your sign-in provider account.';

/** Sign-ins, "This session" marked. */
export function SessionList({
  sessions,
  label,
  compact = false,
}: {
  sessions: SessionInfo[];
  label: string;
  /** Tighter rows, for a dialog. */
  compact?: boolean;
}) {
  return (
    <ul className="divide-y divide-border" aria-label={label}>
      {sessions.map((s) => {
        const Icon = /iOS|Android|iPhone|iPad/i.test(s.agent ?? '') ? DeviceMobileIcon : DesktopIcon;
        return (
          <li
            key={s.session_id}
            className={cn('flex items-center gap-3.5 text-sm', compact ? 'px-3.5 py-3' : 'px-5 py-3.5')}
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
            {s.current && <Badge variant="success">This session</Badge>}
          </li>
        );
      })}
    </ul>
  );
}

/** Machines added or re-keyed, one sentence each ("Machine X approved …"). */
export function MachineChangeList({
  changes,
  label,
  compact = false,
}: {
  changes: MachineNotice[];
  label: string;
  /** Tighter rows, for a dialog. */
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
