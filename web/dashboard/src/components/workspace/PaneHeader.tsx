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
  CaretLeftIcon,
  CornersInIcon,
  CornersOutIcon,
  DotsThreeIcon,
  EqualsIcon,
  MagnifyingGlassIcon,
  PlusIcon,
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
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { AgentBar, AgentLayout, InventoryItem, MachineSummary, ShareItem } from '@/api/types';
import { useLem } from '@/app-context';
import { Dot } from '@/components/brand';
import { useDialogs } from '@/components/dialogs/controller';
import { GuestMarker, SharedLine } from '@/components/sharing/Presence';
import { canOpenShared, openShared } from '@/components/sharing/SharedPage';
import { matches } from '@/components/dialogs/SearchDialog';
import { SafariLine } from '@/components/own-tab/OwnTab';
import { Button } from '@/components/ui/button';
import { fieldText } from '@/components/ui/card';
import { MenuButton, menusSettled, type MenuItem, type Submenu } from '@/components/ui/menu';
import { navigate } from '@/lib/router';
import { useSharing } from '@/lib/share-store';
import { isAppShare, ownersMachine, plain, resourceName } from '@/lib/sharing';
import { cn } from '@/lib/utils';
import { coarseNow } from '@/lib/viewport';
import { leaves } from '@/runtime/layout/model';
import { keyOf, type Side } from '@/runtime/layout/ops';
import { WorkspaceFull, type Tab, type Tiles } from '@/runtime/workspace';
import {
  AGENT_BOTH_MIN,
  AGENT_ICON,
  AGENT_LAYOUT,
  AGENT_WORD,
  agentShown,
  showsAll,
  useAgentBar,
  type AgentShown,
} from './agent-bar';
import {
  chipTone,
  connecting,
  fine,
  reconnecting,
  statusLabel,
  tone,
  unresponsive,
  useConn,
  useConnectionOpen,
} from './conn';
import { kindIcon, usePaneMenu, type BesideAction } from './Panes';
import { useNeedsYou, usePhoneItems } from './phone-row';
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

function ConnChip({ tab, small, phone }: { tab: Tab; small: boolean; phone: boolean }) {
  const s = useConn(tab);
  const open = useConnectionOpen(tab);
  if (s.status === 'elsewhere') return null;
  const t = tone(s);
  // Nothing else on the pane says either of these; every other state has its words in the pane.
  const words = !small || unresponsive(s) || (phone && reconnecting(s));
  return (
    <button
      type="button"
      data-no-drag=""
      aria-label={`Connection: ${tab.label}`}
      title={s.detail !== '' ? `${statusLabel(s)}. ${s.detail}` : statusLabel(s)}
      className={cn(
        'inline-flex shrink-[8] items-center gap-1.5 whitespace-nowrap rounded-full font-medium transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        // The dot keeps its place where the name gives way.
        phone ? 'relative min-w-4 text-xs before:absolute before:-inset-x-1 before:-inset-y-3' : 'min-w-0',
        small ? 'px-1 py-0.5' : cn('border px-2 py-0.5', chipTone[t]),
      )}
      onPointerDown={open.onPointerDown}
      onClick={open.onClick}
    >
      <Dot tone={t} pulse={connecting(s)} />
      <span className={cn('truncate', !words && 'sr-only')}>{statusLabel(s)}</span>
    </button>
  );
}

