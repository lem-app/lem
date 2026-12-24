// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A slot is never moved in the DOM: moving an iframe reloads it.

import {
  AppWindowIcon,
  ArrowClockwiseIcon,
  ArrowSquareInIcon,
  ArrowSquareOutIcon,
  ArrowsInSimpleIcon,
  CircleNotchIcon,
  EyeSlashIcon,
  HourglassIcon,
  KeyIcon,
  PlugsIcon,
  ProhibitIcon,
  ShieldWarningIcon,
  SignInIcon,
  SquaresFourIcon,
  TerminalWindowIcon,
  WifiSlashIcon,
  type Icon,
} from '@phosphor-icons/react';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { stepUpUrl } from '@/api/client';
import { useLem, useLock } from '@/app-context';
import { useAskAgain } from '@/components/lock/ask-again';
import { AccountCard, UnlockCard } from '@/components/lock/UnlockCard';
import { OWN_TAB, useOpenOwnTab } from '@/components/own-tab/OwnTab';
import { useActiveShares, useStopSharing } from '@/components/sharing/actions';
import { FullPresence, GuestBar, useSharedByMe } from '@/components/sharing/Presence';
import { useDialogs } from '@/components/dialogs/controller';
import { Button } from '@/components/ui/button';
import { useMenuShield, type MenuItem } from '@/components/ui/menu';
import { StillLoading } from '@/components/workspace/StillLoading';
import { useInventory } from '@/lib/inventory';
import { newerEngineNeeded } from '@/lib/engine-features';
import { useAppSharing, useSharing } from '@/lib/share-store';
import { atStart, granteeName, isOver, markPendingOpen, plain, stateText, tabStorage } from '@/lib/sharing';
import { cn } from '@/lib/utils';
import { cardStop, STOP_TEXT, stopText, type CardStop } from '@/lock/keeper';
import { RESTARTED_TEXT } from '@/runtime/connection';
import type { Side } from '@/runtime/layout/ops';
import type { Item } from '@/runtime/layout/model';
import type { FramedTab, Tab, Workspaces } from '@/runtime/workspace';
import {
  ELSEWHERE_TEXT,
  HELD_TEXT,
  IDLE_DETAIL,
  WAIT_TEXT,
  connecting,
  inQueue,
  overText,
  statusLabel,
  SUSPENDED_TEXT,
  tone,
  useConn,
  viewEndText,
  waitTime,
  type TabStatus,
} from './conn';
import { CopyAsk } from './CopyAsk';
import { AgentOthers } from './AgentOthers';
import { LinkAsk } from './LinkAsk';
import { tapGive } from './tiling/drag';
import { useGoTo } from './WorkspaceList';

export const kindIcon = (tab: Tab): Icon =>
  tab.ref.kind === 'terminal' ? TerminalWindowIcon : AppWindowIcon;

export interface BesideAction {
  label: string;
  disabled: boolean;
  run: (side: Side) => void;
}

const never = () => () => {};
const no = () => false;

export interface OwnTab {
  name: string;
  icon: Icon;
  // Its name is to be read: the pane is elsewhere, and this brings it back.
  back: boolean;
  run: () => void;
}

const isElsewhere = (tab: Tab): boolean => tab.elsewhere === true || tab.liveIn !== undefined;

const bringBack = (workspace: Workspaces, tab: Tab): void => {
  if (tab.liveIn === undefined) workspace.useHere(tab.id);
  else workspace.bring(tab.id);
};

/** The pane in a browser tab of its own or live in another workspace, or back from there; null where there is no such thing. */
export function useOwnTab(tab: Tab): { ownTab: OwnTab | null; moved: () => void } {
  const { session, workspace } = useLem();
  const moved = () => workspace.elsewhere(tab.id);
  const openOwn = useOpenOwnTab(tab.machineId, tab.ref.id, moved);
  if (isElsewhere(tab))
    return {
      moved,
      ownTab: { name: USE_HERE, icon: ArrowSquareInIcon, back: true, run: () => bringBack(workspace, tab) },
    };
  return {
    moved,
    ownTab:
      session.own_tab !== true || openOwn === null
        ? null
        : { name: OWN_TAB, icon: ArrowSquareOutIcon, back: false, run: openOwn },
  };
}

