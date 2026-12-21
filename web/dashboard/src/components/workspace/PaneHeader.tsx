// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import {
  AppWindowIcon,
  ArrowsInSimpleIcon,
  ArrowsOutCardinalIcon,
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
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { AgentBar, AgentLayout, InventoryItem, MachineSummary, ShareItem } from '@/api/types';
import { useLem } from '@/app-context';
import { Dot } from '@/components/brand';
import { useDialogs } from '@/components/dialogs/controller';
import { GuestMarker, SharedLine } from '@/components/sharing/Presence';
import { canOpenShared, openShared } from '@/components/sharing/SharedPage';
import { useMachineName } from '@/components/dialogs/LinkMachineDialog';
import { matches } from '@/components/dialogs/SearchDialog';
import { SafariLine } from '@/components/own-tab/OwnTab';
import { AccountMenu } from '@/components/shell/AccountMenu';
import { Button } from '@/components/ui/button';
import { fieldText } from '@/components/ui/card';
import { MenuButton, menusSettled, type MenuItem, type Submenu } from '@/components/ui/menu';
import { navigate, WORKSPACES_PATH } from '@/lib/router';
import { useSharing } from '@/lib/share-store';
import { isAppShare, ownersMachine, plain, resourceName } from '@/lib/sharing';
import { cn } from '@/lib/utils';
import { leaves } from '@/runtime/layout/model';
import { keyOf, type Side } from '@/runtime/layout/ops';
import { WorkspaceFull, type Tab, type Tiles } from '@/runtime/workspace';
import {
  SUSPENDED_TEXT,
  chipTone,
  connecting,
  statusLabel,
  tone,
  unresponsive,
  useConn,
  useConnectionOpen,
} from './conn';
import { kindIcon, usePaneMenu, type BesideAction } from './Panes';
import { emptyText, useOpenIds, useResourceGroups } from './ResourceList';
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
import { hasSuspended, workspaceLabel } from './WorkspaceList';

export type PaneTone = 'active' | 'dim' | 'plain' | 'selected';

export interface PaneStatus {
  text: string;
  name: string;
  guest: boolean;
  level: 'limited' | 'full';
}

export interface PaneActions {
  canSplit: (side: Side) => boolean;
  split: (side: Side) => void;
  zoomed: boolean;
  zoom: (() => void) | null;
  close: () => void;
  even: (() => void) | null;
  nudge: Partial<Record<Side, () => void>>;
  moveTo: { label: string; run: () => void }[];
  moveNew: (() => void) | null;
  full: (() => void) | null;
  beside: BesideAction | null;
}

export const onHandle = (target: EventTarget | null): boolean =>
  target instanceof Element && target.closest('[data-no-drag]') === null;

function ConnChip({ tab, small, brief }: { tab: Tab; small: boolean; brief: boolean }) {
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
        'inline-flex shrink-[8] items-center gap-1.5 whitespace-nowrap rounded-full font-medium transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        // The dot keeps its place where the name gives way.
        brief ? 'min-w-4' : 'min-w-0',
        small ? 'px-1 py-0.5' : cn('border px-2 py-0.5', chipTone[t]),
      )}
      onPointerDown={open.onPointerDown}
      onClick={open.onClick}
    >
      <Dot tone={t} pulse={connecting(s)} />
      {/* A small header shows the dot alone, but not for this: amber alone would not say what is wrong. */}
      <span className={cn('truncate', small && !unresponsive(s) && 'sr-only')}>{statusLabel(s)}</span>
    </button>
  );
}

