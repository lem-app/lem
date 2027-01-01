// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import {
  AppWindowIcon,
  CheckIcon,
  HardDrivesIcon,
  HouseIcon,
  LayoutIcon,
  PlusIcon,
  SidebarSimpleIcon,
  TerminalWindowIcon,
  UsersThreeIcon,
  WarningIcon,
} from '@phosphor-icons/react';
import { useSyncExternalStore } from 'react';
import { Eyebrow, LemLogo } from '@lem/design-system/react/brand';
import { Button } from '@lem/design-system/react/button';
import { cn } from '@lem/design-system/react/cn';
import { MenuButton } from '@lem/design-system/react/menu';
import { useLem } from '@/app-context';
import {
  gb,
  POOL_LABEL,
  RelayBar,
  relayPools,
  resetDay,
  usedUp,
  useRelayUsage,
} from '@/components/RelayUsage';
import { SidebarSessions } from '@/components/SessionList';
import { SUSPENDED_TEXT } from '@/components/workspace/conn';
import { useViewPrefs } from '@/components/workspace/tiling/view-prefs';
import { hasSuspended, WorkspaceList, workspaceLabel } from '@/components/workspace/WorkspaceList';
import { LIST_MOUNT } from '@/components/workspace/workspace-list-mount';
import { navigate, WORKSPACES_PATH, type Route } from '@/lib/router';
import { MAX_WORKSPACES } from '@/runtime/layout/model';
import { sharedBadge, useSharing } from '@/lib/share-store';
import { AccountMenu } from './AccountMenu';
import { NavLink, NewCount, RailLink, WorkspaceCount } from './nav';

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

// With more than one workspace, the rail's Workspaces asks which: the rail has no room for the list.
function RailWorkspaces({ current, count }: { current: boolean; count: number }) {
  const { workspace } = useLem();
  const view = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot);
  const t = view.tiles;
  const tabs = view.tabs;
  if (t === null || t.workspaces.length < 2)
    return (
      <RailLink path={WORKSPACES_PATH} current={current} icon={LayoutIcon} label="Workspaces">
        {count > 0 ? <WorkspaceCount n={count} /> : undefined}
      </RailLink>
    );
  return (
    <MenuButton
      size="icon"
      variant="ghost"
      align="start"
      wrapClassName="shrink-0"
      className={cn(
        'relative size-9 rounded-lg text-secondary-foreground hover:bg-muted hover:text-foreground',
        current &&
          'bg-muted text-foreground before:absolute before:inset-y-2 before:-left-1.5 before:w-0.5 before:rounded-full before:bg-brand',
      )}
      title="Workspaces"
      aria-current={current ? 'page' : undefined}
      menuLabel="Workspaces"
      items={[
        ...t.workspaces.map((w) => ({
          label: hasSuspended(w, tabs, t.live)
            ? `${workspaceLabel(w, tabs)} · ${SUSPENDED_TEXT.title}`
            : workspaceLabel(w, tabs),
          icon:
            current && w.id === t.current?.id ? (
              <CheckIcon aria-hidden="true" />
            ) : (
              <span className="size-3.5" />
            ),
          onSelect: () => {
            workspace.switchTo(w.id);
            navigate(WORKSPACES_PATH);
          },
        })),
        {
          label: 'New workspace',
          icon: <PlusIcon aria-hidden="true" />,
          disabled: t.workspaces.length >= MAX_WORKSPACES,
          onSelect: () => {
            if (workspace.newWorkspace() === null) navigate(WORKSPACES_PATH);
          },
        },
      ]}
      data-testid="rail-workspaces"
    >
      <LayoutIcon className="size-4 shrink-0" aria-hidden="true" />
      <span className="sr-only">Workspaces</span>{' '}
      <span className="pointer-events-none absolute -top-1 -right-1 [&>span]:px-1 [&>span]:text-[10px] [&>span]:leading-3.5">
        <WorkspaceCount n={count} />
      </span>
    </MenuButton>
  );
}

function useNav(route: Route) {
  const snap = useSharing();
  return {
    snap,
    sharing: snap.state === 'on',
    list: LIST_MOUNT === 'sidebar',
    machines: route.name === 'machines' || route.name === 'machine' || route.name === 'add',
  };
}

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
        <RailLink path="/" current={route.name === 'home'} icon={HouseIcon} label="Home" />
        <RailLink path="/apps" current={route.name === 'apps'} icon={AppWindowIcon} label="Apps" />
        <RailLink
          path="/terminals"
          current={route.name === 'terminals'}
          icon={TerminalWindowIcon}
          label="Terminals"
        />
        <RailWorkspaces current={route.name === 'workspace'} count={workspaces} />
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
              <span className="shrink-0 tabular-nums text-secondary-foreground">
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
  const machines = route.name === 'machines' || route.name === 'machine' || route.name === 'add';
  const snap = useSharing();
  const sharing = snap.state === 'on';
  const list = LIST_MOUNT === 'sidebar';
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
        <NavLink variant="side" path={WORKSPACES_PATH} current={route.name === 'workspace'} icon={LayoutIcon}>
          Workspaces
          <WorkspaceCount n={workspaces} className="ml-auto" />
        </NavLink>
        {list && <WorkspaceList mount="sidebar" className="pl-4" />}
        {sharing && (
          <NavLink variant="side" path="/shared" current={route.name === 'shared'} icon={UsersThreeIcon}>
            Shared with me
            <NewCount n={sharedBadge(snap)} what="new" className="ml-auto" />
          </NavLink>
        )}
        <SidebarSessions />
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