/** What the pane's menu has of its resource. `setup` offers the Agent view where there is none. */
export function usePaneMenu(tab: Tab): { files: MenuItem[]; setup: MenuItem[]; about: MenuItem[] } {
  const dialogs = useDialogs();
  const inv = useInventory();
  const sharing = useSharing().state === 'on';
  const appsOn = useAppSharing();
  const mine = useSharedByMe(tab);
  const shares = useActiveShares(tab.machineId, tab.ref.id, mine);
  const stop = useStopSharing();
  const engine = inv.machine(tab.machineId)?.engine_version;
  const app = tab.ref.kind === 'app';
  const tooOld = newerEngineNeeded(app ? 'appSharing' : 'sharing', engine) !== null;
  const shareable = app ? appsOn : sharing && tab.ref.kind === 'terminal';
  // The owner's own terminal only: a guest's frame lists nothing.
  const host = tab.ref.kind === 'terminal' ? tab.host : null;
  const asks = useSyncExternalStore(host?.onAgentSetup ?? never, host?.hasAgentSetup ?? no);
  if (tab.guest !== undefined)
    return {
      files: [],
      setup: [],
      // The rest of a resource's details are its owner's: a guest has the connection.
      about: isElsewhere(tab)
        ? []
        : [{ label: 'Details', onSelect: () => dialogs.open({ kind: 'connection', tabId: tab.id }) }],
    };
  const share: MenuItem[] = shareable
    ? [
        {
          label: 'Share…',
          onSelect: () => dialogs.open({ kind: 'share', machineId: tab.machineId, resourceId: tab.ref.id }),
          ...(tooOld
            ? {
                disabled: true,
                description: app
                  ? `Update Lem Engine on ${plain(tab.machineAlias)} to share apps.`
                  : `${plain(tab.machineAlias)} needs a newer Lem Engine to share terminals.`,
              }
            : {}),
        },
        ...shares.map((sh) => ({
          label: shares.length === 1 ? 'Stop sharing' : `Stop sharing with ${granteeName(sh)}`,
          onSelect: () => void stop(sh),
        })),
      ]
    : [];
  return {
    files: host === null ? [] : [{ label: 'Files', onSelect: () => host.files() }],
    setup: host === null || !asks ? [] : [{ label: 'Agent view', onSelect: () => host.askAgent() }],
    about: [
      {
        label: 'Rename…',
        onSelect: () => dialogs.open({ kind: 'rename', machineId: tab.machineId, ref: tab.ref }),
      },
      ...share,
      {
        label: 'Details',
        onSelect: () =>
          dialogs.open({ kind: 'resource', machineId: tab.machineId, ref: tab.ref, tabId: tab.id }),
      },
    ],
  };
}

// Frames are out of the Tab order, so this is the keyboard's way in. It also keeps Tab out of one
// frame
// from going straight into the next (Chromium keeps frame content in the order).
export function TypeIn({ tab, onGive }: { tab: FramedTab; onGive?: () => void }) {
  return (
    <button
      type="button"
      className="sr-only rounded-md bg-surface px-2 py-1 text-xs font-medium focus-visible:not-sr-only focus-visible:absolute focus-visible:top-2 focus-visible:left-2 focus-visible:z-20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      aria-label={`Type in ${tab.label} on ${tab.machineAlias}`}
      onClick={() => giveTab(tab, onGive)}
    >
      Type in {tab.label}
    </button>
  );
}