function PaneName({
  tab,
  small,
  compact,
  dim,
  brief,
  onEnter,
}: {
  tab: Tab;
  small: boolean;
  compact: boolean;
  dim: boolean;
  brief: boolean;
  onEnter: () => void;
}) {
  const sig = useShownSignals(tab, useConn(tab));
  const { name: machineName } = useMachineName(tab.machineId, tab.machineAlias);
  return (
    <>
      <button
        type="button"
        className="flex min-w-0 shrink items-center gap-1.5 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={`${tab.label} on ${machineName}`}
        aria-description={titleDescription(sig.title)}
        // A press is the handle's (a click or a drag: Tiling.tsx); Enter clicks.
        onClick={(e) => {
          if (e.detail === 0) onEnter();
        }}
        data-testid="pane-name"
        data-tab-select={tab.id}
      >
        <PaneIcon tab={tab} />
        {brief ? (
          <BriefName label={tab.label} />
        ) : (
          <span className="truncate">
            <span className={cn(!dim && 'font-medium')}>{tab.label}</span>
            <span className="text-muted-foreground"> on {machineName}</span>
          </span>
        )}
      </button>
      <ConnChip tab={tab} small={small} brief={brief} />
      {/* Beside the agent's own word for its state the icon would say it twice, in a row with no room. */}
      <TabMarks signals={brief ? { ...sig, state: null } : sig} />
      {!brief && <TabTitle title={sig.title} className={cn(compact && 'text-[11px]')} />}
    </>
  );
}

const BRIEF = 6;

// The name where the bar has little room: at least its first six characters, or none of it. The
// first span, unseen, is as wide as those; where that does not fit, the name is on a second line,
// past the edge of a box one line high.
function BriefName({ label }: { label: string }) {
  const chars = [...label];
  return (
    <span className="flex h-5 min-w-0 flex-wrap overflow-hidden leading-5" aria-hidden="true">
      <span className="h-5 w-0" />
      <span className="grid min-w-min flex-[1_1_0] font-medium" data-testid="pane-brief">
        <span className="invisible h-0 whitespace-nowrap">
          {chars.length > BRIEF ? `${chars.slice(0, BRIEF).join('')}…` : label}
        </span>
        <span className="line-clamp-1 break-all">{label}</span>
      </span>
    </span>
  );
}

const AGENT_WORD: Record<AgentBar['state'], string> = {
  none: '',
  idle: 'Ready',
  busy: 'Working',
  waiting: 'Needs you',
  ended: 'Ended',
  reconnecting: 'Reconnecting',
};
const AGENT_LAYOUT: [AgentLayout, string][] = [
  ['agent', 'Agent'],
  ['terminal', 'Terminal'],
];

const unwatched = () => () => {};

// What the terminal's frame says of its coding agent, on a phone: null everywhere else.
function useAgentBar(tab: Tab | null): AgentBar | null {
  const host = tab?.ref.kind === 'terminal' ? tab.host : null;
  return useSyncExternalStore(host?.onAgent ?? unwatched, () => host?.agent() ?? null);
}

function AgentState({ state, width }: { state: AgentBar['state']; width: number }) {
  return (
    <span
      role="status"
      className={cn(
        'shrink-0 whitespace-nowrap',
        state === 'waiting' ? 'text-foreground' : 'text-muted-foreground',
        width < 340 && state !== 'waiting' && 'sr-only',
      )}
      data-testid="agent-state"
    >
      {AGENT_WORD[state]}
    </span>
  );
}

// In place of the frame's own bar, which the frame leaves out for as long as this is here.
function AgentSwitch({ host, layout }: { host: NonNullable<Tab['host']>; layout: AgentLayout }) {
  useLayoutEffect(() => {
    host.agentShown(true);
    return () => host.agentShown(false);
  }, [host]);
  return (
    <span role="group" aria-label="Layout" className="flex shrink-0 self-stretch">
      {AGENT_LAYOUT.map(([l, label]) => (
        <button
          key={l}
          type="button"
          aria-pressed={l === layout}
          className={cn(
            'min-w-11 border-y-2 border-transparent px-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
            l === layout ? 'border-b-foreground text-foreground' : 'text-muted-foreground',
          )}
          // The keys stay in the frame that has them, as a press on its own bar would leave them.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => host.agentLayout(l)}
        >
          {label}
        </button>
      ))}
    </span>
  );
}

function PaneIcon({ tab }: { tab: Tab | null }) {
  const Icon = tab === null ? PlusIcon : tab.guest !== undefined ? UsersThreeIcon : kindIcon(tab);
  return <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
}

