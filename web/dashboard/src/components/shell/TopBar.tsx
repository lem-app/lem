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
 * The top bar, the page's only <header> (spec §2 "Shell"): the breadcrumb,
 * Search (⌘K / Ctrl+K), Create and Security activity (a dot, and "new" in
 * its name, while machine notices are undismissed). Below md it also
 * carries the logo and Sign out (the sidebar is not shown there), and the
 * main navigation as a strip that scrolls sideways; Security activity stays,
 * as an icon like Search and Sign out. A staging deployment says "Staging"
 * after the breadcrumb.
 */

import {
  AppWindowIcon,
  CaretRightIcon,
  GearSixIcon,
  HardDrivesIcon,
  HouseIcon,
  LayoutIcon,
  MagnifyingGlassIcon,
  PlusIcon,
  ShieldWarningIcon,
  SignOutIcon,
  TerminalWindowIcon,
  UsersThreeIcon,
  type Icon,
} from '@phosphor-icons/react';
import { Fragment, useEffect, useRef, type ReactNode } from 'react';
import { useLem } from '@/app-context';
import { LemLogo } from '@/components/brand';
import { useDialogs } from '@/components/dialogs/controller';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/card';
import { Kbd, modShortcut } from '@/components/ui/kbd';
import { useInventory } from '@/lib/inventory';
import { useNotices } from '@/lib/notices';
import { sharedBadge, useSharing, waitingBadge } from '@/lib/share-store';
import { navigate, type Route } from '@/lib/router';
import { cn } from '@/lib/utils';
import { NavLink, NewCount, OpenCount } from './nav';

const TITLES: Record<Route['name'], string> = {
  home: 'Home',
  apps: 'Apps',
  terminals: 'Terminals',
  workspace: 'Workspace',
  machines: 'Machines',
  machine: 'Machines',
  enroll: 'Connect a machine',
  settings: 'Settings & security',
  shared: 'Shared with me',
  invitation: 'Invitation',
  tab: 'Open in its own tab',
  'not-found': 'Page not found',
};

type Crumb = { label: string; path?: string };

function crumbs(route: Route, alias: string | undefined): Crumb[] {
  if (route.name === 'machine')
    return [{ label: 'Machines', path: '/machines' }, { label: alias ?? route.machineId }];
  if (route.name === 'enroll') return [{ label: 'Machines', path: '/machines' }, { label: TITLES.enroll }];
  return [{ label: TITLES[route.name] }];
}

function Breadcrumb({ route }: { route: Route }) {
  const inv = useInventory();
  const list = crumbs(route, route.name === 'machine' ? inv.machine(route.machineId)?.alias : undefined);
  return (
    <nav aria-label="Breadcrumb" className="min-w-0 max-md:hidden">
      <ol className="flex min-w-0 items-center gap-1.5 text-sm">
        {list.map((c, i) => (
          <Fragment key={i}>
            {i > 0 && (
              <li aria-hidden="true" className="text-muted-foreground">
                <CaretRightIcon className="size-3.5" />
              </li>
            )}
            <li className="min-w-0 truncate">
              {c.path !== undefined ? (
                <a
                  href={c.path}
                  className="rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={(e) => {
                    e.preventDefault();
                    if (c.path !== undefined) navigate(c.path);
                  }}
                >
                  {c.label}
                </a>
              ) : (
                <span aria-current="page" className="font-medium">
                  {c.label}
                </span>
              )}
            </li>
          </Fragment>
        ))}
      </ol>
    </nav>
  );
}

/** Scrolls the strip sideways, and only sideways (the page stays where it
 * is), until its current page's link shows. */
function revealCurrent(strip: HTMLElement): void {
  const current = strip.querySelector('[aria-current="page"]');
  if (!current) return;
  const a = current.getBoundingClientRect();
  const b = strip.getBoundingClientRect();
  if (a.right > b.right) strip.scrollLeft += a.right - b.right;
  else if (a.left < b.left) strip.scrollLeft -= b.left - a.left;
}

