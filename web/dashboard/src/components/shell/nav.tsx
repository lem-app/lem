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

/** The main navigation's links: the sidebar's (md and up), its rail when
 * collapsed, and the strip's (below). */

import type { Icon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import { navigate } from '@/lib/router';
import { cn } from '@/lib/utils';

export function NavLink({
  path,
  current,
  icon: Icon,
  variant,
  children,
}: {
  path: string;
  current: boolean;
  icon: Icon;
  /** side: a row of the sidebar; strip: a tab of the mobile strip. */
  variant: 'side' | 'strip';
  children: ReactNode;
}) {
  return (
    <a
      href={path}
      aria-current={current ? 'page' : undefined}
      className={cn(
        'relative flex shrink-0 items-center gap-2.5 rounded-lg text-sm font-medium text-secondary-foreground transition-colors hover:bg-muted hover:text-foreground',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        variant === 'side' ? 'h-9 px-2.5' : 'h-9 gap-2 px-3',
        current && 'bg-muted text-foreground',
        current &&
          (variant === 'side'
            ? 'before:absolute before:inset-y-2 before:-left-3 before:w-0.5 before:rounded-full before:bg-brand'
            : 'after:absolute after:inset-x-3 after:-bottom-[5px] after:h-0.5 after:rounded-full after:bg-brand'),
      )}
      onClick={(e) => {
        e.preventDefault();
        navigate(path);
      }}
    >
      <Icon className={cn('size-4 shrink-0', variant === 'strip' && 'max-sm:hidden')} aria-hidden="true" />
      {children}
    </a>
  );
}

/** The workspaces the Workspaces item counts, given the open tabs and the
 * tiling's workspaces (null with LEM_PANES off): the rows of the list under
 * it (empty ones too), or else the one tabbed Workspace while a tab is open
 * in it. */
export function workspaceCount(tabs: number, tiled: number | null): number {
  return tiled ?? (tabs > 0 ? 1 : 0);
}

/** The number of workspaces, read out as "(n workspaces)". */
export function WorkspaceCount({ n, className }: { n: number; className?: string }) {
  if (n === 0) return null;
  return (
    <span
      className={cn(
        'rounded-full bg-foreground px-1.5 text-[11px] leading-4 font-semibold text-background tabular-nums',
        className,
      )}
    >
      <span className="sr-only">(</span>
      {n}
      <span className="sr-only"> {n === 1 ? 'workspace' : 'workspaces'})</span>
    </span>
  );
}

/** What waits for the user on a page (sharing: people to give access to,
 * invitations and shares new to them), read out as "(n new)". */
export function NewCount({ n, what, className }: { n: number; what: string; className?: string }) {
  if (n === 0) return null;
  return (
    <span
      className={cn(
        'rounded-full bg-amber-200 px-1.5 text-[11px] leading-4 font-semibold text-amber-950 tabular-nums',
        className,
      )}
      data-testid="new-count"
    >
      <span className="sr-only">(</span>
      {n}
      <span className="sr-only"> {what})</span>
    </span>
  );
}

/** A link of the collapsed sidebar's rail: its icon, its words for the
 * tooltip and the screen reader, a count (WorkspaceCount, NewCount) at the
 * icon's corner; the current page marked as in the sidebar. */
export function RailLink({
  path,
  current,
  icon: Icon,
  label,
  children,
}: {
  path: string;
  current: boolean;
  icon: Icon;
  label: string;
  /** A count, drawn small at the icon's corner. */
  children?: ReactNode;
}) {
  return (
    <a
      href={path}
      title={label}
      aria-current={current ? 'page' : undefined}
      className={cn(
        'relative grid size-9 shrink-0 place-items-center rounded-lg text-secondary-foreground transition-colors hover:bg-muted hover:text-foreground',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        current &&
          'bg-muted text-foreground before:absolute before:inset-y-2 before:-left-1.5 before:w-0.5 before:rounded-full before:bg-brand',
      )}
      onClick={(e) => {
        e.preventDefault();
        navigate(path);
      }}
    >
      <Icon className="size-4 shrink-0" aria-hidden="true" />
      <span className="sr-only">{label}</span>{' '}
      {children !== undefined && (
        <span className="pointer-events-none absolute -top-1 -right-1 [&>span]:px-1 [&>span]:text-[10px] [&>span]:leading-3.5">
          {children}
        </span>
      )}
    </a>
  );
}
