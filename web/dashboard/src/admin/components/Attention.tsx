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

// The overview's "Needs attention" (docs/design/admin.md §3.1, §6.1): one
// row per condition, worst first, each with its icon and its level as a
// word (never colour alone) and a link to the page that explains it.

import { ArrowRightIcon, InfoIcon, WarningCircleIcon, WarningIcon, type Icon } from '@phosphor-icons/react';
import { Alert } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import type { Attention, AttentionLevel } from '../api/types';
import { Link } from './bits';

const RANK: Record<AttentionLevel, number> = { critical: 0, warning: 1, info: 2 };

/** Worst first; within a level, the server's order. */
export function sortAttention(items: readonly Attention[]): Attention[] {
  return items
    .map((a, i) => ({ a, i }))
    .sort((x, y) => RANK[x.a.level] - RANK[y.a.level] || x.i - y.i)
    .map((x) => x.a);
}

const LOOK: Record<AttentionLevel, { icon: Icon; word: string; tone: string }> = {
  critical: { icon: WarningCircleIcon, word: 'Critical', tone: 'text-red-700' },
  warning: { icon: WarningIcon, word: 'Warning', tone: 'text-amber-700' },
  info: { icon: InfoIcon, word: 'Info', tone: 'text-secondary-foreground' },
};

/** The page a link names, as the navigation calls it ("Relay"). */
export function linkName(link: string): string {
  const seg = link.replace(/^\/admin\/?/, '').split(/[/?]/)[0] ?? '';
  const names: Record<string, string> = {
    '': 'Overview',
    users: 'Users',
    machines: 'Machines',
    enrollments: 'Enrollments',
    signups: 'Sign-ups',
    reports: 'Reports',
    relay: 'Relay',
    audit: 'Audit log',
    system: 'System',
  };
  return names[seg] ?? 'Details';
}

export function AttentionList({ items }: { items: Attention[] }) {
  if (items.length === 0) return <Alert variant="success">Nothing needs attention.</Alert>;
  return (
    <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface">
      {sortAttention(items).map((a) => {
        const look = LOOK[a.level];
        const Icon = look.icon;
        return (
          <li key={a.code} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-sm">
            <span
              className={cn(
                'inline-flex w-20 shrink-0 items-center gap-1.5 text-xs font-semibold',
                look.tone,
              )}
            >
              <Icon className="size-4" aria-hidden="true" />
              {look.word}
            </span>
            <span className="min-w-0 flex-1">{a.title}</span>
            <Link href={a.link} className="inline-flex items-center gap-1 text-sm font-medium">
              {linkName(a.link)}
              <ArrowRightIcon className="size-3.5" aria-hidden="true" />
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