function MobileNav({ route, open }: { route: Route; open: number }) {
  const snap = useSharing();
  const sharing = snap.state === 'on';
  const item = (path: string, current: boolean, icon: Icon, label: ReactNode) => (
    <NavLink variant="strip" path={path} current={current} icon={icon}>
      {label}
    </NavLink>
  );
  // The strip scrolls sideways: the current page's link is kept in view, at
  // each page and whenever the strip changes size (it is hidden from md up,
  // so a window narrowed past md shows it with no change of page).
  const strip = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = strip.current;
    if (!el) return;
    revealCurrent(el);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => revealCurrent(el));
    ro.observe(el);
    return () => ro.disconnect();
  }, [route.name]);
  return (
    <nav
      ref={strip}
      // The right edge fades: the strip scrolls, and more is past it.
      className="-mt-1 flex h-11 items-center gap-1 overflow-x-auto px-2 pr-8 pb-1 [mask-image:linear-gradient(to_right,#000_calc(100%_-_2rem),transparent)] md:hidden"
      aria-label="Main"
    >
      {item(
        '/',
        route.name === 'home',
        HouseIcon,
        <>
          Home
          {sharing && <NewCount n={waitingBadge(snap)} what="waiting for you" />}
        </>,
      )}
      {item('/apps', route.name === 'apps', AppWindowIcon, 'Apps')}
      {item('/terminals', route.name === 'terminals', TerminalWindowIcon, 'Terminals')}
      {item(
        '/workspace',
        route.name === 'workspace',
        LayoutIcon,
        <>
          Workspace
          <OpenCount n={open} />
        </>,
      )}
      {item(
        '/machines',
        route.name === 'machines' || route.name === 'machine' || route.name === 'enroll',
        HardDrivesIcon,
        'Machines',
      )}
      {sharing &&
        item(
          '/shared',
          route.name === 'shared',
          UsersThreeIcon,
          <>
            <span aria-hidden="true">Shared</span>
            <span className="sr-only">Shared with me</span>
            <NewCount n={sharedBadge(snap)} what="new" />
          </>,
        )}
      {item('/settings', route.name === 'settings', GearSixIcon, 'Settings')}
    </nav>
  );
}

export function TopBar({ route, open, className }: { route: Route; open: number; className?: string }) {
  const lem = useLem();
  const dialogs = useDialogs();
  // Undismissed machine notices: the dot, shared with the banner, so
  // dismissing the banner clears it.
  const fresh = useNotices().notices.length > 0;
  const activity = fresh ? 'Security activity, new' : 'Security activity';
  return (
    <header
      className={cn(
        'sticky top-0 z-30 border-b border-border bg-background/90 pt-[env(safe-area-inset-top)] backdrop-blur supports-[backdrop-filter]:bg-background/75',
        className,
      )}
    >
      <div className="flex h-14 items-center gap-3 px-3 md:px-6">
        <a
          href="/"
          className="flex shrink-0 items-center rounded-md p-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:hidden"
          onClick={(e) => {
            e.preventDefault();
            navigate('/');
          }}
        >
          <LemLogo className="h-[18px]" />
        </a>
        <Breadcrumb route={route} />
        {lem.cfg.staging && (
          <Badge variant="warning" className="shrink-0">
            Staging
          </Badge>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            className="max-md:size-8 max-md:px-0 md:w-52 md:justify-start md:text-muted-foreground"
            aria-keyshortcuts="Meta+K Control+K"
            onClick={() => dialogs.open({ kind: 'search' })}
          >
            <MagnifyingGlassIcon aria-hidden="true" />
            <span className="max-md:sr-only">Search</span>
            <Kbd aria-hidden="true" className="ml-auto max-md:hidden">
              {modShortcut('K')}
            </Kbd>
          </Button>
          <Button size="sm" onClick={() => dialogs.open({ kind: 'create' })}>
            <PlusIcon aria-hidden="true" />
            Create
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            className="relative"
            aria-label={activity}
            title={activity}
            onClick={() => dialogs.open({ kind: 'activity' })}
          >
            <ShieldWarningIcon aria-hidden="true" />
            {fresh && (
              <span
                aria-hidden="true"
                className="absolute top-1.5 right-1.5 size-2 rounded-full bg-brand ring-2 ring-background"
              />
            )}
          </Button>
          <Button variant="ghost" size="icon-sm" className="md:hidden" title="Sign out" onClick={lem.signOut}>
            <SignOutIcon aria-hidden="true" />
            <span className="sr-only">Sign out</span>
          </Button>
        </div>
      </div>
      <MobileNav route={route} open={open} />
    </header>
  );
}
