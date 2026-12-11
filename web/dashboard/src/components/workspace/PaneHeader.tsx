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
 * A pane's header in the tiling (ADR-0015 §8.1, §5.4), the empty pane, and
 * the chrome around the panes on a phone and with the sidebar hidden.
 *
 * The header is one line above the pane: the kind's icon, the name and the
 * machine (always, in every style), the connection, then Split right, Split
 * down and Zoom; everything else in More. It is a group named "Terminal:
 * shell on nas", its title a button that gives the pane the keys (Enter), and
 * the handle that moves the pane (a press and a drag on it: Tiling.tsx). A
 * terminal's pane has its signals after the connection (TabSignals.tsx): the
 * program's state and the attention dot, then, on the user's own machines
 * only, the program's title, last and giving way first. A share's pane has
 * its second line (SharedLine) under it; the header's height is measured, so
 * the body starts below whatever it holds.
 */

import {
  AppWindowIcon,
  ArrowsInSimpleIcon,
  ArrowsOutSimpleIcon,
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  BrowsersIcon,
  CheckIcon,
  CornersInIcon,
  CornersOutIcon,
  DotsThreeIcon,
  EqualsIcon,
  GearSixIcon,
  HardDrivesIcon,
  HouseIcon,
  ListIcon,
  MagnifyingGlassIcon,
  PlusIcon,
  SidebarSimpleIcon,
  SignOutIcon,
  SquareSplitHorizontalIcon,
  SquareSplitVerticalIcon,
  SquaresFourIcon,
  TerminalIcon,
  TerminalWindowIcon,
  UsersThreeIcon,
  XIcon,
} from '@phosphor-icons/react';
import {
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { InventoryItem, MachineSummary } from '@/api/types';
import { useLem } from '@/app-context';
import { Dot } from '@/components/brand';
import { useDialogs } from '@/components/dialogs/controller';
import { SharedLine } from '@/components/sharing/Presence';
import { SafariLine } from '@/components/own-tab/OwnTab';
import { Button } from '@/components/ui/button';
import { MenuButton, menusSettled, type MenuItem } from '@/components/ui/menu';
import { navigate, WORKSPACES_PATH } from '@/lib/router';
import { cn } from '@/lib/utils';
import { leaves } from '@/runtime/layout/model';
import { keyOf, type Side } from '@/runtime/layout/ops';
import { WorkspaceFull, type Tab, type Tiles } from '@/runtime/workspace';
import { chipTone, connecting, statusLabel, tone, useConn, useConnectionOpen } from './conn';
import { usePaneMenu, type BesideAction } from './Panes';
import { emptyText, useOpenIds, useResourceGroups } from './ResourceList';
import { NotifyToggle } from './NotifyToggle';
import { kindIcon } from './TabStrip';
import {
  AttentionDot,
  NEEDS_YOU,
  TabMarks,
  TabTitle,
  titleDescription,
  useAttention,
  useShownSignals,
} from './TabSignals';
import { captureMarks, startsGesture } from './tiling/drag';
import { useViewPrefs } from './tiling/view-prefs';
import { WorkspaceList, workspaceLabel } from './WorkspaceList';

/** How a pane's header and frame are drawn among the panes shown. */
export type PaneTone = 'active' | 'dim' | 'plain';

/** What a header does to its pane (Tiling.tsx gives them). */
export interface PaneActions {
  /** Split to `side` is allowed (8 leaves, one empty pane: §4.8; and the
   * box still fits the tree, the fit rule). */
  canSplit: (side: Side) => boolean;
  split: (side: Side) => void;
  zoomed: boolean;
  /** Null where there is nothing to zoom (one pane). */
  zoom: (() => void) | null;
  close: () => void;
  /** Even sizes, where the pane is in a split. */
  even: (() => void) | null;
  /** Move left, right, up, down, where each can. */
  nudge: Partial<Record<Side, () => void>>;
  /** Move to another workspace, by label; and to a new one. */
  moveTo: { label: string; run: () => void }[];
  moveNew: (() => void) | null;
  full: (() => void) | null;
  beside: BesideAction | null;
}

/** Whether a press on `target` is the handle's (not one of its buttons). */
export const onHandle = (target: EventTarget | null): boolean =>
  target instanceof Element && target.closest('[data-no-drag]') === null;

function ConnChip({ tab, small }: { tab: Tab; small: boolean }) {
  const s = useConn(tab);
  const open = useConnectionOpen(tab);
  if (s.status === 'elsewhere') return null;
  const t = tone(s);
  return (
    <button
      type="button"
      data-no-drag=""
      aria-label={`Connection: ${tab.label}`}
      title={s.detail !== '' ? `${statusLabel(s)}. ${s.detail}` : statusLabel(s)}
      className={cn(
        'inline-flex min-w-0 shrink-[8] items-center gap-1.5 whitespace-nowrap rounded-full font-medium transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        small ? 'px-1 py-0.5' : cn('border px-2 py-0.5', chipTone[t]),
      )}
      onPointerDown={open.onPointerDown}
      onClick={open.onClick}
    >
      <Dot tone={t} pulse={connecting(s)} />
      <span className={cn('truncate', small && 'sr-only')}>{statusLabel(s)}</span>
    </button>
  );
}

/** A pane's name (the button that gives its frame the keys, on Enter; a
 * notification's click puts the keys on it: data-tab-select, notify.ts),
 * its connection, and its terminal's signals: the state and the dot, then
 * the program's title, last, in the room left over (TabSignals.tsx). */
function PaneName({
  tab,
  small,
  compact,
  dim,
  onEnter,
}: {
  tab: Tab;
  small: boolean;
  compact: boolean;
  /** Another pane has the keys: the name in the muted ink. */
  dim: boolean;
  onEnter: () => void;
}) {
  const sig = useShownSignals(tab, useConn(tab));
  return (
    <>
      <button
        type="button"
        className="flex min-w-0 shrink items-center gap-1.5 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={`${tab.label} on ${tab.machineAlias}`}
        aria-description={titleDescription(sig.title)}
        // A press is the handle's (a click or a drag: Tiling.tsx); Enter clicks.
        onClick={(e) => {
          if (e.detail === 0) onEnter();
        }}
        data-testid="pane-name"
        data-tab-select={tab.id}
      >
        <PaneIcon tab={tab} />
        <span className="truncate">
          <span className={cn(!dim && 'font-medium')}>{tab.label}</span>
          <span className="text-muted-foreground"> on {tab.machineAlias}</span>
        </span>
      </button>
      <ConnChip tab={tab} small={small} />
      <TabMarks signals={sig} />
      <TabTitle title={sig.title} className={cn(compact && 'text-[11px]')} />
    </>
  );
}

function PaneIcon({ tab }: { tab: Tab | null }) {
  const Icon = tab === null ? PlusIcon : tab.guest !== undefined ? UsersThreeIcon : kindIcon(tab);
  return <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
}

/** The pane's connection state for the tests (as the tab strip's tab had it). */
function StatusMark({ tab }: { tab: Tab }) {
  const s = useConn(tab);
  return <span hidden data-testid={`tab-${tab.ref.id}`} data-status={s.status} />;
}

function Tiny({
  label,
  icon: I,
  run,
  disabled = false,
  words,
}: {
  label: string;
  icon: typeof XIcon;
  run: () => void;
  disabled?: boolean;
  /** Comfortable and wide: the label shown beside the icon. */
  words: boolean;
}) {
  return (
    <Button
      size="xs"
      variant="ghost"
      className={cn(words ? 'h-6 px-1.5' : 'size-6 p-0')}
      aria-label={label}
      title={label}
      disabled={disabled}
      aria-disabled={disabled || undefined}
      onClick={run}
    >
      <I aria-hidden="true" />
      {words && label}
    </Button>
  );
}

/** The pane's More: everything but Split and Zoom (§8.1's list). */
function moreItems(tab: Tab | null, a: PaneActions, resource: MenuItem[], ownTab: MenuItem[]): MenuItem[] {
  const nudges: [Side, string, typeof XIcon][] = [
    ['left', 'Move left', ArrowLeftIcon],
    ['right', 'Move right', ArrowRightIcon],
    ['top', 'Move up', ArrowUpIcon],
    ['bottom', 'Move down', ArrowDownIcon],
  ];
  return [
    ...(a.beside === null || a.beside.disabled
      ? []
      : [
          {
            label: a.beside.label,
            icon:
              tab?.ref.kind === 'app' ? (
                <BrowsersIcon aria-hidden="true" />
              ) : (
                <TerminalIcon aria-hidden="true" />
              ),
            onSelect: a.beside.run,
          },
        ]),
    ...ownTab,
    ...(a.full === null
      ? []
      : [{ label: 'Full screen', icon: <CornersOutIcon aria-hidden="true" />, onSelect: a.full }]),
    ...resource,
    ...(a.even === null
      ? []
      : [{ label: 'Even sizes', icon: <EqualsIcon aria-hidden="true" />, onSelect: a.even }]),
    ...nudges.flatMap(([side, label, I]) => {
      const run = a.nudge[side];
      return run === undefined ? [] : [{ label, icon: <I aria-hidden="true" />, onSelect: run }];
    }),
    ...a.moveTo.map((m) => ({
      label: `Move to ${m.label}`,
      icon: <SquaresFourIcon aria-hidden="true" />,
      onSelect: m.run,
    })),
    ...(a.moveNew === null
      ? []
      : [{ label: 'Move to new workspace', icon: <PlusIcon aria-hidden="true" />, onSelect: a.moveNew }]),
    { label: 'Close pane', icon: <XIcon aria-hidden="true" />, onSelect: a.close },
  ];
}

/** The resource's part of More (usePaneMenu), as a hook needs a tab. */
function TabMenu({ tab, a, label, small }: { tab: Tab; a: PaneActions; label: string; small: boolean }) {
  const { more, ownTab } = usePaneMenu(tab);
  const own: MenuItem[] =
    ownTab === null || ownTab.disabled
      ? []
      : [{ label: ownTab.name, icon: ownTab.icon, onSelect: ownTab.run }];
  return (
    <MenuButton
      size="xs"
      variant="ghost"
      className={cn(small ? 'size-6 p-0' : 'h-6 px-1.5')}
      aria-label={`More: ${label}`}
      title="More"
      menuLabel={`More: ${label}`}
      items={moreItems(tab, a, more, own)}
    >
      <DotsThreeIcon aria-hidden="true" />
    </MenuButton>
  );
}

/** A tab's lines under its header: a share's (SharedLine) and Safari's own-tab line. */
function TabLines({ tab, shown }: { tab: Tab; shown: boolean }) {
  const { moved } = usePaneMenu(tab);
  return (
    <>
      <SharedLine tab={tab} shown={shown} />
      <SafariLine machineId={tab.machineId} resource={tab.ref} moved={moved} />
    </>
  );
}

export function PaneHeader({
  tab,
  a,
  style,
  compact,
  narrow,
  keyed,
  tone,
  tried,
  shown,
  width,
  onPress,
  onEnter,
  onHeight,
  exitFocus,
  inert = false,
}: {
  /** Null: the empty pane. */
  tab: Tab | null;
  a: PaneActions;
  style: CSSProperties;
  compact: boolean;
  narrow: boolean;
  keyed: boolean;
  /** How it is drawn among the panes shown: 'active' the one with the keys,
   * 'dim' another while one has them, 'plain' alone or none has them. */
  tone: PaneTone;
  tried: boolean;
  shown: boolean;
  /** The pane's width (px): what the buttons show. */
  width: number;
  /** A press on the handle (not a button). */
  onPress: (e: ReactPointerEvent<HTMLDivElement>) => void;
  /** Enter on the title: the pane's frame gets the keys. */
  onEnter: () => void;
  onHeight: (h: number) => void;
  /** Focus: the button that ends it, in the top-right pane's header. */
  exitFocus: (() => void) | null;
  /** Takes no pointer (the settle, §5.2): neither the header nor its buttons. */
  inert?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    onHeight(el.offsetHeight);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => onHeight(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
    // onHeight is the parent's, new each render: the element is what matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const name = tab === null ? 'Empty pane' : tab.label;
  const group =
    tab === null
      ? 'Empty pane'
      : `${tab.ref.kind === 'terminal' ? 'Terminal' : 'App'}: ${tab.label} on ${tab.machineAlias}${
          tab.guest !== undefined ? ", someone else's" : ''
        }`;
  const words = !compact && !narrow && width >= 760;
  const small = compact || narrow || width < 420;
  const tight = !narrow && width < 300;
  return (
    <div
      ref={ref}
      role="group"
      aria-label={group}
      className={cn(
        'absolute z-10 flex touch-none select-none flex-col overflow-hidden',
        compact ? 'text-[11px]' : 'rounded-t-lg border border-b-0 text-xs',
        !compact &&
          (tone === 'active'
            ? 'border-secondary-foreground'
            : tab?.guest !== undefined
              ? 'border-sky-500'
              : 'border-border'),
        // Among panes, the others' headers sit a tone down; compact's always do.
        tone === 'dim' || (compact && tone !== 'active') ? 'bg-subtle' : 'bg-surface',
        tone === 'dim' ? 'text-muted-foreground' : 'text-foreground',
        tried && 'ring-2 ring-amber-500 ring-inset',
        !narrow && 'cursor-grab active:cursor-grabbing',
        inert && 'pointer-events-none',
      )}
      style={style}
      data-inert={inert ? 'true' : undefined}
      onPointerDown={(e) => {
        if (!startsGesture(e) || !onHandle(e.target)) return;
        // The keys stay where they are; no text is selected.
        e.preventDefault();
        onPress(e);
      }}
      {...captureMarks}
      data-testid="pane-head"
      data-pane={tab?.id ?? ''}
      data-keys={keyed ? 'true' : undefined}
      data-tone={tone}
      data-tried={tried ? 'true' : undefined}
    >
      <div className={cn('flex min-w-0 items-center gap-1.5', compact ? 'h-6 px-1.5' : 'h-8 px-2')}>
        {keyed && <span className="sr-only">Has the keyboard.</span>}
        {tab !== null ? (
          <PaneName tab={tab} small={small} compact={compact} dim={tone === 'dim'} onEnter={onEnter} />
        ) : (
          <button
            type="button"
            className="flex min-w-0 shrink items-center gap-1.5 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-label="Empty pane"
            // A press is the handle's (a click or a drag: Tiling.tsx); Enter clicks.
            onClick={(e) => {
              if (e.detail === 0) onEnter();
            }}
            data-testid="pane-name"
          >
            <PaneIcon tab={null} />
            <span className="truncate">
              <span className={cn(tone !== 'dim' && 'font-medium')}>{name}</span>
            </span>
          </button>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-0.5" data-no-drag="">
          {!narrow && !tight && (
            <>
              <Tiny
                label="Split right"
                icon={SquareSplitHorizontalIcon}
                run={() => a.split('right')}
                disabled={!a.canSplit('right')}
                words={words}
              />
              <Tiny
                label="Split down"
                icon={SquareSplitVerticalIcon}
                run={() => a.split('bottom')}
                disabled={!a.canSplit('bottom')}
                words={words}
              />
              {a.zoom !== null && (
                <Tiny
                  label={a.zoomed ? 'Unzoom' : 'Zoom'}
                  icon={a.zoomed ? ArrowsInSimpleIcon : ArrowsOutSimpleIcon}
                  run={a.zoom}
                  words={words}
                />
              )}
            </>
          )}
          {tab !== null ? (
            <TabMenu tab={tab} a={a} label={name} small={!words} />
          ) : (
            <MenuButton
              size="xs"
              variant="ghost"
              className={cn(words ? 'h-6 px-1.5' : 'size-6 p-0')}
              aria-label="More: Empty pane"
              title="More"
              menuLabel="More: Empty pane"
              items={moreItems(null, a, [], [])}
            >
              <DotsThreeIcon aria-hidden="true" />
            </MenuButton>
          )}
          {exitFocus !== null && (
            <Tiny label="Exit focus" icon={CornersInIcon} run={exitFocus} words={false} />
          )}
        </span>
      </div>
      {tab !== null && <TabLines tab={tab} shown={shown} />}
      {tab !== null && <StatusMark tab={tab} />}
    </div>
  );
}

/** Opens `item` here: its pane if it has one, else this empty pane. */
function useOpenHere(): (machine: MachineSummary, item: InventoryItem) => void {
  const { workspace } = useLem();
  return (machine, item) => {
    workspace.open(machine.machine_id, machine.alias, item).catch((e: unknown) => {
      if (e instanceof WorkspaceFull || (e instanceof DOMException && e.name === 'AbortError')) return;
      throw e;
    });
  };
}

/**
 * The empty pane (§3.3): a search field over one flat list of the user's
 * terminals and apps, then New terminal. A click opens one here; a drag
 * takes it onto another pane's edge (Tiling.tsx, onDrag).
 */
export function EmptyPane({
  style,
  compact,
  onDrag,
}: {
  style: CSSProperties;
  compact: boolean;
  onDrag: (e: ReactPointerEvent<HTMLElement>, machine: MachineSummary, item: InventoryItem) => void;
}) {
  const dialogs = useDialogs();
  const openIds = useOpenIds();
  const open = useOpenHere();
  const [query, setQuery] = useState('');
  const listing = useResourceGroups(query);
  const flat = listing.groups.flatMap((g) => g.items.map((item) => ({ machine: g.machine, item })));
  return (
    <div
      className={cn(
        'absolute flex flex-col items-center overflow-y-auto bg-surface p-4',
        // One card with its header: the same border, a hairline between.
        !compact && 'rounded-b-lg border border-border',
      )}
      style={style}
      data-testid="empty-pane"
    >
      <div className="flex w-full max-w-md flex-col gap-2">
        <label className="flex h-9 items-center gap-2 rounded-lg border border-input bg-surface px-3 text-sm focus-within:ring-2 focus-within:ring-ring">
          <MagnifyingGlassIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="sr-only">Open a terminal or app here</span>
          <input
            className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground"
            placeholder="Open a terminal or app here"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <ul className="flex flex-col" aria-label="Terminals and apps">
          {flat.length === 0 && (
            <li className="px-2 py-1.5 text-sm text-muted-foreground">
              {listing.loading ? 'Loading…' : emptyText(listing, query)}
            </li>
          )}
          {flat.map(({ machine, item }) => {
            const I = item.ref.kind === 'terminal' ? TerminalWindowIcon : AppWindowIcon;
            return (
              <li key={item.ref.id}>
                <button
                  type="button"
                  className="flex w-full touch-none items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onPointerDown={(e) => {
                    if (e.button !== 0) return;
                    onDrag(e, machine, item);
                  }}
                  onClick={(e) => {
                    // A press is the drag's (Tiling.tsx opens on a click); Enter clicks.
                    if (e.detail === 0) open(machine, item);
                  }}
                  data-resource={item.ref.id}
                >
                  <I className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                  {openIds.has(item.ref.id) && (
                    <span className="font-mono text-[10px] uppercase tracking-wide text-muted-foreground">
                      open
                    </span>
                  )}
                  <span className="shrink-0 text-xs text-muted-foreground">{machine.alias}</span>
                </button>
              </li>
            );
          })}
          <li>
            <button
              type="button"
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => dialogs.open({ kind: 'terminal' })}
            >
              <PlusIcon className="size-4 text-muted-foreground" aria-hidden="true" />
              New terminal
            </button>
          </li>
        </ul>
      </div>
    </div>
  );
}

/** The view's style and the sidebar: a menu (the sidebar's foot, the strip). */
export function ViewMenu({ iconOnly = false }: { iconOnly?: boolean }) {
  const [prefs, set] = useViewPrefs();
  const mark = (on: boolean) => (on ? <CheckIcon aria-hidden="true" /> : <span className="size-4" />);
  return (
    <MenuButton
      size={iconOnly ? 'icon-sm' : 'xs'}
      variant="ghost"
      className={cn(!iconOnly && 'justify-start px-2')}
      aria-label="View"
      title="View"
      menuLabel="View"
      items={[
        {
          label: 'Comfortable',
          icon: mark(prefs.style === 'comfortable'),
          onSelect: () => set({ style: 'comfortable' }),
        },
        {
          label: 'Compact',
          icon: mark(prefs.style === 'compact'),
          onSelect: () => set({ style: 'compact' }),
        },
        { label: 'Focus', icon: mark(prefs.focus), onSelect: () => set({ focus: !prefs.focus }) },
        {
          label: prefs.sidebar ? 'Hide sidebar' : 'Show sidebar',
          icon: <SidebarSimpleIcon aria-hidden="true" />,
          onSelect: () => set({ sidebar: !prefs.sidebar }),
        },
      ]}
    >
      <SidebarSimpleIcon aria-hidden="true" />
      {!iconOnly && 'View'}
    </MenuButton>
  );
}

/** The sidebar hidden: a narrow strip of numbered workspaces that still take
 * a dropped pane, Show sidebar and the view's menu. */
export function EdgeBar({ className }: { className?: string }) {
  const [, set] = useViewPrefs();
  return (
    <aside
      className={cn(
        'flex w-12 shrink-0 flex-col items-center gap-2 border-r border-border bg-subtle/60 pt-[calc(env(safe-area-inset-top)+0.5rem)] pb-2',
        className,
      )}
      aria-label="Workspaces"
      data-testid="edge-bar"
    >
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label="Show sidebar"
        title="Show sidebar"
        onClick={() => set({ sidebar: true })}
      >
        <SidebarSimpleIcon aria-hidden="true" />
      </Button>
      <WorkspaceList mount="strip" className="min-h-0 flex-1 overflow-y-auto" />
      <NotifyToggle ghost />
      <ViewMenu iconOnly />
    </aside>
  );
}

const NAV: { label: string; path: string; icon: typeof XIcon }[] = [
  { label: 'Home', path: '/', icon: HouseIcon },
  { label: 'Apps', path: '/apps', icon: AppWindowIcon },
  { label: 'Terminals', path: '/terminals', icon: TerminalWindowIcon },
  { label: 'Machines', path: '/machines', icon: HardDrivesIcon },
  { label: 'Settings & security', path: '/settings', icon: GearSixIcon },
];

/**
 * A phone (§4.7, §7.4): the navigation and the workspace as menus ("Workspace:
 * label"), and under them a chip per pane of the current workspace, the one
 * shown marked, one not shown whose terminal needs the user with the
 * attention dot. One pane shows at a time; nothing here edits the tree.
 */
export function PhoneBar({
  tiles,
  menus = true,
  settling = false,
}: {
  tiles: Tiles;
  menus?: boolean;
  /** The layout's settle (§5.2): the chips take no tap. */
  settling?: boolean;
}) {
  const lem = useLem();
  const { workspace } = lem;
  const tabs = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot.tabs);
  const label = workspaceLabel(tiles.current, tabs);
  const keys = leaves(tiles.current.root).map(keyOf);
  // A pane not shown whose terminal needs the user: the dot on its chip.
  const attention = useAttention(keys.map((k) => tabs.filter((x) => x.id === k)));
  return (
    <div className="flex min-w-0 flex-col gap-1.5 pb-1.5" data-testid="phone-bar">
      {menus && (
        <div className="flex min-w-0 items-center gap-1.5">
          <MenuButton
            size="icon-sm"
            variant="ghost"
            aria-label="Navigation"
            menuLabel="Navigation"
            items={[
              ...NAV.map((n) => ({
                label: n.label,
                icon: <n.icon aria-hidden="true" />,
                onSelect: () => navigate(n.path),
              })),
              { label: 'Sign out', icon: <SignOutIcon aria-hidden="true" />, onSelect: lem.signOut },
            ]}
          >
            <ListIcon aria-hidden="true" />
          </MenuButton>
          <MenuButton
            size="sm"
            variant="outline"
            className="min-w-0 flex-1 justify-start"
            aria-label={`Workspace: ${label}`}
            menuLabel="Workspaces"
            items={[
              ...tiles.workspaces.map((w) => ({
                label: workspaceLabel(w, tabs),
                icon:
                  w.id === tiles.current.id ? <CheckIcon aria-hidden="true" /> : <span className="size-4" />,
                onSelect: () => {
                  workspace.switchTo(w.id);
                  navigate(WORKSPACES_PATH);
                },
              })),
              {
                label: 'New workspace',
                icon: <PlusIcon aria-hidden="true" />,
                onSelect: () => void workspace.newWorkspace(),
              },
            ]}
          >
            <SquaresFourIcon aria-hidden="true" />
            <span className="truncate">Workspace: {label}</span>
          </MenuButton>
        </div>
      )}
      {keys.length > 1 && (
        <div className="flex min-w-0 gap-1 overflow-x-auto" role="group" aria-label="Panes">
          {keys.map((k, i) => {
            const t = tabs.find((x) => x.id === k);
            const on = k === tiles.selected;
            const needs = !on && attention[i] === true;
            return (
              <button
                key={k || 'empty'}
                type="button"
                aria-pressed={on}
                className={cn(
                  'flex h-8 max-w-[45%] shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs',
                  on
                    ? 'border-secondary-foreground bg-surface font-medium text-foreground'
                    : 'border-border text-muted-foreground',
                )}
                onClick={() => {
                  // A tap within a menu's settle or the layout's (§5.2): a
                  // double tap's second on a menu item over the chips, or a
                  // chip a change just moved here. It would give a frame the keys.
                  const chipLive = !settling && menusSettled();
                  if (!chipLive) return;
                  if (t === undefined) workspace.select('');
                  else workspace.show(t.id);
                }}
                data-testid="pane-chip"
              >
                <span className="truncate">{t?.label ?? 'Empty pane'}</span>
                {needs && (
                  <>
                    <AttentionDot />
                    <span className="sr-only">{NEEDS_YOU}</span>
                  </>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