function StatusMark({ tab }: { tab: Tab }) {
  const s = useConn(tab);
  return <span hidden data-testid={`tab-${tab.ref.id}`} data-status={s.status} data-path={s.path ?? ''} />;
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

function moveItems(a: PaneActions): MenuItem[] {
  const nudges: [Side, string, typeof XIcon][] = [
    ['left', 'Move left', ArrowLeftIcon],
    ['right', 'Move right', ArrowRightIcon],
    ['top', 'Move up', ArrowUpIcon],
    ['bottom', 'Move down', ArrowDownIcon],
  ];
  return [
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
  ];
}

function moreItems(
  tab: Tab | null,
  a: PaneActions,
  resource: MenuItem[],
  ownTab: MenuItem[],
): (MenuItem | Submenu)[] {
  const move = moveItems(a);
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
    ...(move.length === 0
      ? []
      : [{ label: 'Move', icon: <ArrowsOutCardinalIcon aria-hidden="true" />, items: move }]),
    { label: 'Close pane', icon: <XIcon aria-hidden="true" />, onSelect: a.close },
  ];
}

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

function TabLines({ tab, shown }: { tab: Tab; shown: boolean }) {
  const { moved } = usePaneMenu(tab);
  return (
    <div className="contents" data-no-drag="">
      <SharedLine tab={tab} shown={shown} />
      <SafariLine machineId={tab.machineId} resource={tab.ref} moved={moved} />
    </div>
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
  paneStatus = null,
}: {
  tab: Tab | null;
  a: PaneActions;
  style: CSSProperties;
  compact: boolean;
  narrow: boolean;
  keyed: boolean;
  tone: PaneTone;
  tried: boolean;
  shown: boolean;
  width: number;
  onPress: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onEnter: () => void;
  onHeight: (h: number) => void;
  exitFocus: (() => void) | null;
  inert?: boolean;
  paneStatus?: PaneStatus | null;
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
  const said = useAgentBar(tab);
  const agent = paneStatus === null ? said : null;
  const name = tab === null ? 'Empty pane' : tab.label;
  const group =
    tab === null
      ? 'Empty pane'
      : `${tab.ref.kind === 'terminal' ? 'Terminal' : 'App'}: ${tab.label} on ${tab.machineAlias}${
          tab.guest !== undefined ? ", someone else's" : ''
        }`;
  const words = !compact && !narrow && width >= 760;
  const small = compact || narrow || width < 420;
  const tight = !narrow && width < (agent === null ? 300 : 360);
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
        tone === 'dim' || (compact && tone !== 'active' && tone !== 'selected') ? 'bg-subtle' : 'bg-surface',
        tone === 'selected' && 'outline-1 -outline-offset-1 outline-dashed outline-muted-foreground',
        tone === 'dim' ? 'text-muted-foreground' : 'text-foreground',
        tried && 'ring-2 ring-amber-500 ring-inset',
        !narrow && 'cursor-grab active:cursor-grabbing',
        inert && 'pointer-events-none',
      )}
      style={style}
      data-inert={inert ? 'true' : undefined}
      onPointerDown={(e) => {
        if (!startsGesture(e) || !onHandle(e.target)) return;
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
          <PaneName
            tab={tab}
            small={small}
            compact={compact}
            dim={tone === 'dim'}
            brief={agent !== null}
            onEnter={onEnter}
          />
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
        {agent !== null && <AgentState state={agent.state} width={width} />}
        {paneStatus !== null ? (
          <span
            role="status"
            className="ml-auto flex min-w-0 shrink-0 items-center gap-1.5 whitespace-nowrap text-muted-foreground"
            data-testid="pane-status"
            data-level={paneStatus.level}
          >
            {paneStatus.guest && <GuestMarker className="px-1.5 py-0 text-[11px]" />}
            <span className="sr-only">{paneStatus.name}: </span>
            {paneStatus.text}
          </span>
        ) : (
          <span
            className={cn('ml-auto flex shrink-0 items-center gap-0.5', agent !== null && 'self-stretch')}
            data-no-drag=""
          >
            {agent !== null && tab?.host != null && <AgentSwitch host={tab.host} layout={agent.layout} />}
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
        )}
      </div>
      {tab !== null && <TabLines tab={tab} shown={shown} />}
      {tab !== null && <StatusMark tab={tab} />}
    </div>
  );
}