// The pointer is the dashboard's here, so a frame cannot pass its own grab off as the user's press.
// A press gives the frame the keys and is not passed on.
function Cover({ tab, onPress, onGive }: { tab: FramedTab; onPress: () => void; onGive?: () => void }) {
  const terminal = tab.ref.kind === 'terminal';
  const touch = (e: ReactPointerEvent) => {
    if (terminal) tab.host.touch(e.nativeEvent);
  };
  return (
    <div
      aria-hidden="true"
      className={cn('absolute inset-0', terminal && 'touch-pinch-zoom')}
      data-testid={`cover-${tab.ref.id}`}
      // An app's content is of another origin than its frame: it cannot be turned from outside.
      onWheel={(e) => {
        if (terminal) tab.host.wheel(e.nativeEvent);
      }}
      onPointerMove={touch}
      onPointerUp={touch}
      onPointerCancel={touch}
      onPointerDown={(e) => {
        touch(e);
        if (e.button !== 0) return;
        // No mouse events: a tap's come after pointerup, when the cover is gone, and its mousedown
        // would put the keys on the Workspace behind.
        e.preventDefault();
        onPress();
        tapGive(e, () => giveTab(tab, onGive));
      }}
      // The press would put the keys on the Workspace (its tabindex) after
      // the frame's.
      onMouseDown={(e) => e.preventDefault()}
    />
  );
}

export function giveTab(tab: FramedTab, onGive?: () => void): void {
  onGive?.();
  tab.host.focus();
}

// The cover stays until the press ends: its mousedown and click on the Workspace behind would take
// the keys back (Chromium).
function usePress(): [boolean, () => void] {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!held) return;
    // The window's own blur, not an element's: the frame taking the keys
    // blurs the element that had them.
    const end = (e: Event) => {
      if (e.type !== 'blur' || e.target === window) setHeld(false);
    };
    const types = ['pointerup', 'pointercancel', 'blur'] as const;
    for (const t of types) window.addEventListener(t, end, true);
    return () => {
      for (const t of types) window.removeEventListener(t, end, true);
    };
  }, [held]);
  return [held, () => setHeld(true)];
}

const STATE_ICON: Partial<Record<TabStatus, Icon>> = {
  failed: PlugsIcon,
  closed: PlugsIcon,
  identity_failed: ShieldWarningIcon,
  limited: HourglassIcon,
  stopped: ProhibitIcon,
  stale: ArrowClockwiseIcon,
  offline: WifiSlashIcon,
};

function Waiting({
  at,
  area,
  children,
  action,
}: {
  at: string;
  area?: CSSProperties;
  children: string;
  action?: ReactNode;
}) {
  return (
    <div className={cn(at, 'pointer-events-none flex flex-col items-center gap-2 p-4')} style={area}>
      <p
        role="status"
        className="flex h-fit items-center gap-2 rounded-full border border-border bg-surface/95 px-3.5 py-1.5 text-sm shadow-sm"
      >
        <CircleNotchIcon className="size-4 animate-spin text-muted-foreground" aria-hidden="true" />
        {children}
      </p>
      {action !== undefined && <div className="pointer-events-auto">{action}</div>}
    </div>
  );
}

// Words only, and no press lands on it: the pane under it stays usable.
function Note({ at, area, children }: { at: string; area?: CSSProperties; children: string }) {
  return (
    <div className={cn(at, 'pointer-events-none flex flex-col items-center p-4')} style={area}>
      <p
        role="status"
        className="h-fit rounded-full border border-border bg-surface/95 px-3.5 py-1.5 text-sm shadow-sm"
        data-testid="pane-note"
      >
        {children}
      </p>
    </div>
  );
}

function Held({ tab, at, area }: { tab: Tab; at: string; area?: CSSProperties }) {
  const { workspace } = useLem();
  return (
    <div
      className={cn(at, 'flex items-center justify-center p-1.5 sm:p-4')}
      style={area}
      data-testid="pane-held"
    >
      <div className="flex min-w-0 max-w-sm flex-col items-center gap-3 rounded-xl border border-border bg-surface p-3 text-center shadow-sm sm:p-6">
        <p className="text-sm text-muted-foreground" role="status">
          {HELD_TEXT}
        </p>
        <Button size="sm" onClick={() => workspace.resume(tab.id)}>
          Resume
        </Button>
      </div>
    </div>
  );
}