function PaneName({
  tab,
  agent,
  phone,
  machine,
  compact,
  dim,
  title,
  onEnter,
}: {
  tab: Tab;
  agent: boolean;
  phone: boolean;
  // Room for the machine beside a title: cut to two letters it says nothing.
  machine: boolean;
  compact: boolean;
  dim: boolean;
  title: string;
  onEnter: () => void;
}) {
  // An agent's session is known by what its program calls it, once it has said. Those words are the
  // program's, so they keep the marks that set a program's title apart from the dashboard's words.
  const said = agent && title !== '';
  return (
    <button
      type="button"
      className={cn(
        'flex min-w-0 shrink items-center gap-1.5 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        phone && 'h-full text-[15px]',
      )}
      aria-label={`${tab.label} on ${tab.machineAlias}`}
      aria-description={titleDescription(title)}
      title={said ? `${tab.label} on ${tab.machineAlias}` : undefined}
      // A press is the handle's (a click or a drag: Tiling.tsx); Enter clicks.
      onClick={(e) => {
        if (e.detail === 0) onEnter();
      }}
      data-testid="pane-name"
      data-tab-select={tab.id}
    >
      {(!agent || tab.guest !== undefined) && <PaneIcon tab={tab} />}
      {said ? (
        <>
          <span
            className={cn('flex min-w-0 shrink', !dim && (phone ? 'font-semibold' : 'font-medium'))}
            data-testid="pane-said"
          >
            <span aria-hidden="true">“</span>
            <bdi className="min-w-0 truncate">{title}</bdi>
            <span aria-hidden="true">”</span>
          </span>
          {machine && (
            <span className="min-w-0 shrink-[4] truncate text-muted-foreground">{tab.machineAlias}</span>
          )}
        </>
      ) : (
        <span className={cn('truncate', compact && 'text-[11px]')}>
          <span className={cn(!dim && (phone ? 'font-semibold' : 'font-medium'))}>{tab.label}</span>
          {!(phone && agent) && <span className="text-muted-foreground"> on {tab.machineAlias}</span>}
        </span>
      )}
    </button>
  );
}

function AgentState({ state, word }: { state: AgentShown; word: boolean }) {
  const mark = AGENT_ICON[state];
  return (
    <span
      role="status"
      className={cn(
        'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap',
        state === 'waiting' ? 'font-medium text-foreground' : 'text-muted-foreground',
      )}
      title={AGENT_WORD[state] || undefined}
      data-testid="agent-state"
      data-state={state}
    >
      {mark !== null && (
        <mark.icon
          aria-hidden="true"
          weight="bold"
          className={cn('shrink-0', word ? 'size-3.5' : 'size-4', mark.className)}
        />
      )}
      <span className={cn(!word && 'sr-only')}>{AGENT_WORD[state]}</span>
    </span>
  );
}

// In place of the switch in the frame's own bar. With room it holds every layout; without, the one
// to change to.
function AgentSwitch({
  host,
  layout,
  phone,
  width,
  both,
  onKeys,
}: {
  host: NonNullable<Tab['host']>;
  layout: AgentLayout;
  phone: boolean;
  width: number;
  both: boolean;
  onKeys: () => void;
}) {
  const all = showsAll(width);
  const press = (l: AgentLayout) => ({
    // The keys stay in the frame that has them, as a press on its own bar would leave them.
    onMouseDown: (e: ReactMouseEvent) => e.preventDefault(),
    onClick: () => {
      host.agentLayout(l);
      // On a touch screen they would raise the keyboard, which only a press in the frame may.
      if (!coarseNow()) onKeys();
    },
  });
  const other = layout === 'terminal' ? 'agent' : 'terminal';
  return (
    <span
      role="group"
      aria-label="Layout"
      className={cn('flex shrink-0', all ? 'self-stretch' : 'items-center')}
      data-testid="agent-switch"
    >
      {all ? (
        AGENT_LAYOUT.filter(([l]) => l !== 'both' || both).map(([l, label]) => (
          <button
            key={l}
            type="button"
            aria-pressed={l === layout}
            className={cn(
              'min-w-11 cursor-pointer border-y-2 border-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
              phone ? 'px-3 text-sm' : 'px-2',
              l === layout
                ? 'border-b-brand font-medium text-foreground'
                : 'text-muted-foreground hover:text-foreground',
            )}
            {...press(l)}
          >
            {label}
          </button>
        ))
      ) : (
        <Button
          size={phone ? 'sm' : 'xs'}
          variant="outline"
          className={cn(
            phone ? 'relative before:absolute before:inset-x-0 before:-inset-y-1.5' : 'h-5 px-2 text-[11px]',
          )}
          {...press(other)}
        >
          {other === 'agent' ? 'Agent' : 'Terminal'}
        </Button>
      )}
    </span>
  );
}

