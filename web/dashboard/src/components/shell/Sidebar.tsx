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
 * The sidebar (md and up; spec §2 "Shell"): the logo, the main navigation,
 * and, pinned to the bottom, relay usage, Settings & security and the
 * signed-in user with Sign out. Below md it is not displayed at all, so its
 * Sign out is never a second visible one (the top bar has that one).
 */

import {
  AppWindow,
  House,
  LogOut,
  PanelsTopLeft,
  Server,
  Settings,
  SquareTerminal,
  TriangleAlert,
} from 'lucide-react';
import { useLem, useLoad } from '@/app-context';
import { Eyebrow, LemLogo } from '@/components/brand';
import { gb } from '@/components/RelayUsage';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { navigate, type Route } from '@/lib/router';
import { cn } from '@/lib/utils';
import { NavLink, OpenCount } from './nav';

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const first = parts[0]?.[0] ?? '?';
  const last = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? '') : '';
  return (first + last).toUpperCase();
}

/** Relay usage as a bar; nothing when the deployment sets no allowance or
 * it cannot be read (ADR-0006 Appendix C). */
function RelayMeter() {
  const { api } = useLem();
  const [u] = useLoad(() => api.relayUsage(), 'relay-usage');
  if (u.state !== 'ok' || u.value === null) return null;
  const { used, allowance } = u.value;
  const exhausted = used >= allowance;
  return (
    <div className="flex flex-col gap-1.5 px-2.5" aria-label="Relay usage" role="group">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span
          className={cn('flex items-center gap-1.5', exhausted ? 'text-amber-800' : 'text-muted-foreground')}
        >
          {exhausted && <TriangleAlert className="size-3.5" aria-hidden="true" />}
          {exhausted ? 'Relay used up' : 'Relay usage'}
        </span>
        <span className="tabular-nums text-secondary-foreground">
          {gb(used)} / {gb(allowance)} GB
        </span>
      </div>
      <Progress
        value={used}
        max={allowance}
        tone={exhausted ? 'warning' : 'default'}
        aria-label="Relay usage"
      />
      {exhausted && <p className="text-xs text-muted-foreground">Direct connections only until it resets.</p>}
    </div>
  );
}

export function Sidebar({ route, open, className }: { route: Route; open: number; className?: string }) {
  const lem = useLem();
  const { user } = lem.session;
  const machines = route.name === 'machines' || route.name === 'machine' || route.name === 'enroll';
  return (
    <aside
      className={cn(
        'flex w-60 shrink-0 flex-col border-r border-border bg-subtle/60 pt-[env(safe-area-inset-top)]',
        className,
      )}
    >
      <div className="flex h-14 shrink-0 items-center px-5">
        <a
          href="/"
          className="flex items-center rounded-md p-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={(e) => {
            e.preventDefault();
            navigate('/');
          }}
        >
          <LemLogo className="h-[18px]" />
        </a>
      </div>
      <nav className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-3 py-2" aria-label="Main">
        <NavLink variant="side" path="/" current={route.name === 'home'} icon={House}>
          Home
        </NavLink>
        <NavLink variant="side" path="/apps" current={route.name === 'apps'} icon={AppWindow}>
          Apps
        </NavLink>
        <NavLink variant="side" path="/terminals" current={route.name === 'terminals'} icon={SquareTerminal}>
          Terminals
        </NavLink>
        <NavLink variant="side" path="/workbench" current={route.name === 'workbench'} icon={PanelsTopLeft}>
          Workbench
          <OpenCount n={open} className="ml-auto" />
        </NavLink>
        <Eyebrow className="px-2.5 pt-5 pb-1.5">Infrastructure</Eyebrow>
        <NavLink variant="side" path="/machines" current={machines} icon={Server}>
          Machines
        </NavLink>
      </nav>
      <div className="flex shrink-0 flex-col gap-3 border-t border-border px-3 pt-4 pb-3">
        <RelayMeter />
        <NavLink variant="side" path="/settings" current={route.name === 'settings'} icon={Settings}>
          Settings &amp; security
        </NavLink>
        <div className="flex items-center gap-2.5 rounded-lg px-1.5 py-1" title={user.email ?? user.name}>
          <span
            aria-hidden="true"
            className="grid size-8 shrink-0 place-items-center rounded-full bg-highlight text-[12px] font-semibold text-foreground"
          >
            {initials(user.name)}
          </span>
          {/* One text, "Name (email)", shown on two lines. */}
          <span className="flex min-w-0 flex-1 flex-col leading-tight">
            <span className="truncate text-sm font-medium">
              {user.name}
              {user.email !== undefined && <span className="sr-only"> (</span>}
            </span>
            {user.email !== undefined && (
              <span className="truncate text-xs text-muted-foreground">
                {user.email}
                <span className="sr-only">)</span>
              </span>
            )}
          </span>
          <Button size="icon-sm" variant="ghost" aria-label="Sign out" title="Sign out" onClick={lem.signOut}>
            <LogOut aria-hidden="true" />
          </Button>
        </div>
      </div>
    </aside>
  );
}