// A pane the person suspended: being on screen does not resume it.
function Parked({ tab, at, area }: { tab: Tab; at: string; area?: CSSProperties }) {
  const { workspace } = useLem();
  // Resume counts as a reload of the pane: while those are spent it waits, as Reload does.
  const [wait, setWait] = useState(() => workspace.resumeIn(tab));
  useEffect(() => {
    if (wait === 0) return;
    const timer = setTimeout(() => setWait(workspace.resumeIn(tab)), wait);
    return () => clearTimeout(timer);
  }, [wait, workspace, tab]);
  return (
    <div
      className={cn(at, 'flex items-center justify-center p-1.5 sm:p-4')}
      style={area}
      data-testid="pane-suspended"
    >
      <div className="flex min-w-0 max-w-sm flex-col items-center gap-3 rounded-xl border border-border bg-surface p-3 text-center shadow-sm sm:p-6">
        <div className="flex flex-col gap-1" role="status">
          <p className="font-medium">{SUSPENDED_TEXT.title}</p>
          <p className="text-sm text-muted-foreground">{SUSPENDED_TEXT.why}</p>
        </div>
        <Button size="sm" onClick={() => workspace.resume(tab.id)} disabled={wait > 0}>
          Resume
        </Button>
      </div>
    </div>
  );
}

// A status only: nothing in it can be pressed, and the time, which changes every second, is
// kept out of what a screen reader announces.
function Queued({ at, area, seconds }: { at: string; area?: CSSProperties; seconds: number }) {
  return (
    <div
      className={cn(at, 'pointer-events-none flex items-center justify-center p-1.5 sm:p-4')}
      style={area}
      data-testid="pane-waiting"
    >
      <div className="flex min-w-0 max-w-sm flex-col items-center gap-1 rounded-xl border border-border bg-surface p-3 text-center shadow-sm sm:p-6">
        <div className="flex flex-col gap-1" role="status">
          <p className="font-medium">{WAIT_TEXT.title}</p>
          <p className="text-sm text-muted-foreground">{WAIT_TEXT.why}</p>
        </div>
        <p className="text-sm text-muted-foreground">{waitTime(seconds)}</p>
      </div>
    </div>
  );
}

// Reload loads the frame again, as the dashboard itself did until the reconnect limit was used
// up; it can be pressed once the limit allows one more.
// Suspend gives the pane's place up instead: it connects again, as for the first time, when asked.
function ReloadPane({ tab, conn, left }: { tab: Tab; conn: NonNullable<Tab['conn']>; left: number }) {
  const { workspace } = useLem();
  return (
    <div className="flex flex-wrap items-center justify-center gap-2">
      <Button size="sm" onClick={() => void conn.reloadFrame()} disabled={left === 0}>
        <ArrowClockwiseIcon aria-hidden="true" />
        Reload
      </Button>
      <Button size="sm" variant="outline" onClick={() => workspace.suspend(tab.id)}>
        Suspend
      </Button>
    </div>
  );
}

export const USE_HERE = 'Use here';

function InWorkspace({ paneId, liveIn }: { paneId: string; liveIn: Item }) {
  const go = useGoTo(paneId);
  // The label of one with no name is its first pane's, which can be this very pane.
  const name = liveIn.name || 'another workspace';
  return (
    <span className="flex items-baseline gap-1">
      In{' '}
      <button
        type="button"
        className="relative min-w-0 rounded underline decoration-input underline-offset-4 before:absolute before:-inset-x-3 before:-inset-y-2.5 hover:decoration-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={`Go to ${name}`}
        title={`Go to ${name}`}
        onClick={go}
      >
        <span className="block truncate">{name}</span>
      </button>
    </span>
  );
}

function Elsewhere({ tab, at, area }: { tab: Tab; at: string; area?: CSSProperties }) {
  const { workspace } = useLem();
  const { liveIn } = tab;
  const Where = liveIn === undefined ? ArrowSquareOutIcon : SquaresFourIcon;
  return (
    <div
      className={cn(at, 'flex items-center justify-center p-1.5 sm:p-4')}
      style={area}
      data-testid="pane-elsewhere"
    >
      <div className="flex min-w-0 max-w-sm flex-col items-center gap-3 rounded-xl border border-border bg-surface p-3 text-center shadow-sm sm:p-6">
        <span
          aria-hidden="true"
          className="grid size-10 place-items-center rounded-full bg-muted text-secondary-foreground"
        >
          <Where className="size-5" weight="regular" />
        </span>
        <p className="max-w-full font-medium" role="status">
          {liveIn === undefined ? ELSEWHERE_TEXT : <InWorkspace paneId={tab.id} liveIn={liveIn} />}
        </p>
        <Button size="sm" className="max-md:h-11" variant="outline" onClick={() => bringBack(workspace, tab)}>
          <ArrowSquareInIcon aria-hidden="true" />
          {USE_HERE}
        </Button>
      </div>
    </div>
  );
}

