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

// The admin shell (docs/design/admin.md §2 "Shell"): the read-only banner
// across the top, a sidebar from md up (the logo and "Admin", eight links,
// the control plane's origin and version, the read-only line), a top bar
// and a scrolling strip below md. No sign-out: there is no session; closing
// the SSH tunnel ends access, and Forget token (in the banner) drops the
// access token from this tab.

import {
  ArrowsLeftRightIcon,
  FlagIcon,
  GaugeIcon,
  GearSixIcon,
  HardDrivesIcon,
  PlugsConnectedIcon,
  ScrollIcon,
  UserPlusIcon,
  UsersIcon,
  type Icon,
} from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import { LemLogo } from '@/components/brand';
import { cn } from '@/lib/utils';
import type { Service } from '../api/types';
import { BASE, navigate, type Route } from '../router';

interface Item {
  path: string;
  label: string;
  icon: Icon;
  current: (r: Route) => boolean;
}

// The navigation. A user's plan and limits are on the user's page; abuse
// reports have their own (feat/cp-entitlements).
export const NAV: readonly Item[] = [
  { path: `${BASE}/`, label: 'Overview', icon: GaugeIcon, current: (r) => r.name === 'overview' },
  {
    path: `${BASE}/users`,
    label: 'Users',
    icon: UsersIcon,
    current: (r) => r.name === 'users' || r.name === 'user',
  },
  {
    path: `${BASE}/machines`,
    label: 'Machines',
    icon: HardDrivesIcon,
    current: (r) => r.name === 'machines' || r.name === 'machine',
  },
  {
    path: `${BASE}/enrollments`,
    label: 'Enrollments',
    icon: PlugsConnectedIcon,
    current: (r) => r.name === 'enrollments',
  },
  { path: `${BASE}/signups`, label: 'Sign-ups', icon: UserPlusIcon, current: (r) => r.name === 'signups' },
  { path: `${BASE}/reports`, label: 'Reports', icon: FlagIcon, current: (r) => r.name === 'reports' },
  { path: `${BASE}/relay`, label: 'Relay', icon: ArrowsLeftRightIcon, current: (r) => r.name === 'relay' },
  { path: `${BASE}/audit`, label: 'Audit log', icon: ScrollIcon, current: (r) => r.name === 'audit' },
  { path: `${BASE}/system`, label: 'System', icon: GearSixIcon, current: (r) => r.name === 'system' },
];

function NavItem({ item, route, variant }: { item: Item; route: Route; variant: 'side' | 'strip' }) {
  const current = item.current(route);
  const Icon = item.icon;
  return (
    <a
      href={item.path}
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
        if (e.metaKey || e.ctrlKey || e.shiftKey) return;
        e.preventDefault();
        navigate(item.path);
      }}
    >
      <Icon className={cn('size-4 shrink-0', variant === 'strip' && 'max-sm:hidden')} aria-hidden="true" />
      {item.label}
    </a>
  );
}

function Brand() {
  return (
    <a
      href={`${BASE}/`}
      className="flex items-center gap-2.5 rounded-md p-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      onClick={(e) => {
        e.preventDefault();
        navigate(`${BASE}/`);
      }}
    >
      <LemLogo className="h-[18px]" title="Lem admin" />
      <span className="rounded bg-foreground px-1.5 py-0.5 font-mono text-[11px] font-semibold tracking-wide text-background uppercase">
        Admin
      </span>
    </a>
  );
}

function host(origin: string): string {
  return origin.replace(/^https?:\/\//, '');
}

export function AdminShell({
  route,
  service,
  onForget,
  children,
}: {
  route: Route;
  service: Service | null;
  /** Forget the access token: the prompt shows again. */
  onForget: () => void;
  children: ReactNode;
}) {
  return (
    <div className="flex min-h-dvh flex-col">
      {/* Which control plane this tunnel reaches (a self-hoster may have two). */}
      <div
        className="flex h-7 shrink-0 items-center justify-center gap-2 border-b border-border bg-muted px-4 text-xs text-secondary-foreground"
        data-testid="admin-banner"
      >
        <span className="font-medium">Admin</span>
        <span aria-hidden="true">·</span>
        <span className="truncate font-mono">{service?.public_origin ?? '…'}</span>
        <span aria-hidden="true">·</span>
        <span>read-only</span>
        <span aria-hidden="true">·</span>
        <button
          type="button"
          className="shrink-0 rounded-sm font-medium text-secondary-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          onClick={onForget}
        >
          Forget token
        </button>
      </div>
      <div className="flex min-h-0 flex-1">
        <aside className="sticky top-0 flex h-[calc(100dvh-1.75rem)] w-60 shrink-0 flex-col self-start border-r border-border bg-subtle/60 max-md:hidden">
          <div className="flex h-14 shrink-0 items-center px-5">
            <Brand />
          </div>
          <nav className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-3 py-2" aria-label="Admin">
            {NAV.map((item) => (
              <NavItem key={item.path} item={item} route={route} variant="side" />
            ))}
          </nav>
          <div className="flex shrink-0 flex-col gap-1.5 border-t border-border px-5 py-4 text-xs text-muted-foreground">
            {service !== null && (
              <p className="truncate font-mono text-secondary-foreground" title={service.public_origin}>
                {host(service.public_origin)} · {service.version}
              </p>
            )}
            <p className="leading-relaxed">
              Read-only. Changes are <code className="font-mono">lem-control admin</code> commands on the
              host.
            </p>
          </div>
        </aside>
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex flex-col gap-1 border-b border-border bg-background md:hidden">
            <div className="flex h-12 items-center px-4">
              <Brand />
            </div>
            <nav className="flex gap-1 overflow-x-auto px-3 pb-1.5" aria-label="Admin">
              {NAV.map((item) => (
                <NavItem key={item.path} item={item} route={route} variant="strip" />
              ))}
            </nav>
          </header>
          <main className="flex-1 px-4 py-6 md:p-6 lg:p-8">
            <div className="mx-auto flex w-full max-w-7xl flex-col gap-6">{children}</div>
          </main>
        </div>
      </div>
    </div>
  );
}
