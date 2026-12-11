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
 * The sidebar (md and up; spec §2 "Shell"): the logo and Hide sidebar, the
 * main navigation, and, pinned to the bottom, relay usage and the account
 * menu (Settings & security; with the Workspaces view on, the pane style,
 * Focus and Notifications; Sign out). Hidden, the rail (SidebarRail) takes
 * its place on every page. Below md neither is displayed, so their account
 * menu is never a second visible one (the top bar has that one).
 */

import {
  AppWindowIcon,
  HardDrivesIcon,
  HouseIcon,
  LayoutIcon,
  SidebarSimpleIcon,
  TerminalWindowIcon,
  UsersThreeIcon,
  WarningIcon,
} from '@phosphor-icons/react';
import { useLem } from '@/app-context';
import { Eyebrow, LemLogo } from '@/components/brand';
import {
  gb,
  POOL_LABEL,
  RelayBar,
  relayPools,
  resetDay,
  usedUp,
  useRelayUsage,
} from '@/components/RelayUsage';
import { Button } from '@/components/ui/button';
import { useViewPrefs } from '@/components/workspace/tiling/view-prefs';
import { WorkspaceList } from '@/components/workspace/WorkspaceList';
import { LIST_MOUNT } from '@/components/workspace/workspace-list-mount';
import { navigate, WORKSPACES_PATH, type Route } from '@/lib/router';
import { sharedBadge, useSharing, waitingBadge } from '@/lib/share-store';
import { cn } from '@/lib/utils';
import { AccountMenu } from './AccountMenu';
import { NavLink, NewCount, RailLink, WorkspaceCount } from './nav';

/** The sidebar collapsed to its rail, or the rail expanded to the sidebar:
 * one preference of this device's (view-prefs.ts), on every page. */
function SidebarToggle({ show }: { show: boolean }) {
  const [, set] = useViewPrefs();
  const label = show ? 'Show sidebar' : 'Hide sidebar';
  return (
    <Button
      size="icon-sm"
      variant="ghost"
      aria-label={label}
      title={label}
      aria-expanded={show ? false : true}
      onClick={() => set({ sidebar: show })}
    >
      <SidebarSimpleIcon aria-hidden="true" />
    </Button>
  );
}

/** Where the main navigation's links go, and which is current. */
function useNav(route: Route) {
  const lem = useLem();
  const snap = useSharing();
  const panes = lem.session.panes === true;
  return {
    snap,
    sharing: snap.state === 'on',
    list: panes && LIST_MOUNT === 'sidebar',
    machines: route.name === 'machines' || route.name === 'machine' || route.name === 'enroll',
    workspacesPath: panes ? WORKSPACES_PATH : '/workspace',
    workspacesLabel: panes ? 'Workspaces' : 'Workspace',
  };
}

/**
 * The sidebar collapsed (md and up, on every page): a rail of the main
 * navigation's icons, each with its name as a tooltip and to a screen
 * reader, the current one marked, a count small at its corner; Show sidebar
 * at the top, the account menu as the avatar at the bottom.
 */
export function SidebarRail({
  route,
  workspaces,
  className,
}: {
  route: Route;
  workspaces: number;
  className?: string;
}) {
  const n = useNav(route);
  return (
    <aside
      className={cn(
        'flex w-12 shrink-0 flex-col items-center gap-2 border-r border-border bg-subtle/60 pt-[calc(env(safe-area-inset-top)+0.75rem)] pb-3',
        className,
      )}
      data-testid="sidebar-rail"
    >
      <SidebarToggle show />
      <nav
        className="flex min-h-0 flex-1 flex-col items-center gap-1 self-stretch overflow-y-auto pt-2"
        aria-label="Main"
      >
        <RailLink path="/" current={route.name === 'home'} icon={HouseIcon} label="Home">
          {n.sharing ? <NewCount n={waitingBadge(n.snap)} what="waiting for you" /> : undefined}
        </RailLink>
        <RailLink path="/apps" current={route.name === 'apps'} icon={AppWindowIcon} label="Apps" />
        <RailLink
          path="/terminals"
          current={route.name === 'terminals'}
          icon={TerminalWindowIcon}
          label="Terminals"
        />
        <RailLink
          path={n.workspacesPath}
          current={route.name === 'workspace'}
          icon={LayoutIcon}
          label={n.workspacesLabel}
        >
          {workspaces > 0 ? <WorkspaceCount n={workspaces} /> : undefined}
        </RailLink>
        {n.sharing && (
          <RailLink
            path="/shared"
            current={route.name === 'shared'}
            icon={UsersThreeIcon}
            label="Shared with me"
          >
            <NewCount n={sharedBadge(n.snap)} what="new" />
          </RailLink>
        )}
        <RailLink path="/machines" current={n.machines} icon={HardDrivesIcon} label="Machines" />
      </nav>
      <AccountMenu compact view={n.list} />
    </aside>
  );
}