// Opaque, over a frame that FrameSlot has put away: a page that could still draw around the card could
// give the touch another meaning.
function LockedPane({
  tab,
  stop,
  card,
  at,
  area,
}: {
  tab: Tab;
  stop: CardStop;
  card: boolean;
  at: string;
  area?: CSSProperties;
}) {
  useAskAgain(card && stop === 'unlock');
  return (
    <div
      className={cn(at, 'flex overflow-y-auto bg-background p-1.5 sm:p-4')}
      style={area}
      data-testid="pane-locked"
    >
      <div className="m-auto flex w-full justify-center">
        {!card ? (
          <p role="status" className="text-center text-sm text-muted-foreground">
            {STOP_TEXT[stop]}
          </p>
        ) : stop === 'account' ? (
          <AccountCard />
        ) : (
          <UnlockCard machineId={tab.machineId} />
        )}
      </div>
    </div>
  );
}

export function PaneState({
  tab,
  place = '',
  area,
  card = true,
}: {
  tab: Tab;
  place?: string;
  area?: CSSProperties;
  // Whether this is the pane that has Lock's card.
  card?: boolean;
}) {
  const s = useConn(tab);
  const lock = useLock();
  const inv = useInventory();
  const { workspace } = useLem();
  const at = cn(place, 'z-10 min-h-0 overflow-hidden');
  if (isElsewhere(tab)) return <Elsewhere tab={tab} at={at} area={area} />;
  if (s.status === 'open' && s.restarted === true)
    return (
      <Note at={at} area={area}>
        {RESTARTED_TEXT}
      </Note>
    );
  if (s.status === 'open')
    return tab.conn !== null && tab.ref.kind === 'app' ? (
      <StillLoading conn={tab.conn} label={tab.label} className={at} style={area} />
    ) : null;
  const where = `${tab.label} on ${tab.machineAlias}`;
  const again = (
    <Button size="sm" variant="outline" onClick={() => void inv.reload()}>
      <ArrowClockwiseIcon aria-hidden="true" />
      Check again
    </Button>
  );
  if (tab.idle === 'unchecked')
    return (
      <Waiting at={at} area={area} action={again}>
        {tab.item === null ? 'Checking this tab…' : `Checking ${where}…`}
      </Waiting>
    );
  if (tab.idle === 'ready' && workspace.heldAfterCrash(tab)) return <Held tab={tab} at={at} area={area} />;
  if (tab.suspended === 'asked' && workspace.parked(tab)) return <Parked tab={tab} at={at} area={area} />;
  if (inQueue(s) && s.wait !== undefined) return <Queued at={at} area={area} seconds={s.wait} />;
  if (tab.idle === 'ready' || connecting(s))
    return (
      <Waiting at={at} area={area}>
        {s.restarted === true ? RESTARTED_TEXT : `Connecting to ${where}…`}
      </Waiting>
    );
  if (tab.guest !== undefined && s.viewEnd !== undefined && tab.conn !== null)
    return (
      <ViewEnded tab={tab} at={at} area={area} end={s.viewEnd} revoked={s.revoked === true} conn={tab.conn} />
    );
  if (tab.guest !== undefined && (tab.ref.kind === 'app' || tab.idle === 'ended' || tab.idle === 'pending'))
    return <AppGuestState tab={tab} at={at} area={area} />;
  const stop = cardStop(s);
  // Only while the view says so too: a press where this browser has a pass for that machine, or no lock to
  // ask one for, would be a touch for nothing.
  const needs = lock.state === 'locked' || lock.machines.get(tab.machineId)?.other === true;
  if (stop !== null && (stop !== 'unlock' || needs))
    return <LockedPane tab={tab} stop={stop} card={card} at={at} area={area} />;
  if (stop === 'unlock' && lock.state === 'open')
    return (
      <Waiting at={at} area={area}>
        {`Connecting to ${where}…`}
      </Waiting>
    );
  const signIn = s.reauth === true && tab.guest !== undefined;
  const Icon = signIn ? KeyIcon : (STATE_ICON[s.status] ?? PlugsIcon);
  const conn = tab.conn;
  return (
    <div
      className={cn(at, 'flex items-center justify-center bg-background/80 p-1.5 backdrop-blur-[2px] sm:p-4')}
      style={area}
    >
      <div className="flex min-w-0 max-w-sm flex-col items-center gap-3 rounded-xl border border-border bg-surface p-3 text-center shadow-sm sm:p-6">
        <span
          aria-hidden="true"
          className={cn(
            'grid size-10 place-items-center rounded-full',
            tone(s) === 'grey'
              ? 'bg-muted text-secondary-foreground'
              : tone(s) === 'amber'
                ? 'bg-amber-50 text-amber-700'
                : 'bg-red-50 text-red-600',
          )}
        >
          <Icon className="size-5" weight="regular" />
        </span>
        <div className="flex flex-col gap-1">
          <p className="font-medium">{signIn ? "Confirm it's you" : statusLabel(s)}</p>
          <p className="text-sm text-muted-foreground">
            {signIn && tab.guest !== undefined
              ? `Sign in again to type in ${plain(tab.guest.ownerName)}'s terminal. You'll come back here.`
              : tab.idle === 'offline'
                ? `${atStart(tab.machineAlias)} is offline. ${tab.label} connects once it is back.`
                : s.lock !== undefined && tab.guest === undefined
                  ? stopText(s.lock, lock, tab.machineId)
                  : s.detail !== ''
                    ? s.detail
                    : `${where} is not connected.`}
          </p>
        </div>
        {conn === null ? (
          again
        ) : s.reauth === true && tab.guest !== undefined ? (
          <Button size="sm" className="max-md:h-11" asChild>
            <a
              href={stepUpUrl(`/shared?open=${encodeURIComponent(tab.guest.shareId)}`)}
              // This tab asked: the way back may open it (SharedPage).
              onClick={() => tab.guest !== undefined && markPendingOpen(tabStorage(), tab.guest.shareId)}
            >
              <SignInIcon aria-hidden="true" />
              Sign in again
            </a>
          </Button>
        ) : s.status === 'stale' ? (
          <Button size="sm" onClick={() => location.reload()}>
            <ArrowClockwiseIcon aria-hidden="true" />
            Reload page
          </Button>
        ) : s.status === 'stopped' ? (
          <ReloadPane tab={tab} conn={conn} left={s.reconnectsLeft} />
        ) : (
          s.status !== 'identity_failed' && (
            <Button size="sm" onClick={() => void conn.reconnect()} disabled={s.reconnectsLeft === 0}>
              <ArrowClockwiseIcon aria-hidden="true" />
              Try again
            </Button>
          )
        )}
      </div>
    </div>
  );
}