function useOpenHere(): (machine: MachineSummary, item: InventoryItem) => void {
  const { workspace } = useLem();
  return (machine, item) => {
    workspace.open(machine.machine_id, machine.alias, item).catch((e: unknown) => {
      if (e instanceof WorkspaceFull || (e instanceof DOMException && e.name === 'AbortError')) return;
      throw e;
    });
  };
}

// Only shares in force are offered: one that ended, or still waits for access, opens nothing.
function useSharedHere(query: string): ShareItem[] {
  const { shared } = useSharing();
  if (shared.state !== 'ok') return [];
  const q = query.trim();
  return shared.value.filter(
    (s) =>
      s.state === 'active' &&
      (q === '' ||
        matches(
          {
            text: `${resourceName(s)} ${ownersMachine(s)} ${isAppShare(s) ? 'app' : 'terminal'}`.toLowerCase(),
          },
          q,
        )),
  );
}

function SharedRows({ shares, openIds }: { shares: ShareItem[]; openIds: ReadonlySet<string> }) {
  const { workspace } = useLem();
  // More than one pane can be blank at once.
  const heading = useId();
  const row = 'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm';
  return (
    <>
      <h3 id={heading} className="px-2 pt-3 pb-1 text-xs font-medium text-muted-foreground">
        Shared with me
      </h3>
      <ul className="flex flex-col" aria-labelledby={heading}>
        {shares.map((s) => {
          const I = isAppShare(s) ? AppWindowIcon : TerminalWindowIcon;
          const inner = (
            <>
              <I className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">{plain(resourceName(s))}</span>
              {openIds.has(s.resource) && (
                <span className="font-mono text-[10px] uppercase tracking-wide text-muted-foreground">
                  open
                </span>
              )}
              <span className="min-w-0 shrink truncate text-xs text-muted-foreground">
                {plain(ownersMachine(s))}
              </span>
            </>
          );
          return (
            <li key={s.id} data-share={s.id}>
              {canOpenShared(s) ? (
                <button
                  type="button"
                  className={cn(
                    row,
                    'hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  )}
                  onClick={() => {
                    openShared(workspace, s).catch((e: unknown) => {
                      if (e instanceof WorkspaceFull || e instanceof DOMException) return;
                      throw e;
                    });
                  }}
                >
                  {inner}
                </button>
              ) : (
                // The share holds, but its app is not on the owner's machine now: nothing to open.
                <div className={cn(row, 'text-muted-foreground')}>
                  {inner}
                  <span className="shrink-0 text-xs">Offline</span>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}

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
  const shares = useSharedHere(query);
  const flat = listing.groups.flatMap((g) => g.items.map((item) => ({ machine: g.machine, item })));
  return (
    <div
      className={cn(
        'absolute flex flex-col items-center overflow-y-auto bg-surface p-4',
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
            className={cn(
              'min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground',
              fieldText,
            )}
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
                    // Only a keyboard click (detail 0) opens here: a pointer press is the drag's.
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
        {shares.length > 0 && <SharedRows shares={shares} openIds={openIds} />}
      </div>
    </div>
  );
}

const NAV: { label: string; path: string; icon: typeof XIcon }[] = [
  { label: 'Home', path: '/', icon: HouseIcon },
  { label: 'Apps', path: '/apps', icon: AppWindowIcon },
  { label: 'Terminals', path: '/terminals', icon: TerminalWindowIcon },
  { label: 'Machines', path: '/machines', icon: HardDrivesIcon },
  { label: 'Settings & security', path: '/settings', icon: GearSixIcon },
];

export function PhoneBar({
  tiles,
  menus = true,
  settling = false,
}: {
  tiles: Tiles;
  menus?: boolean;
  settling?: boolean;
}) {
  const lem = useLem();
  const { workspace } = lem;
  const tabs = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot.tabs);
  const label = workspaceLabel(tiles.current, tabs);
  const keys = leaves(tiles.current.root).map(keyOf);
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
                // On the name's own line: a second line would read as a note under a control.
                label: hasSuspended(w, tabs)
                  ? `${workspaceLabel(w, tabs)} · ${SUSPENDED_TEXT.title}`
                  : workspaceLabel(w, tabs),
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
          <AccountMenu compact view />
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
                  // A tap within a menu's or the layout's settle would give a frame the keys: a
                  // double tap's second,
                  // or a chip a change just moved here.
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
