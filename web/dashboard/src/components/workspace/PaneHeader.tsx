// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import {
  AppWindowIcon,
  ArrowsInSimpleIcon,
  ArrowsOutSimpleIcon,
  CaretDownIcon,
  CaretLeftIcon,
  CornersInIcon,
  MagnifyingGlassIcon,
  PlusIcon,
  TerminalWindowIcon,
  UsersThreeIcon,
  XIcon,
  type Icon,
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
  type RefObject,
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
import { sessionTitle } from '@/lib/session-text';
import { useSharing } from '@/lib/share-store';
import { isAppShare, ownersMachine, plain, resourceName } from '@/lib/sharing';
import { cn } from '@/lib/utils';
import { leaves } from '@/runtime/layout/model';
import { keyOf, type Side } from '@/runtime/layout/ops';
import { useSessions } from '@/runtime/sessions';
import { WorkspaceFull, type Tab, type Tiles } from '@/runtime/workspace';
import {
  AGENT_BOTH_MIN,
  AGENT_ICON,
  AGENT_VIEW,
  AGENT_WORD,
  VIEW_KEY,
  shownState,
  inView,
  showLayout,
  useAgentBar,
  type AgentHost,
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
import { useOwnTab, usePaneMenu, type BesideAction } from './Panes';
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
import { useUnseenPress } from './tiling/unseen-press';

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
  // Where a new pane goes beside this one: along its longer side.
  longSide: Side;
  add: { run: () => void; refusal: string | null } | null;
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

// The pane's name, and the menu of what is not needed often. The whole name is also the pane's handle:
// Tiling.tsx tells a press from a drag, and opens the menu of the pane the user is in. A press on
// another pane's only makes it the one; Enter opens any.
function NameMenu({
  tab,
  name,
  title,
  on,
  phone,
  compact,
  dim,
  items,
  opener,
}: {
  tab: Tab | null;
  name: string;
  title: string;
  on: boolean;
  phone: boolean;
  compact: boolean;
  dim: boolean;
  items: (MenuItem | Submenu)[];
  opener: RefObject<(() => void) | null>;
}) {
  const full = tab === null ? name : `${tab.label} on ${tab.machineAlias}`;
  return (
    <MenuButton
      size="xs"
      variant="ghost"
      align="start"
      opener={opener}
      items={items}
      menuLabel={full}
      wrapClassName={cn('min-w-0 shrink', phone && 'h-full')}
      className={cn(
        'min-w-0 shrink justify-start gap-1 px-1.5 font-normal text-inherit aria-expanded:bg-muted focus-visible:ring-inset focus-visible:ring-offset-0 [&_svg]:size-3',
        phone ? 'h-full text-[15px]' : compact ? 'h-5 rounded text-[11px]' : 'h-6 text-xs',
      )}
      aria-label={full}
      aria-description={titleDescription(title)}
      data-testid="pane-name"
      data-tab-select={tab?.id}
    >
      {tab?.guest !== undefined && <UsersThreeIcon className="text-muted-foreground" aria-hidden="true" />}
      <span className={cn('flex min-w-0 shrink', on && !dim && 'font-semibold')}>
        <span className="truncate">{name}</span>
      </span>
      {on && <CaretDownIcon className="text-muted-foreground" aria-hidden="true" />}
    </MenuButton>
  );
}

function AgentState({ state, words }: { state: AgentShown; words: boolean }) {
  const mark = AGENT_ICON[state];
  return (
    <span
      role="status"
      className={cn(
        mark === undefined ? 'sr-only' : 'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap',
        state === 'waiting' ? 'font-medium text-foreground' : 'text-muted-foreground',
      )}
      title={AGENT_WORD[state] || undefined}
      data-testid="agent-state"
      data-state={state}
    >
      {mark !== undefined && (
        <mark.icon aria-hidden="true" weight="bold" className={cn('size-3.5 shrink-0', mark.className)} />
      )}
      <span className={cn(!(mark?.word === true && words) && 'sr-only')}>{AGENT_WORD[state]}</span>
    </span>
  );
}

// One control with two halves: the raised one is the view on screen, or both are.
function ViewSwitch({
  host,
  layout,
  phone,
  compact,
  onKeys,
}: {
  host: AgentHost;
  layout: AgentLayout;
  phone: boolean;
  compact: boolean;
  onKeys: () => void;
}) {
  return (
    <span
      role="group"
      aria-label="View"
      className={cn(
        'flex shrink-0 items-center bg-muted',
        phone ? 'mr-2 rounded-lg p-0.5' : compact ? 'mr-1 rounded-[5px] p-px' : 'mr-1.5 rounded-md p-0.5',
      )}
      data-testid="agent-switch"
    >
      {AGENT_VIEW.map(({ view, label, icon: I }) => {
        const lit = inView(layout, view);
        return (
          <button
            key={view}
            type="button"
            aria-label={label}
            aria-pressed={lit}
            aria-keyshortcuts="Control+`"
            title={`${label} (${VIEW_KEY})`}
            className={cn(
              'relative grid cursor-pointer place-items-center before:absolute before:inset-x-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              phone
                ? 'h-8 w-11 rounded-md before:-inset-y-1.5 [&_svg]:size-4'
                : cn(
                    'w-7 [&_svg]:size-3.5',
                    compact ? 'h-[18px] rounded before:-inset-y-[3px]' : 'h-5 rounded before:-inset-y-1.5',
                  ),
              lit ? 'bg-surface text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
            )}
            // The keys stay in the frame that has them, as a press on its own bar would leave them.
            onMouseDown={(e) => e.preventDefault()}
            // The lit one too: it leads back from the terminal shown while the agent asks there.
            // Not the second press of a double click on a menu that lay here: it would give keys.
            onClick={() => {
              if (menusSettled()) showLayout(host, view, onKeys);
            }}
            data-view={view}
          >
            <I aria-hidden="true" />
          </button>
        );
      })}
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

function StatusMark({ tab }: { tab: Tab }) {
  const s = useConn(tab);
  return <span hidden data-testid={`tab-${tab.ref.id}`} data-status={s.status} data-path={s.path ?? ''} />;
}

function BarButton({
  label,
  hint,
  icon: I,
  run,
  word = false,
  refusal = null,
}: {
  label: string;
  hint?: string;
  icon: Icon;
  run: () => void;
  word?: boolean;
  refusal?: string | null;
}) {
  return (
    <Button
      size="xs"
      variant="ghost"
      className={word ? 'h-6 px-1.5' : 'size-6 p-0'}
      aria-label={label}
      // Not `disabled`, which takes no pointer: the title says why.
      aria-disabled={refusal !== null || undefined}
      title={refusal ?? (hint === undefined ? label : `${label} (${hint})`)}
      // Not the second press of a double click on a menu that lay here.
      onClick={() => {
        if (refusal === null && menusSettled()) run();
      }}
    >
      <I aria-hidden="true" />
      {word && label}
    </Button>
  );
}

const CHORD = 'Ctrl+Shift+Space';

// Its room is kept, and no press reaches it unseen.
const AT_REST =
  'group-not-has-[:focus-visible]/bar:pointer-events-none group-not-has-[:focus-visible]/bar:opacity-0';

function PopOut({ tab }: { tab: Tab }) {
  const { ownTab } = useOwnTab(tab);
  if (ownTab === null) return null;
  return <BarButton label={ownTab.name} icon={ownTab.icon} word={ownTab.back} run={ownTab.run} />;
}

function moveItems(a: PaneActions, phone: boolean): MenuItem[] {
  const nudges: [Side, string][] = [
    ['left', 'Move left'],
    ['right', 'Move right'],
    ['top', 'Move up'],
    ['bottom', 'Move down'],
  ];
  const splits: [Side, string][] = [
    ['right', 'Split right'],
    ['bottom', 'Split down'],
  ];
  return [
    ...splits.flatMap(([side, label]) =>
      phone ? [] : [{ label, disabled: !a.canSplit(side), onSelect: () => a.split(side) }],
    ),
    ...(a.even === null ? [] : [{ label: 'Even sizes', onSelect: a.even }]),
    ...nudges.flatMap(([side, label]) => {
      const run = a.nudge[side];
      return run === undefined ? [] : [{ label, onSelect: run }];
    }),
    ...a.moveTo.map((m) => ({ label: `Move to ${m.label}`, onSelect: m.run })),
    ...(a.moveNew === null ? [] : [{ label: 'Move to new workspace', onSelect: a.moveNew }]),
  ];
}

const groups = (...of: (MenuItem | Submenu)[][]): (MenuItem | Submenu)[] =>
  of
    .filter((g) => g.length > 0)
    .flatMap((g) =>
      g.map((item, i) => (i === 0 && item.section === undefined ? { ...item, section: '' } : item)),
    );

// What the menu has, in its order: what the pane shows, what goes beside it and where it is, and
// what is known of it. On a phone the bar has neither the own tab nor the close, so they are here.
function useTabItems(
  tab: Tab,
  a: PaneActions,
  agent: AgentBar | null,
  both: boolean,
  phone: boolean,
  onKeys: () => void,
): (MenuItem | Submenu)[] {
  const { files, setup, about } = usePaneMenu(tab);
  const { ownTab } = useOwnTab(tab);
  const { host } = tab;
  const move = moveItems(a, phone);
  // Never both: with a session there is nothing to set up, and without one nothing to show beside.
  const view: MenuItem[] =
    agent === null || host === null
      ? setup
      : both && agent.layout !== 'both'
        ? [{ label: 'Show both', onSelect: () => showLayout(host, 'both', onKeys) }]
        : [];
  return groups(
    [
      ...files,
      ...view,
      ...(phone && ownTab !== null ? [{ label: ownTab.name, onSelect: ownTab.run }] : []),
      ...(a.full === null ? [] : [{ label: 'Full screen', onSelect: a.full }]),
    ],
    [
      ...(a.beside === null || a.beside.disabled
        ? []
        : [{ label: a.beside.label, onSelect: () => a.beside?.run(a.longSide) }]),
      ...(move.length === 0 ? [] : [{ label: 'Move', items: move }]),
    ],
    about,
    phone ? [{ label: 'Close pane', onSelect: a.close }] : [],
  );
}

interface NameProps {
  a: PaneActions;
  on: boolean;
  compact: boolean;
  dim: boolean;
  opener: RefObject<(() => void) | null>;
}

interface TabNameProps extends NameProps {
  tab: Tab;
  agent: AgentBar | null;
  title: string;
  both: boolean;
  onKeys: () => void;
}

function DeskName({ tab, a, agent, title, both, onKeys, ...rest }: TabNameProps) {
  const items = useTabItems(tab, a, agent, both, false, onKeys);
  return <NameMenu {...rest} tab={tab} name={tab.label} title={title} phone={false} items={items} />;
}

// On a phone the menu leads to the other panes and the workspaces too: nothing else there does.
function PhoneName({ tab, a, agent, title, both, onKeys, ...rest }: TabNameProps) {
  const items = useTabItems(tab, a, agent, both, true, onKeys);
  return (
    <NameMenu
      {...rest}
      tab={tab}
      name={tab.label}
      title={title}
      phone
      items={[...usePhoneItems(), ...items]}
    />
  );
}

function PhoneEmptyName({ a, ...rest }: NameProps) {
  const close = groups([{ label: 'Close pane', onSelect: a.close }]);
  return (
    <NameMenu {...rest} tab={null} name="Empty pane" title="" phone items={[...usePhoneItems(), ...close]} />
  );
}

function TabLines({ tab, shown, inert }: { tab: Tab; shown: boolean; inert: boolean }) {
  const { moved } = useOwnTab(tab);
  return (
    <div
      // Off inside only: a press must end here, or it lands on the header's drag handle behind.
      className={cn('flex flex-col', inert && '[&>*]:pointer-events-none')}
      data-no-drag=""
      data-inert={inert ? 'true' : undefined}
    >
      <SharedLine tab={tab} shown={shown} />
      <SafariLine machineId={tab.machineId} resource={tab.ref} moved={moved} />
    </div>
  );
}

// What the list calls the session whose conversation is on screen.
function useSessionTitle(tab: Tab, agent: AgentBar | null): string | undefined {
  const list = useSessions();
  if (agent?.session === undefined || agent.layout === 'terminal') return undefined;
  const s = list?.sessions.find((x) => x.machine.machine_id === tab.machineId && x.session === agent.session);
  return s && sessionTitle(s);
}

// The pane's name and what there is to say of it: its machine, and a state or a connection the user
// need be told of. Neither is a control, and neither is drawn while all is well.
function TabWords({
  width,
  phone,
  ...name
}: Omit<TabNameProps, 'title'> & { width: number; phone: boolean }) {
  const { tab, agent, compact } = name;
  const conn = useConn(tab);
  const sig = useShownSignals(tab, conn);
  const ok = fine(conn);
  const session = useSessionTitle(tab, ok ? agent : null);
  const title = session ?? sig.title;
  // Without it a program's title would stand where a machine's name does, so neither is drawn.
  const machine = phone || width >= (agent !== null ? 480 : 320);
  const Name = phone ? PhoneName : DeskName;
  return (
    <>
      <Name {...name} title={title} />
      {machine && (
        <span
          aria-hidden="true"
          className={cn('min-w-0 shrink-[4] truncate text-muted-foreground', compact && 'text-[11px]')}
          data-testid="pane-machine"
        >
          {tab.machineAlias}
        </span>
      )}
      {agent !== null && ok && (
        <AgentState
          state={shownState(agent.state, sig.state, tab.guest !== undefined)}
          words={width >= 360}
        />
      )}
      {!ok && <ConnChip tab={tab} small={phone || compact || width < 420} phone={phone} />}
      {/* Beside the agent's own state the program's would say it twice. */}
      <TabMarks signals={agent !== null ? { ...sig, state: null } : sig} calm />
      {machine && <TabTitle title={title} className={cn(compact && 'text-[11px]')} />}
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
  on,
  over,
  tried,
  shown,
  width,
  frameWidth,
  onPress,
  onEnter,
  onHeight,
  exitFocus,
  inert = false,
  lineInert = false,
  paneStatus = null,
}: {
  tab: Tab | null;
  a: PaneActions;
  style: CSSProperties;
  compact: boolean;
  narrow: boolean;
  keyed: boolean;
  tone: PaneTone;
  // The pane the user is in. Another shows its controls only while the pointer is over it, or the
  // keyboard is on one of them.
  on: boolean;
  over: boolean;
  tried: boolean;
  shown: boolean;
  width: number;
  // The terminal's own, less what the pane keeps around it.
  frameWidth: number;
  // `menu`: the press was on the name of the pane the user is in, and opens this unless it drags.
  onPress: (e: ReactPointerEvent<HTMLDivElement>, menu: (() => void) | null) => void;
  onEnter: () => void;
  onHeight: (h: number) => void;
  exitFocus: (() => void) | null;
  inert?: boolean;
  lineInert?: boolean;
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
  const group =
    tab === null
      ? 'Empty pane'
      : `${tab.ref.kind === 'terminal' ? 'Terminal' : 'App'}: ${tab.label} on ${tab.machineAlias}${
          tab.guest !== undefined ? ", someone else's" : ''
        }`;
  const opener = useRef<(() => void) | null>(null);
  const dim = tone === 'dim';
  const live = paneStatus === null;
  const bar = useRef<HTMLSpanElement>(null);
  const seen = on || over;
  const ofUnseenPress = useUnseenPress(seen && live, bar);
  const controls = {
    className: cn('flex items-center gap-0.5', !seen && AT_REST),
    'data-no-drag': '',
    onClickCapture: (e: ReactMouseEvent) => {
      if (ofUnseenPress(e)) e.stopPropagation();
    },
  };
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
        const name = (e.target as Element).closest('[data-testid="pane-name"]');
        // Read before this press closes it: the release must not open it again.
        const open = name?.getAttribute('aria-expanded') === 'true';
        onPress(e, name === null || !on ? null : open ? () => {} : () => opener.current?.());
      }}
      {...captureMarks}
      data-testid="pane-head"
      data-pane={tab?.id ?? ''}
      data-keys={keyed ? 'true' : undefined}
      data-tone={tone}
      data-on={on ? 'true' : undefined}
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
            a={a}
            agent={agent}
            both={frameWidth >= AGENT_BOTH_MIN}
            on={on && live}
            phone={narrow}
            compact={compact}
            dim={dim}
            width={width}
            opener={opener}
            onKeys={onEnter}
          />
        ) : narrow ? (
          <PhoneEmptyName a={a} on={live} compact={compact} dim={dim} opener={opener} />
        ) : (
          <button
            type="button"
            className="flex min-w-0 shrink items-center rounded px-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-label="Empty pane"
            // A press is the handle's (a click or a drag: Tiling.tsx); Enter clicks.
            onClick={(e) => {
              if (e.detail === 0) onEnter();
            }}
            data-testid="pane-name"
          >
            <span className={cn('truncate', on && !dim && 'font-semibold')}>Empty pane</span>
          </button>
        )}
        {!live ? (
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
            ref={bar}
            className="group/bar ml-auto flex shrink-0 items-center gap-0.5"
            data-testid="pane-controls"
          >
            <span {...controls}>
              {agent !== null && tab?.host != null && (
                <ViewSwitch
                  host={tab.host}
                  layout={agent.layout}
                  phone={narrow}
                  compact={compact}
                  onKeys={onEnter}
                />
              )}
              {!narrow && a.add !== null && (
                <BarButton
                  label="New pane"
                  hint={`${CHORD} ${a.longSide === 'right' ? '%' : '"'}`}
                  icon={PlusIcon}
                  run={a.add.run}
                  refusal={a.add.refusal}
                />
              )}
              {!narrow && a.zoom !== null && (
                <BarButton
                  label={a.zoomed ? 'Unzoom' : 'Zoom'}
                  hint={`${CHORD} Z`}
                  icon={a.zoomed ? ArrowsInSimpleIcon : ArrowsOutSimpleIcon}
                  run={a.zoom}
                />
              )}
              {!narrow && tab !== null && <PopOut tab={tab} />}
            </span>
            {exitFocus !== null && (
              <span className="flex" data-no-drag="">
                <BarButton label="Exit focus" icon={CornersInIcon} run={exitFocus} />
              </span>
            )}
            {!narrow && (
              <span {...controls}>
                <BarButton label="Close pane" icon={XIcon} run={a.close} />
              </span>
            )}
          </span>
        )}
      </div>
      {tab !== null && <TabLines tab={tab} shown={shown} inert={lineInert} />}
      {tab !== null && <StatusMark tab={tab} />}
      {compact && tab?.guest !== undefined && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-0.5 bg-sky-500"
          data-testid="share-edge"
        />
      )}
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