function AppGuestState({ tab, at, area }: { tab: Tab; at: string; area?: CSSProperties }) {
  const s = useConn(tab);
  const { workspace } = useLem();
  const { shared } = useSharing();
  const id = tab.guest?.shareId;
  const share = shared.state === 'ok' ? shared.value.find((x) => x.id === id) : undefined;
  const over = tab.idle === 'ended' || (share !== undefined && isOver(share));
  const pending = !over && tab.idle === 'pending';
  const conn = tab.conn;
  const offline = !over && !pending && (tab.idle === 'offline' || s.status === 'offline');
  const title = over ? 'Access ended' : pending ? 'Waiting for access' : offline ? 'Offline' : statusLabel(s);
  const why = over
    ? share !== undefined && isOver(share)
      ? overText(share)
      : 'It is no longer shared with you.'
    : pending
      ? share !== undefined
        ? `${stateText(share, 'grantee')}.`
        : IDLE_DETAIL.pending
      : offline
        ? `${atStart(plain(tab.machineAlias))} is offline. ${plain(tab.label)} connects once it is back.`
        : s.detail !== ''
          ? s.detail
          : `${plain(tab.label)} is not connected.`;
  return (
    <div
      className={cn(at, 'flex items-center justify-center bg-background/80 p-1.5 backdrop-blur-[2px] sm:p-4')}
      style={area}
      data-testid="app-guest-state"
      data-over={over ? 'true' : undefined}
    >
      <div className="flex min-w-0 max-w-sm flex-col items-center gap-3 rounded-xl border border-border bg-surface p-3 text-center shadow-sm sm:p-6">
        <span
          aria-hidden="true"
          className="grid size-10 place-items-center rounded-full bg-muted text-secondary-foreground"
        >
          {offline ? (
            <WifiSlashIcon className="size-5" weight="regular" />
          ) : (
            <PlugsIcon className="size-5" weight="regular" />
          )}
        </span>
        <div className="flex flex-col gap-1" role="status">
          <p className="font-medium">{title}</p>
          <p className="text-sm text-muted-foreground">{why}</p>
        </div>
        {over ? (
          <Button size="sm" variant="outline" onClick={() => workspace.close(tab.id)}>
            Close tab
          </Button>
        ) : (
          conn !== null &&
          !offline &&
          (s.status === 'stopped' ? (
            <ReloadPane tab={tab} conn={conn} left={s.reconnectsLeft} />
          ) : (
            <Button size="sm" onClick={() => void conn.reconnect()} disabled={s.reconnectsLeft === 0}>
              <ArrowClockwiseIcon aria-hidden="true" />
              Try again
            </Button>
          ))
        )}
      </div>
    </div>
  );
}