// The phone's way out of the workspace. The number is of the other terminals open in this browser
// that need the user.
function Back({ except }: { except: string | null }) {
  const n = useNeedsYou(except);
  return (
    <button
      type="button"
      data-no-drag=""
      className="flex min-w-11 shrink-0 self-stretch cursor-pointer items-center justify-center gap-1 pl-1.5 pr-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      aria-label={n === 0 ? 'Home' : `Home, ${n} ${n === 1 ? 'other needs' : 'others need'} you`}
      onClick={() => navigate('/')}
      data-testid="phone-back"
    >
      <CaretLeftIcon className="size-5" aria-hidden="true" />
      {n > 0 && (
        <span
          className="grid h-5 min-w-5 place-items-center rounded-full bg-highlight px-1 text-xs font-semibold tabular-nums"
          data-testid="needs-count"
        >
          {n}
        </span>
      )}
    </button>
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

function More({
  label,
  items,
  phone,
  small,
}: {
  label: string;
  items: (MenuItem | Submenu)[];
  phone: boolean;
  small: boolean;
}) {
  return (
    <MenuButton
      size="xs"
      variant="ghost"
      className={cn(phone ? 'h-full w-11 p-0 [&_svg]:size-5' : small ? 'size-6 p-0' : 'h-6 px-1.5')}
      aria-label={`More: ${label}`}
      title="More"
      menuLabel={`More: ${label}`}
      items={items}
    >
      <DotsThreeIcon aria-hidden="true" />
    </MenuButton>
  );
}

function TabMenu({ tab, a, label, small }: { tab: Tab; a: PaneActions; label: string; small: boolean }) {
  return <More label={label} items={useTabItems(tab, a)} phone={false} small={small} />;
}

function useTabItems(tab: Tab, a: PaneActions): (MenuItem | Submenu)[] {
  const { more, ownTab } = usePaneMenu(tab);
  const own: MenuItem[] =
    ownTab === null || ownTab.disabled
      ? []
      : [{ label: ownTab.name, icon: ownTab.icon, onSelect: ownTab.run }];
  return moreItems(tab, a, more, own);
}

// On a phone the pane's menu leads to the other panes and the workspaces too: nothing else there
// does.
const withPhone = (phone: (MenuItem | Submenu)[], own: (MenuItem | Submenu)[]): (MenuItem | Submenu)[] => [
  ...phone,
  ...own.map((i, n) => (n === 0 ? { ...i, section: '' } : i)),
];

function PhoneTabMenu({ tab, a, label }: { tab: Tab; a: PaneActions; label: string }) {
  return <More label={label} items={withPhone(usePhoneItems(), useTabItems(tab, a))} phone small />;
}

function PhoneEmptyMenu({ a }: { a: PaneActions }) {
  return (
    <More label="Empty pane" items={withPhone(usePhoneItems(), moreItems(null, a, [], []))} phone small />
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

// The pane's name and what there is to say of it. With an agent, or on a phone, the connection is
// left out while there is nothing wrong with it: the menu has it.
function TabWords({
  tab,
  agent,
  phone,
  small,
  compact,
  dim,
  width,
  onEnter,
}: {
  tab: Tab;
  agent: AgentBar | null;
  phone: boolean;
  small: boolean;
  compact: boolean;
  dim: boolean;
  width: number;
  onEnter: () => void;
}) {
  const conn = useConn(tab);
  const sig = useShownSignals(tab, conn);
  const ok = fine(conn);
  return (
    <>
      <PaneName
        tab={tab}
        agent={agent !== null}
        phone={phone}
        machine={!phone && width >= 560}
        compact={compact}
        dim={dim}
        title={sig.title}
        onEnter={onEnter}
      />
      {agent !== null && ok && (
        <AgentState
          state={agentShown(agent.state, sig.state, tab.guest !== undefined)}
          word={!phone && showsAll(width)}
        />
      )}
      {(!ok || (agent === null && !phone)) && <ConnChip tab={tab} small={small} phone={phone} />}
      {/* Beside the agent's own state the program's would say it twice. */}
      <TabMarks signals={agent !== null ? { ...sig, state: null } : sig} />
      {agent === null && <TabTitle title={sig.title} className={cn(compact && 'text-[11px]')} />}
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
  frameWidth,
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
  // The terminal's own, less what the pane keeps around it.
  frameWidth: number;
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
  const words = !compact && !narrow && agent === null && width >= 760;
  const small = compact || narrow || width < 420;
  const tight = width < (agent === null ? 300 : 360);
  return (
    <div
      ref={ref}
      role="group"
      aria-label={group}
      className={cn(
        'absolute z-10 flex touch-none select-none flex-col overflow-hidden',
        narrow
          ? 'border-b border-border text-xs'
          : compact
            ? 'text-[11px]'
            : 'rounded-t-lg border border-b-0 text-xs',
        !compact &&
          !narrow &&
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
      <div
        className={cn(
          'flex min-w-0 items-center gap-1.5',
          narrow ? 'h-11' : compact ? 'h-6 px-1.5' : 'h-8 px-2',
        )}
      >
        {keyed && <span className="sr-only">Has the keyboard.</span>}
        {narrow && <Back except={tab?.id ?? null} />}
        {tab !== null ? (
          <TabWords
            tab={tab}
            agent={agent}
            phone={narrow}
            small={small}
            compact={compact}
            dim={tone === 'dim'}
            width={width}
            onEnter={onEnter}
          />
        ) : (
          <button
            type="button"
            className={cn(
              'flex min-w-0 shrink items-center gap-1.5 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              narrow && 'h-full text-[15px]',
            )}
            aria-label="Empty pane"
            // A press is the handle's (a click or a drag: Tiling.tsx); Enter clicks.
            onClick={(e) => {
              if (e.detail === 0) onEnter();
            }}
            data-testid="pane-name"
          >
            {!narrow && <PaneIcon tab={null} />}
            <span className="truncate">
              <span className={cn(tone !== 'dim' && (narrow ? 'font-semibold' : 'font-medium'))}>{name}</span>
            </span>
          </button>
        )}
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
            className={cn(
              'ml-auto flex shrink-0 items-center gap-0.5',
              (narrow || agent !== null) && 'self-stretch',
            )}
            data-no-drag=""
          >
            {agent !== null && tab?.host != null && (
              <AgentSwitch
                host={tab.host}
                layout={agent.layout}
                phone={narrow}
                width={width}
                both={frameWidth >= AGENT_BOTH_MIN || agent.layout === 'both'}
                onKeys={onEnter}
              />
            )}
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
            {narrow ? (
              tab !== null ? (
                <PhoneTabMenu tab={tab} a={a} label={name} />
              ) : (
                <PhoneEmptyMenu a={a} />
              )
            ) : tab !== null ? (
              <TabMenu tab={tab} a={a} label={name} small={!words} />
            ) : (
              <More label="Empty pane" items={moreItems(null, a, [], [])} phone={false} small={!words} />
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

// Where the panes have no room side by side and the sidebar still stands: one is shown at a time.
export function PaneChips({ tiles, settling = false }: { tiles: Tiles; settling?: boolean }) {
  const { workspace } = useLem();
  const tabs = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot.tabs);
  const keys = leaves(tiles.current.root).map(keyOf);
  const attention = useAttention(keys.map((k) => tabs.filter((x) => x.id === k)));
  if (keys.length < 2) return null;
  return (
    <div className="flex min-w-0 gap-1 overflow-x-auto pb-1.5" role="group" aria-label="Panes">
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
  );
}