function NewHere({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <li>
      <button
        type="button"
        className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onClick}
      >
        <PlusIcon className="size-4 text-muted-foreground" aria-hidden="true" />
        {label}
      </button>
    </li>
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
  const sessions = useSessions() !== null;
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
          {sessions && <NewHere label="New session" onClick={() => dialogs.open({ kind: 'session' })} />}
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
          <NewHere label="New terminal" onClick={() => dialogs.open({ kind: 'terminal' })} />
        </ul>
        {shares.length > 0 && <SharedRows shares={shares} openIds={openIds} />}
      </div>
    </div>
  );
}

// Where the panes have no room side by side and the sidebar still stands: one is shown at a time.
export function PaneChips({
  tiles,
  compact,
  settling = false,
}: {
  tiles: Tiles;
  compact: boolean;
  settling?: boolean;
}) {
  const { workspace } = useLem();
  const tabs = useSyncExternalStore(workspace.subscribe, () => workspace.snapshot.tabs);
  const keys = leaves(tiles.current.root).map(keyOf);
  const attention = useAttention(keys.map((k) => tabs.filter((x) => x.id === k)));
  if (keys.length < 2) return null;
  return (
    <div
      className={cn('flex min-w-0 gap-1 overflow-x-auto', compact ? 'p-1.5' : 'pb-1.5')}
      role="group"
      aria-label="Panes"
    >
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