function ViewEnded({
  tab,
  at,
  area,
  end,
  revoked,
  conn,
}: {
  tab: Tab;
  at: string;
  area?: CSSProperties;
  end: 'refused' | 'ended';
  revoked: boolean;
  conn: NonNullable<Tab['conn']>;
}) {
  const s = useConn(tab);
  const { shared } = useSharing();
  const id = tab.guest?.shareId;
  const share = shared.state === 'ok' ? shared.value.find((x) => x.id === id) : undefined;
  const t = viewEndText(end, share, revoked);
  return (
    <div
      className={cn(at, 'flex items-center justify-center bg-background/80 p-1.5 backdrop-blur-[2px] sm:p-4')}
      style={area}
      data-testid="view-end"
      data-reason={end}
    >
      <div className="flex min-w-0 max-w-sm flex-col items-center gap-3 rounded-xl border border-border bg-surface p-3 text-center shadow-sm sm:p-6">
        <span
          aria-hidden="true"
          className="grid size-10 place-items-center rounded-full bg-muted text-secondary-foreground"
        >
          <EyeSlashIcon className="size-5" weight="regular" />
        </span>
        <div className="flex flex-col gap-1" role="status">
          <p className="font-medium">{t.title}</p>
          {t.why !== null && <p className="text-sm text-muted-foreground">{t.why}</p>}
        </div>
        {t.again && (
          <Button size="sm" onClick={() => void conn.reconnect()} disabled={s.reconnectsLeft === 0}>
            <ArrowClockwiseIcon aria-hidden="true" />
            Try again
          </Button>
        )}
      </div>
    </div>
  );
}

export interface TiledSlot {
  style: CSSProperties;
  edge: boolean;
  share: boolean;
  active: boolean;
  off: boolean;
  held: { w: number; h: number } | null;
}