/** Relay usage, a bar per pool (your machines, shared with you: ADR-0015
 * §8.4); nothing when the deployment sets no allowance or it cannot be
 * read (ADR-0006 Appendix C). A pool used up: a warning, and until when
 * its connections are direct only. */
function RelayMeter() {
  const u = useRelayUsage();
  if (u === null) return null;
  const pools = relayPools(u);
  return (
    <div className="flex flex-col gap-2 px-2.5" data-testid="relay-meter">
      <span className="text-xs text-muted-foreground">Relay usage</span>
      {pools.map(([pool, p]) => {
        const exhausted = usedUp(p);
        return (
          <div key={pool} className="flex flex-col gap-1" data-testid={`relay-meter-${pool}`}>
            <div className="flex items-center justify-between gap-2 text-xs">
              <span
                className={cn(
                  'flex items-center gap-1.5',
                  exhausted ? 'font-medium text-amber-800' : 'text-secondary-foreground',
                )}
              >
                {exhausted && <WarningIcon className="size-3.5" aria-hidden="true" />}
                {POOL_LABEL[pool]}
              </span>
              <span className="tabular-nums text-secondary-foreground">
                {gb(p.used)} / {gb(p.allowance)} GB
              </span>
            </div>
            <RelayBar pool={pool} usage={p} />
            {exhausted && (
              <p className="text-xs text-muted-foreground">
                Used up: direct only until {resetDay(u.resets_at)}.
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function Sidebar({
  route,
  workspaces,
  className,
}: {
  route: Route;
  workspaces: number;
  className?: string;
}) {
  const lem = useLem();
  const machines = route.name === 'machines' || route.name === 'machine' || route.name === 'enroll';
  const snap = useSharing();
  const sharing = snap.state === 'on';
  // LEM_PANES on: the view is Workspaces, and its list is here (ADR-0015 §3.5).
  const panes = lem.session.panes === true;
  const list = panes && LIST_MOUNT === 'sidebar';
  return (
    <aside
      className={cn(
        'flex w-60 shrink-0 flex-col border-r border-border bg-subtle/60 pt-[env(safe-area-inset-top)]',
        className,
      )}
    >
      <div className="flex h-14 shrink-0 items-center justify-between pr-3 pl-5">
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
        <SidebarToggle show={false} />
      </div>
      <nav
        className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto overscroll-contain px-3 py-2"
        aria-label="Main"
      >
        <NavLink variant="side" path="/" current={route.name === 'home'} icon={HouseIcon}>
          Home
          {sharing && <NewCount n={waitingBadge(snap)} what="waiting for you" className="ml-auto" />}
        </NavLink>
        <NavLink variant="side" path="/apps" current={route.name === 'apps'} icon={AppWindowIcon}>
          Apps
        </NavLink>
        <NavLink
          variant="side"
          path="/terminals"
          current={route.name === 'terminals'}
          icon={TerminalWindowIcon}
        >
          Terminals
        </NavLink>
        <NavLink
          variant="side"
          path={panes ? WORKSPACES_PATH : '/workspace'}
          current={route.name === 'workspace'}
          icon={LayoutIcon}
        >
          {panes ? 'Workspaces' : 'Workspace'}
          <WorkspaceCount n={workspaces} className="ml-auto" />
        </NavLink>
        {list && <WorkspaceList mount="sidebar" className="pl-4" />}
        {sharing && (
          <NavLink variant="side" path="/shared" current={route.name === 'shared'} icon={UsersThreeIcon}>
            Shared with me
            <NewCount n={sharedBadge(snap)} what="new" className="ml-auto" />
          </NavLink>
        )}
        <Eyebrow className="px-2.5 pt-5 pb-1.5">Infrastructure</Eyebrow>
        <NavLink variant="side" path="/machines" current={machines} icon={HardDrivesIcon}>
          Machines
        </NavLink>
      </nav>
      <div className="flex shrink-0 flex-col gap-3 border-t border-border px-3 pt-4 pb-3">
        <RelayMeter />
        <AccountMenu view={list} className="min-w-0" />
      </div>
    </aside>
  );
}