export function FrameSlot({
  tab,
  place,
  area,
  bare,
  keys = false,
  covered = false,
  onGive,
  tiled,
}: {
  tab: Tab;
  place: string;
  area?: CSSProperties;
  bare: boolean;
  keys?: boolean;
  covered?: boolean;
  onGive?: () => void;
  tiled?: TiledSlot;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el !== null && tab.idle === null && tab.host.el.parentElement === null) void tab.conn.start(el);
  }, [tab]);
  // In full screen there is no pane's bar over it.
  useLayoutEffect(() => {
    const host = tab.host;
    host?.agentShown(!bare);
    return () => host?.agentShown(false);
  }, [tab.host, bare]);
  const [held, press] = usePress();
  const cover = covered || held;
  const locked = cardStop(useConn(tab)) !== null;
  const t = tiled;
  // A menu may lie or have lain over this frame: its item's click, the closing press or a double
  // click's second is not the frame's.
  const menuShield = useMenuShield();
  return (
    <div
      className={cn(
        'relative flex min-h-0 flex-col overflow-hidden bg-surface',
        t === undefined && !bare && 'rounded-b-xl border border-t-0',
        t === undefined && !bare && (keys ? 'border-brand' : 'border-border'),
        // The padding a divider's hit area reaches over is the slot's own, so a press there is
        // never the frame's.
        t !== undefined && cn('absolute', tab.ref.kind === 'terminal' ? 'bg-black' : 'bg-surface'),
        t !== undefined && !t.edge && 'rounded-b-lg border border-t-0',
        t !== undefined &&
          !t.edge &&
          (t.active ? 'border-secondary-foreground' : t.share ? 'border-sky-500' : 'border-border'),
        t?.off === true && 'pointer-events-none',
        menuShield && 'pointer-events-none',
        place,
      )}
      style={t === undefined ? area : t.style}
      data-testid={`slot-${tab.ref.id}`}
      data-tab={tab.id}
      data-keys={keys ? 'true' : undefined}
      data-off={t?.off === true ? 'true' : undefined}
      data-menu-off={menuShield ? 'true' : undefined}
    >
      {/*
        Before the frame: Tab from one frame to the next passes through the dashboard, never
        straight across.
      */}
      {tab.idle === null && !locked && <TypeIn tab={tab} onGive={onGive} />}
      {/*
        Covered: no pointer (a cover alone does not stop one on Chromium), and out of the
        accessibility tree:
        a screen reader's activation in it would be the frame taking the keys.
      */}
      <div
        ref={ref}
        className={cn('min-h-0 flex-1', cover && 'pointer-events-none', locked && 'hidden')}
        // Held at its size while a divider moves: its engine is told once the pointer rests.
        style={t?.held == null ? undefined : { width: t.held.w, height: t.held.h, flex: 'none' }}
        aria-hidden={cover ? 'true' : undefined}
      />
      {tab.idle === null && !locked && cover && <Cover tab={tab} onPress={press} onGive={onGive} />}
      {/* A guest's terminal never takes program copies: no question. */}
      {tab.ref.kind === 'terminal' && tab.guest === undefined && !locked && <CopyAsk tab={tab} />}
      {/* It refuses a guest's links itself: a share of a terminal shares no ports. */}
      {tab.ref.kind === 'terminal' && !locked && <LinkAsk tab={tab} />}
      {tab.ref.kind === 'terminal' && !locked && <AgentOthers tab={tab} />}
    </div>
  );
}

export function ExitFull({ tab, onExit }: { tab: Tab; onExit: () => void }) {
  const exit = (
    <Button
      size="icon-sm"
      variant="outline"
      className="pointer-events-auto opacity-60 shadow-sm hover:opacity-100 focus-visible:opacity-100"
      aria-label={`Exit full screen: ${tab.label} on ${tab.machineAlias}`}
      title="Exit full screen"
      onClick={onExit}
      data-testid="exit-full"
    >
      <ArrowsInSimpleIcon aria-hidden="true" />
    </Button>
  );
  // Someone else's terminal or app keeps Lem's mark and its owner's name in
  // full screen, above the frame: nothing the frame draws is under them.
  if (tab.guest !== undefined) return <GuestBar tab={tab} exit={exit} />;
  return (
    <div className="pointer-events-none absolute top-[calc(env(safe-area-inset-top)+0.375rem)] right-[calc(env(safe-area-inset-right)+0.375rem)] z-20 flex items-start gap-1.5 [&>*]:pointer-events-auto">
      <FullPresence tab={tab} />
      {exit}
    </div>
  );
}
