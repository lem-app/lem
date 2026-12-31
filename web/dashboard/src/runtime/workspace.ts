// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// While it has frames, the tab holds the shared Web Lock lem-frames, which sign-out waits on.

import { originCore, resourceOrigin } from '@lem/runtime/lem-label.js';
import type { Api } from '@/api/client';
import type { Signaling } from '@/api/signaling';
import type {
  AppPage,
  InventoryItem,
  MachineSummary,
  ResourceListResponse,
  ResourceRef,
  ShareItem,
  ShareRole,
  Transport,
  TerminalItem,
} from '@/api/types';
import type { Loaded } from '@/app-context';
import { cardStop, forMachine, type Lock } from '@/lock/keeper';
import type { ConnectionLock } from '@/lock/tab';
import { Actions, MachineSecrets } from '@/api/operations';
import type { DashboardConfig } from '@/lib/config';
import { canOpen } from '@/lib/open-resource';
import { isAppShare, isPending, ownerName, ownersMachine, resourceName, tabStorage } from '@/lib/sharing';
import { stamp } from '@/lib/stamp';
import { markFramed, recordOrigin } from '@/session/origins';
import { FRAMES_LOCK, unpend } from '@/session/signout';
import { keepPage, pageKey, prunePages, readPage } from './app-pages';
import { FrameHost } from './frame-host';
import {
  MAX_WORKSPACES,
  MINTED_MACHINE,
  freshId,
  holds,
  leaf,
  leaves,
  paneCount,
  panesOf,
  split,
  workspaceOf,
  type Item,
  type Layout as Model,
  type PaneDoc,
  type TreeNode,
} from './layout/model';
import {
  bringPane,
  closeEmpty as closeEmptyOp,
  closePane as closePaneOp,
  closePaneIn,
  closeWorkspace as closeWorkspaceOp,
  createWorkspace as createWorkspaceOp,
  evenSizes,
  fillEmpty,
  insertPane,
  keyOf,
  movePane as movePaneOp,
  moveBeside,
  moveToEdge,
  moveWorkspace as moveWorkspaceOp,
  openPane,
  renameWorkspace as renameWorkspaceOp,
  replacePane,
  resizeSplit,
  splitPane,
  swapLeaves,
  type Edit,
  type LeafAt,
  type Refusal,
  type Side,
} from './layout/ops';
import { neighbour, spansEdge } from './layout/tile';
import { currentOf, project } from './layout/today';
import {
  elsewhereKey,
  pageStorage,
  pruneElsewhere,
  readCurrent,
  readElsewhere,
  readRail,
  writeCurrent,
  writeElsewhere,
  writeRail,
} from './persist';
import { StartQueue } from './pacing';
import { OpenRate } from './open-ask';
import { ProgramCopy } from './program-copy';
import { newRendererOn } from './renderer-pref';
import type { SavedScreens } from './saved-screens';
import { MAX_TABS, newTabId, sanitize, type WorkspaceDoc } from './workspace-doc';
import { V2 } from './workspace-format';
import type { SyncedDoc } from './workspace-sync';
import { ReconnectLimiter, resourceKey } from './reconnect';
import { stoppedUnexpectedly } from './crash-mark';
import { ResourceConnection } from './connection';
import { CAPS, toSuspend, type LivePane, type Why } from './caps';

// Why a pane holds no frame and no connection though it had them: the caps (caps.ts), the
// person's own press on Suspend, or a connection that died while the page was away.
export type Suspended = Why | 'asked' | 'slept';

// Showing the pane connects it again, so it reads as suspended only while nothing else is in
// the way (its machine offline, its share over).
export const isSuspended = (t: Pick<Tab, 'idle' | 'suspended'>): boolean =>
  t.idle === 'ready' && t.suspended !== undefined;

// How often the caps are looked at again when nothing else changes: a pane left alone turns idle
// with no event to say so.
export const TICK_MS = 15_000;
// A tick this late means the page did not run: the computer slept, or the browser held the tab.
const LATE_MS = 10_000;
// How long after the page is back a dead connection still counts as lost while it was away:
// signaling has to come back first, and only then is a dead connection found.
export const BACK_MS = 60_000;
// How long the page has to stay narrow before the phone's caps apply: a window dragged across
// the breakpoint, or a tablet turned and turned back, suspends nothing.
export const NARROW_MS = 30_000;

interface TabBase {
  id: string;
  seq: number;
  machineId: string;
  machineAlias: string;
  ref: ResourceRef;
  label: string;
  guest?: GuestInfo;
  elsewhere?: true;
  // Only as a workspace that has it away draws it (awayTab): the workspace where it is live.
  liveIn?: Item;
  suspended?: Suspended;
  // Its connection was relay only by the person's choice, which a resume keeps.
  relayOnly?: true;
}

export interface GuestInfo {
  shareId: string;
  role: ShareRole;
  ownerName: string;
  ownerId: string;
  ownerProvider?: string;
  ownerEmail?: string;
}

export function shareItem(share: ShareItem, label: string): InventoryItem {
  return share.role === 'app.user' && share.upstream !== undefined
    ? {
        ref: { kind: 'app', id: share.resource },
        label,
        created_at: share.created_at,
        updated_at: share.created_at,
        upstream: { kind: 'loopback', port: share.upstream.port, family: share.upstream.family },
        published: true,
        reachability: 'reachable',
      }
    : {
        ref: { kind: 'terminal', id: share.resource },
        label,
        created_at: share.created_at,
        updated_at: share.created_at,
        state: 'running',
        attached: 0,
      };
}

export function guestInfo(share: ShareItem, ownerName: string): GuestInfo {
  return {
    shareId: share.id,
    role: share.role,
    ownerName,
    ownerId: share.owner_id,
    ...(share.owner_provider !== undefined ? { ownerProvider: share.owner_provider } : {}),
    ...(share.owner_email !== undefined ? { ownerEmail: share.owner_email } : {}),
  };
}

// Before Shared with me says whose it is, the least role: never more than the share may turn out to
// give.
function guestUnknown(shareId: string, kind: ResourceRef['kind']): GuestInfo {
  return {
    shareId,
    role: kind === 'app' ? 'app.user' : 'terminal.viewer',
    ownerName: PLACEHOLDER.alias,
    ownerId: '',
  };
}

export interface FramedTab extends TabBase {
  idle: null;
  item: InventoryItem;
  conn: ResourceConnection;
  host: FrameHost;
}

export interface MachineConnection {
  conn: ResourceConnection;
  host: FrameHost;
  // What this browser holds the machine to under Lock, where it can.
  readonly lock?: ConnectionLock;
}

export type Idle = 'unchecked' | 'ready' | 'offline' | 'unknown' | 'ended' | 'pending';

export function accessEnded(t: Tab): boolean {
  if (t.guest === undefined) return false;
  if (t.idle === 'ended') return true;
  if (t.conn === null) return false;
  const s = t.conn.snapshot;
  return s.viewEnd !== undefined || s.revoked === true;
}

// Nothing of its frame is on screen, so the keys are never its. A guest's pane has no card.
export const frameAway = (t: Tab): boolean =>
  t.guest === undefined ? t.conn !== null && cardStop(t.conn.snapshot) !== null : accessEnded(t);

export interface IdleTab extends TabBase {
  idle: Idle;
  item: InventoryItem | null;
  // Only an inventory read made after this may close the tab.
  since: number;
  conn: null;
  host: null;
}

// The pane where it is away: no connection and no frame of its own.
export const awayTab = (t: Tab, liveIn: Item): IdleTab => ({
  id: t.id,
  seq: t.seq,
  machineId: t.machineId,
  machineAlias: t.machineAlias,
  ref: t.ref,
  label: t.label,
  ...(t.guest === undefined ? {} : { guest: t.guest }),
  liveIn,
  idle: 'ready',
  item: t.item,
  since: 0,
  conn: null,
  host: null,
});

export const KEYS_WAIT_MS = 10_000;

export class WorkspaceFull extends Error {
  constructor() {
    super(FULL_NOTICE);
    this.name = 'WorkspaceFull';
  }
}

export const FULL_NOTICE = `The workspace holds at most ${MAX_TABS} tabs. Close one to open another.`;

export type Tab = FramedTab | IdleTab;

export type Layout = 'single' | 'split' | 'stack';

export const PLACEHOLDER = { alias: '…', terminal: 'Terminal', app: 'App' } as const;

export function narrowTab(v: Pick<WorkspaceView, 'panes' | 'focus' | 'layout'>): string | null {
  if (v.layout === 'single') return v.panes[0];
  return v.panes[v.focus] ?? v.panes[v.focus === 0 ? 1 : 0];
}

export function nextLayout(l: Layout): Layout {
  return l === 'single' ? 'split' : l === 'split' ? 'stack' : 'single';
}

export interface WorkspaceView {
  tabs: Tab[];
  panes: [string | null, string | null];
  layout: Layout;
  focus: 0 | 1;
  full: string | null;
  rail: boolean;
  waiting: number;
  notice: string | null;
  tiles: Tiles | null;
}

export interface OpenTiles {
  workspaces: readonly Item[];
  current: Item;
  index: number;
  selected: string;
  zoom: string | null;
  // Each pane's workspace: the one where it is live.
  live: ReadonlyMap<string, Item>;
}

// The panes of `w` that are live there.
export const livePanes = (w: Item, live: OpenTiles['live']): string[] =>
  panesOf(w.root).filter((id) => live.get(id)?.id === w.id);

// How the workspace shown draws a pane it has: as it is, or away.
export function drawnTab(t: Tab, tiles: Pick<OpenTiles, 'current' | 'live'>): Tab {
  const at = tiles.live.get(t.id);
  return at === undefined || at.id === tiles.current.id || !holds(tiles.current, t.id) ? t : awayTab(t, at);
}

export type Tiles = OpenTiles | (Omit<OpenTiles, 'current'> & { current: null });

export type PanePlace =
  | { workspace: string }
  | { newWorkspace: true }
  | { beside: string; side: Side }
  | { edge: Side }
  | { swap: string };

type PlaceAt = LeafAt | { replace: string };

const ROLE_RANK: Record<ShareRole, number> = { 'terminal.viewer': 0, 'terminal.typist': 1, 'app.user': 1 };

export const REFUSED: Record<Refusal, string> = {
  workspaces: `${MAX_WORKSPACES} workspaces is the most. Close one to make room.`,
  panes: `The workspaces hold at most ${MAX_TABS} panes. Close one to open another.`,
  leaves: 'A workspace holds at most 8 panes.',
  empty: 'This workspace already has an empty pane.',
  name: 'That name cannot be used. Use at most 32 bytes, with no control characters.',
  weights: 'Those sizes cannot be used.',
  missing: 'That is no longer there.',
};

export interface InventoryState {
  machines: Loaded<MachineSummary[]>;
  resources: Readonly<Record<string, Loaded<ResourceListResponse>>>;
  machinesRead: number;
  read: Readonly<Record<string, number>>;
}

export class Workspaces {
  private view: WorkspaceView = {
    tabs: [],
    panes: [null, null],
    layout: 'single',
    focus: 0,
    full: null,
    rail: true,
    waiting: 0,
    notice: null,
    tiles: null,
  };
  private readonly opening = new Map<string, Promise<string>>();
  // Every tab ID this page has had.
  private readonly had = new Set<string>();
  private readonly besides = new Map<string, Promise<string>>();
  private readonly activating = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private readonly limiter = new ReconnectLimiter();
  // Their own count: a pane's few reconnects are never spent by a connection nobody sees.
  private readonly machineLimiter = new ReconnectLimiter();
  private releaseLock: (() => void) | null = null;
  private locked: Promise<void> | null = null;
  private framing = 0;
  private seq = 0;
  // Never a tab adopted from another device's document: only the user's own act here earns the
  // keys.
  private keysTo: { id: string; at: number } | null = null;
  private shown = false;
  private narrow = false;
  private lastInv: InventoryState | null = null;
  private engineOf: ((machineId: string) => string | undefined) | null = null;
  private refetch: ((machineId: string | null) => void) | null = null;
  private readonly asked = new Map<string, number>();
  private readonly owed = new Map<string, number>();
  private readonly cfg: DashboardConfig;
  private readonly api: Api;
  private readonly signaling: Signaling;
  private readonly userId: string;
  private readonly store: Storage | null;
  private readonly tabStore = tabStorage();
  private readonly ended = new AbortController();
  readonly signal: AbortSignal = this.ended.signal;
  // Ends with the sign-in: a pane still waiting for its turn then never asks for a permit.
  private readonly queue = new StartQueue(this.signal);
  readonly copy: ProgramCopy;
  readonly opens = new OpenRate();
  // The machines' secrets this page asked for, in its memory only.
  readonly secrets = new MachineSecrets();
  readonly actions = new Actions();
  readonly lock: Lock | undefined;
  private readonly screens: SavedScreens | undefined;

  // The control plane every sealed operation is bound to.
  get cpOrigin(): string {
    return this.cfg.cpOrigin;
  }
  private readonly v2: boolean;
  private model: Model = V2.empty;
  private current = '';
  private currentAt = 0;
  private adopted = false;
  private autos = 0;
  private autoNext = false;
  private lastShared: Loaded<ShareItem[]> | null = null;
  private readonly watched = new Map<string, () => void>();
  private readonly holds = new Set<string>();
  private onHold: ((on: boolean) => void) | null = null;
  private readonly selectedIn = new Map<string, string>();
  private readonly zoomIn = new Map<string, string>();
  private cramped = false;
  // The page before this one in the tab died without leaving: this load starts no app that someone
  // else shares with the user (it may be what killed the page) until the user asks for that pane.
  private readonly afterCrash: boolean;
  // The shared apps that the load after a crash found in its first layout, until resumed: what
  // the stopped page would have started again. Null until that layout is taken.
  private held: Set<string> | null = null;
  // When each live pane was last on screen or in the workspace shown, by the wall clock. Written
  // only from this page's own layout: no frame message reaches it.
  private readonly last = new Map<string, number>();
  // Since when the page has been narrow, by the wall clock; a page that started narrow always was.
  private narrowAt = -Infinity;
  private sized = false;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private tickAt = 0;
  private backAt = -Infinity;

  constructor(
    cfg: DashboardConfig,
    api: Api,
    signaling: Signaling,
    userId: string,
    store: Storage | null = pageStorage(),
    opts: { panes?: boolean; afterCrash?: boolean; lock?: Lock; screens?: SavedScreens } = {},
  ) {
    this.lock = opts.lock;
    this.screens = opts.screens;
    this.afterCrash = opts.afterCrash ?? stoppedUnexpectedly();
    this.cfg = cfg;
    this.api = api;
    this.signaling = signaling;
    this.userId = userId;
    this.store = store;
    this.v2 = opts.panes !== false;
    if (this.v2) {
      this.current = readCurrent(store, userId);
      this.view = { ...this.view, tiles: this.tilesOf() };
    }
    this.view = { ...this.view, rail: readRail(store, userId) };
    this.copy = new ProgramCopy(store, userId);
    this.signal.addEventListener('abort', () => this.stopTicker(), { once: true });
    if (typeof document !== 'undefined')
      document.addEventListener(
        'visibilitychange',
        () => {
          if (document.visibilityState === 'visible') this.backAt = Date.now();
          this.refresh();
        },
        { signal: this.signal },
      );
    // Use here is that other page's own: here the pane stays as it is, so this path never makes a
    // second connected pane.
    if (store !== null && typeof window !== 'undefined') {
      const mine = elsewhereKey(userId, '');
      window.addEventListener(
        'storage',
        (e: StorageEvent) => {
          if (e.storageArea !== store || e.key === null || !e.key.startsWith(mine) || e.newValue !== '1')
            return;
          this.auto();
          this.elsewhere(e.key.slice(mine.length));
          this.autoDone();
        },
        { signal: this.signal },
      );
    }
  }

  get snapshot(): WorkspaceView {
    return this.view;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private update(v: Partial<WorkspaceView>): void {
    this.view = { ...this.view, ...v };
    // The model is what changes; the view follows it, never the reverse.
    if (this.v2) {
      this.view.tiles = this.tilesOf();
      if (this.view.full !== null && this.isAway(this.view.full)) this.view.full = null;
      const p = project(this.model, this.current, this.currentAt, this.view.focus).doc;
      const has = (id: string) => (id !== '' && this.view.tabs.some((t) => t.id === id) ? id : null);
      this.view.layout = p.layout;
      this.view.panes = [has(p.panes[0]), has(p.panes[1])];
      this.view.focus = p.focus;
    }
    if (this.autoNext) this.autos++;
    // Before anyone is told, so before a frame is mounted: however fast panes are shown, the
    // frames on the page are never more than the cap.
    const put = this.settle();
    if (v.tabs !== undefined || put) this.watchEnds();
    for (const fn of this.listeners) fn();
    this.wake();
  }

  // The caps again, when what they depend on changed without an update: the screen, the clock.
  private refresh(): void {
    if (this.settle()) {
      this.watchEnds();
      for (const fn of this.listeners) fn();
    }
    this.wake();
  }

  private keptIds(): Set<string> {
    const kept = new Set<string>();
    if (this.shown) for (const id of this.onScreen()) if (id !== null && id !== '') kept.add(id);
    const root = this.v2 ? this.root : null;
    if (root !== null) for (const id of panesOf(root)) if (!this.isAway(id)) kept.add(id);
    return kept;
  }

  // Suspends what the caps say (caps.ts). True when a pane was suspended.
  private settle(): boolean {
    if (this.signal.aborted) return false;
    const now = Date.now();
    const screen = new Set(this.shown ? this.onScreen() : []);
    const kept = this.keptIds();
    const live: LivePane[] = [];
    const ids = new Set<string>();
    for (const t of this.view.tabs) {
      ids.add(t.id);
      // A pane about to be framed counts already: its frame comes after this, not before.
      const starting = screen.has(t.id) && (this.activating.has(t.id) || this.wakes(t));
      if (t.idle !== null && !starting) continue;
      if (kept.has(t.id) || !this.last.has(t.id)) this.last.set(t.id, now);
      live.push({
        id: t.id,
        kept: kept.has(t.id),
        last: this.last.get(t.id) ?? now,
        idles: t.ref.kind === 'terminal' || t.guest !== undefined,
      });
    }
    for (const id of [...this.last.keys()]) if (!ids.has(id)) this.last.delete(id);
    const phone = this.narrow && now - this.narrowAt >= NARROW_MS;
    const out = toSuspend(live, now, phone ? CAPS.phone : CAPS.wide);
    let put = false;
    const tabs = this.view.tabs.map((t): Tab => {
      const why = out.get(t.id);
      if (why === undefined || t.idle !== null) return t;
      put = true;
      return this.away(t, why);
    });
    if (put) this.view = { ...this.view, tabs };
    if (this.view.tabs.some((t) => t.idle === null)) this.startTicker();
    else this.stopTicker();
    if (put && !this.hasFrames()) this.dropLock();
    return put;
  }

  // Its connection closed and its frame removed; what is left is a pane that connects, as for the
  // first time, when it is shown.
  private away(t: FramedTab, why: Suspended): Tab {
    const relayOnly = t.conn.snapshot.transport === 'relay';
    t.conn.close('user');
    const tab: IdleTab = {
      id: t.id,
      seq: t.seq,
      machineId: t.machineId,
      machineAlias: t.machineAlias,
      ref: t.ref,
      label: t.label,
      ...(t.guest === undefined ? {} : { guest: t.guest }),
      suspended: why,
      ...(relayOnly ? { relayOnly: true as const } : {}),
      // Someone else's: ready again only when the list of what is shared still has its share.
      idle: t.guest !== undefined && this.v2 ? 'unchecked' : 'ready',
      item: t.item,
      since: stamp(),
      conn: null,
      host: null,
    };
    return tab.guest !== undefined && this.v2 && this.lastShared?.state === 'ok'
      ? this.byShare(tab, this.lastShared.value)
      : tab;
  }

  private putAway(tabId: string, why: Suspended): void {
    const t = this.view.tabs.find((x) => x.id === tabId);
    if (t === undefined || t.idle !== null || this.signal.aborted) return;
    const away = this.away(t, why);
    this.update({ tabs: this.view.tabs.map((x) => (x.id === tabId ? away : x)) });
    if (!this.hasFrames()) this.dropLock();
  }

  // The person's own press on Suspend.
  suspend(tabId: string): void {
    this.putAway(tabId, 'asked');
  }

  // Suspended by the person: showing it does not resume it, wherever and however often it is
  // shown; Resume does. Suspend is offered on a pane that stopped, and a pane stops when its
  // reloads are spent: were showing it enough, Suspend would be a reload nothing counts.
  parked(t: Tab): boolean {
    return isSuspended(t) && t.suspended === 'asked';
  }

  // How long until Resume may connect a pane the person suspended; 0 when it may now. Resume is a
  // reload of the pane like any other, so it takes from the same limit.
  resumeIn(t: Tab): number {
    return this.limiter.freeIn(resourceKey(t.machineId, t.ref.id));
  }

  private startTicker(): void {
    if (this.ticker !== null) return;
    this.tickAt = Date.now();
    this.ticker = setInterval(() => {
      const now = Date.now();
      if (now - this.tickAt > TICK_MS + LATE_MS) this.backAt = now;
      this.tickAt = now;
      this.refresh();
    }, TICK_MS);
  }

  private stopTicker(): void {
    if (this.ticker !== null) clearInterval(this.ticker);
    this.ticker = null;
  }

  // The page is hidden, or has just come back from being hidden or from the computer's sleep.
  private asleep(): boolean {
    const now = Date.now();
    return (
      document.visibilityState === 'hidden' ||
      now - this.backAt < BACK_MS ||
      (this.ticker !== null && now - this.tickAt > TICK_MS + LATE_MS)
    );
  }

  // A connection that died while the page was away is made again only for a pane on screen or
  // in the workspace shown. Every pane reconnecting at once on return would ask for more permits
  // than the control plane gives, for panes nobody is looking at; those are suspended instead.
  private revive(tabId: string): boolean {
    if (!this.asleep() || this.keptIds().has(tabId)) return true;
    this.putAway(tabId, 'slept');
    return false;
  }

  private tilesOf(): Tiles {
    const { item, index } = currentOf(this.model, this.current, this.currentAt);
    if (item === null)
      return { workspaces: [], current: null, index, selected: '', zoom: null, live: new Map() };
    const keys = leaves(item.root).map(keyOf);
    const sel = this.selectedIn.get(item.id);
    const z = this.zoomIn.get(item.id);
    const live = new Map<string, Item>();
    for (const p of this.model.panes) {
      const w = this.model.workspaces[workspaceOf(this.model, p.id)];
      if (w !== undefined) live.set(p.id, w);
    }
    return {
      workspaces: this.model.workspaces,
      current: item,
      index,
      selected: sel !== undefined && keys.includes(sel) ? sel : (keys[0] ?? ''),
      zoom: z !== undefined && keys.length > 1 && keys.includes(z) ? z : null,
      live,
    };
  }

  // A pane that stops being shown while it has the keys, by a change that was not the user's act,
  // is not the user's doing:
  // the keys go to the Workspace and Enter and Space are ignored a moment (focus guard).
  get autoMark(): number {
    return this.autos;
  }

  // Each caller ends it with autoDone in the same task, so no later update of the user's is
  // counted.
  private auto(): void {
    this.autoNext = true;
  }

  private autoDone(): void {
    this.autoNext = false;
  }

  private watchEnds(): void {
    const framed = new Map(this.view.tabs.flatMap((t) => (t.conn !== null ? [[t.id, t]] : [])));
    for (const [id, off] of [...this.watched]) {
      if (framed.has(id)) continue;
      off();
      this.watched.delete(id);
    }
    for (const [id, t] of framed) {
      if (this.watched.has(id) || t.conn === null) continue;
      let away = frameAway(t);
      this.watched.set(
        id,
        t.conn.subscribe(() => {
          const now = this.view.tabs.find((x) => x.id === id);
          const was = away;
          away = now !== undefined && frameAway(now);
          if (was || !away) return;
          this.auto();
          this.update({});
          this.autoDone();
        }),
      );
    }
  }

  private setCurrent(id: string, at: number): void {
    this.currentAt = at;
    if (id === this.current) return;
    this.current = id;
    if (!this.signal.aborted) writeCurrent(this.store, this.userId, id);
  }

  shownTree(narrow: boolean): TreeNode {
    const v = this.view;
    if (narrow || v.layout === 'single') return leaf(narrow ? narrowTab(v) : v.panes[0]);
    const dir = v.layout === 'split' ? 'row' : 'column';
    let w: [number, number] = [5000, 5000];
    if (this.v2) {
      const r = this.root;
      const [a, b] = r?.kind === 'split' && r.dir === dir && r.children.length === 2 ? r.children : [];
      if (a !== undefined && b !== undefined) w = [a.weight, b.weight];
    }
    return split(dir, [leaf(v.panes[0], w[0]), leaf(v.panes[1], w[1])]);
  }

  get currentWorkspace(): string {
    return this.v2 ? this.current : '';
  }

  // The stored workspaces have been read: before that, one that is not here may still exist.
  get loaded(): boolean {
    return this.adopted;
  }

  get workspaceIds(): string[] {
    return this.v2 ? this.model.workspaces.map((w) => w.id) : [];
  }

  // No frame is given the keys, and another device's document never switches the current workspace.
  switchTo(id: string): boolean {
    if (!this.v2 || this.signal.aborted) return false;
    const at = this.model.workspaces.findIndex((w) => w.id === id);
    if (at < 0) return false;
    if (id === this.current) return true;
    this.setCurrent(id, at);
    this.update({});
    return true;
  }

  // What the page's address names. False, with nothing changed, when there is no such workspace; a
  // pane that is not in it is ignored.
  goTo(id: string, paneId: string | null): boolean {
    if (!this.v2 || this.signal.aborted) return false;
    const at = this.model.workspaces.findIndex((w) => w.id === id);
    const w = this.model.workspaces[at];
    if (w === undefined) return false;
    const panes = panesOf(w.root);
    const pane = paneId !== null && panes.includes(paneId) ? paneId : null;
    if (id === this.current && (pane === null || pane === this.tilesOf().selected)) return true;
    this.setCurrent(id, at);
    if (pane !== null) {
      this.selectedIn.set(id, pane);
      if (this.zoomIn.get(id) !== pane) this.zoomIn.delete(id);
    }
    const full = this.view.full !== null && panes.includes(this.view.full) ? this.view.full : null;
    // A framed app can call history.back() too, and the page cannot tell that from the person's
    // press: the keys go to no pane.
    this.auto();
    try {
      this.update({ full });
    } finally {
      this.autoDone();
    }
    return true;
  }

  // Each holder is its own: a drag's end does not end a press still down.
  hold(on: boolean, who = 'press'): void {
    const was = this.holds.size > 0;
    if (on) this.holds.add(who);
    else this.holds.delete(who);
    const now = this.holds.size > 0;
    if (now !== was) this.onHold?.(now);
  }

  setHold(fn: ((on: boolean) => void) | null): void {
    this.onHold = fn;
    if (this.holds.size > 0) fn?.(true);
  }

  private apply(e: Edit, say = true): Refusal | null {
    if (!this.v2 || this.signal.aborted) return 'missing';
    if (!e.ok) {
      if (say) this.tell(REFUSED[e.why]);
      return e.why;
    }
    const next = e.layout;
    const keep = new Set(next.panes.map((p) => p.id));
    const gone = this.view.tabs.filter((t) => !keep.has(t.id));
    this.model = next;
    for (const id of [...this.selectedIn.keys()])
      if (!next.workspaces.some((w) => w.id === id)) this.selectedIn.delete(id);
    for (const id of [...this.zoomIn.keys()])
      if (!next.workspaces.some((w) => w.id === id)) this.zoomIn.delete(id);
    const c = currentOf(next, this.current, this.currentAt);
    this.setCurrent(c.item?.id ?? '', c.index);
    for (const t of gone) {
      t.conn?.close('user');
      if (t.elsewhere === true) writeElsewhere(this.store, this.userId, t.id, false);
    }
    const full = this.view.full !== null && keep.has(this.view.full) ? this.view.full : null;
    const notice = gone.length > 0 && this.view.notice === FULL_NOTICE ? null : this.view.notice;
    prunePages(this.tabStore, this.userId, keep);
    this.update({ tabs: this.view.tabs.filter((t) => keep.has(t.id)), full, notice });
    if (gone.length > 0 && !this.hasFrames()) this.dropLock();
    return null;
  }

  private get root(): TreeNode | null {
    return currentOf(this.model, this.current, this.currentAt).item?.root ?? null;
  }

  // Empty while there is no workspace.
  private get here(): string {
    return currentOf(this.model, this.current, this.currentAt).item?.id ?? '';
  }

  private holdsHere(paneId: string): boolean {
    const root = this.root;
    return root !== null && panesOf(root).includes(paneId);
  }

  // In the workspace shown, and live in another.
  private isAway(paneId: string): boolean {
    return this.holdsHere(paneId) && this.model.workspaces[workspaceOf(this.model, paneId)]?.id !== this.here;
  }

  // A pane of the workspace shown, live or away.
  pick(key: string): void {
    if (key !== '' && !this.isAway(key)) return this.show(key);
    if (this.view.tiles?.zoom != null) this.zoom(null);
    this.select(key);
  }

  select(key: string): void {
    if (!this.v2) return;
    this.selectedIn.set(this.here, key);
    this.update({});
  }

  newWorkspace(): Refusal | null {
    const id = newTabId();
    const why = this.apply(createWorkspaceOp(this.model, id, this.here));
    if (why !== null) return why;
    this.selectedIn.set(id, '');
    this.switchTo(id);
    return null;
  }

  renameWorkspace(id: string, name: string): Refusal | null {
    return this.apply(renameWorkspaceOp(this.model, id, name.trim()), false);
  }

  closeWorkspace(id: string): Refusal | null {
    return this.apply(closeWorkspaceOp(this.model, id));
  }

  moveWorkspace(id: string, to: number): Refusal | null {
    return this.apply(moveWorkspaceOp(this.model, id, to));
  }

  splitPane(paneId: string, side: Side): Refusal | null {
    const at = this.leafIn(paneId);
    const why = this.apply(splitPane(this.model, paneId, side, at));
    if (why !== null || at === undefined) return why;
    this.zoomIn.delete(at);
    this.selectedIn.set(at, '');
    this.update({});
    return null;
  }

  closeLeaf(key: string): Refusal | null {
    if (key === '') return this.apply(closeEmptyOp(this.model, this.here));
    if (this.keysTo?.id === key) this.keysTo = null;
    if (this.view.full === key) this.restore();
    return this.apply(closePaneIn(this.model, key, this.here), false);
  }

  // The workspace whose leaf of the pane an act is about: the one shown, else where it is live.
  private leafIn(paneId: string): string | undefined {
    return this.holdsHere(paneId) ? this.here : this.model.workspaces[workspaceOf(this.model, paneId)]?.id;
  }

  zoom(paneId: string | null): void {
    if (!this.v2) return;
    if (paneId === null) this.zoomIn.delete(this.here);
    else {
      this.zoomIn.set(this.here, paneId);
      this.selectedIn.set(this.here, paneId);
    }
    this.update({});
  }

  resize(path: number[], weights: number[]): Refusal | null {
    return this.apply(resizeSplit(this.model, this.here, path, weights), false);
  }

  evenSizes(key: string): Refusal | null {
    return this.apply(evenSizes(this.model, this.here, key));
  }

  movePane(paneId: string, to: PanePlace): Refusal | null {
    if (!this.v2) return 'missing';
    const here = this.here;
    const from = this.leafIn(paneId);
    let e: Edit;
    let target = here;
    if ('newWorkspace' in to) {
      target = newTabId();
      const at = createWorkspaceOp(this.model, target, here);
      e = at.ok ? fillEmpty(at.layout, paneId, target, from) : at;
    } else if ('workspace' in to) {
      target = to.workspace;
      const t = this.model.workspaces.find((w) => w.id === target);
      e =
        t !== undefined && leaves(t.root).some((x) => x.pane === null)
          ? fillEmpty(this.model, paneId, target, from)
          : movePaneOp(this.model, paneId, { workspace: target }, from);
    } else if ('edge' in to) e = moveToEdge(this.model, paneId, here, to.edge);
    else if ('swap' in to) e = swapLeaves(this.model, here, paneId, to.swap);
    else e = moveBeside(this.model, paneId, here, to.beside, to.side);
    const why = this.apply(e);
    if (why !== null) return why;
    this.zoomIn.delete(here);
    // A pane that goes to another workspace is followed there, so the person sees where it went.
    if ('newWorkspace' in to || 'workspace' in to) {
      if (this.model.workspaces[workspaceOf(this.model, paneId)]?.id === target) this.show(paneId);
      else this.goTo(target, paneId);
      return null;
    }
    if (this.holdsHere(paneId)) this.selectedIn.set(this.here, paneId);
    this.update({});
    return null;
  }

  nudge(paneId: string, side: Side): Refusal | null {
    const root = this.root;
    if (root === null) return 'missing';
    const next = neighbour(root, paneId, side);
    if (next !== null) return this.movePane(paneId, { swap: next });
    if (spansEdge(root, paneId, side)) return 'missing';
    return this.movePane(paneId, { edge: side });
  }

  canNudge(paneId: string, side: Side): boolean {
    const root = this.root;
    if (root === null || leaves(root).length < 2) return false;
    return neighbour(root, paneId, side) !== null || !spansEdge(root, paneId, side);
  }

  get workspaceModel(): Model {
    return this.model;
  }

  setCramped(cramped: boolean): void {
    if (cramped === this.cramped) return;
    this.cramped = cramped;
    this.update({});
  }

  shownPanes(): string[] {
    const v = this.view;
    if (v.full !== null) return [v.full];
    const t = v.tiles;
    if (t === null || t.current === null) return [];
    const keys = leaves(t.current.root).map(keyOf);
    const one = t.zoom !== null ? [t.zoom] : this.narrow || this.cramped ? [t.selected] : keys;
    return one.filter((k) => k !== '' && !this.isAway(k));
  }

  open(
    machineId: string,
    machineAlias: string,
    resource: InventoryItem,
    transport: Transport = 'auto',
  ): Promise<string> {
    const existing = this.tabOf(resource.ref.id);
    if (existing) {
      this.show(existing.id);
      return Promise.resolve(existing.id);
    }
    return this.openFirst(machineId, machineAlias, resource, transport);
  }

  // In the workspace shown: its empty pane, or `at`. Live in another, it is away there from now on.
  openHere(machineId: string, machineAlias: string, resource: InventoryItem, at?: LeafAt): Promise<string> {
    const existing = this.tabOf(resource.ref.id);
    if (!existing) return this.openFirst(machineId, machineAlias, resource, 'auto', at);
    return this.bring(existing.id, at) === 'panes' ? this.refuse() : Promise.resolve(existing.id);
  }

  // The pane live in the workspace shown, which gets a leaf of it where it has none.
  bring(paneId: string, at?: LeafAt): Refusal | null {
    const why = this.apply(bringPane(this.model, paneId, this.here, at));
    if (why === null) this.show(paneId);
    return why;
  }

  private openFirst(
    machineId: string,
    machineAlias: string,
    resource: InventoryItem,
    transport: Transport,
    at?: LeafAt,
  ): Promise<string> {
    const inFlight = this.opening.get(resource.ref.id);
    if (inFlight) return inFlight;
    if (this.full()) return this.refuse();
    const p = this.openNew(machineId, machineAlias, resource, transport, undefined, undefined, at).finally(
      () => this.opening.delete(resource.ref.id),
    );
    this.opening.set(resource.ref.id, p);
    return p;
  }

  // page: an app's first page, which the user chose in this page's own chrome. It goes into the
  // frame's first init and nowhere else: never the stored layout or a request.
  beside(
    tabId: string,
    machineId: string,
    machineAlias: string,
    resource: InventoryItem,
    page?: AppPage,
    side: Side = 'right',
  ): Promise<string> {
    const inFlight = this.besides.get(tabId);
    if (inFlight) return inFlight;
    if (this.full()) return this.refuse();
    const pane = this.view.panes.indexOf(tabId);
    if (!this.v2 && (pane === 0 || pane === 1)) this.setFocus(pane);
    const p = this.openNew(
      machineId,
      machineAlias,
      resource,
      'auto',
      tabId,
      undefined,
      { beside: tabId, side },
      page,
    ).finally(() => this.besides.delete(tabId));
    this.besides.set(tabId, p);
    return p;
  }

  // An open app's pane goes to a page the user chose in this page's own chrome. False when there is
  // no such pane with a frame that took its init.
  appGo(resourceId: string, page: AppPage): boolean {
    const t = this.tabOf(resourceId);
    if (t === undefined || t.idle !== null || t.guest !== undefined || !t.host.isInited) return false;
    t.host.go(page);
    return true;
  }

  // An app's frame origin derives from this page's user, never the owner's ID: it differs from the
  // owner's frame of the same app,
  // and sign-out clears it with the rest.
  openShared(
    share: ShareItem,
    names: { label: string; machine: string; owner: string },
    here = false,
  ): Promise<string> {
    // The document keeps one pane per shared resource, so a second would be shown but never saved.
    const same = this.view.tabs.find((t) => t.guest?.shareId === share.id);
    const existing = !this.v2
      ? same
      : (same ??
        this.view.tabs.find(
          (t) => t.guest !== undefined && t.ref.id === share.resource && t.machineId === share.machine_id,
        ));
    const gives =
      this.v2 &&
      existing !== undefined &&
      (accessEnded(existing) ||
        (existing.guest?.shareId !== share.id &&
          (existing.idle !== null || ROLE_RANK[share.role] > ROLE_RANK[existing.guest?.role ?? share.role])));
    if (existing !== undefined && here && this.bring(existing.id) === 'panes') return this.refuse();
    if (existing !== undefined && !gives) {
      this.show(existing.id);
      return Promise.resolve(existing.id);
    }
    const key = `share:${share.id}`;
    const inFlight = this.opening.get(key);
    if (inFlight) return inFlight;
    const app = share.role === 'app.user';
    if (app && (!share.resource.startsWith('app_') || share.upstream === undefined))
      return Promise.reject(new Error('This app is not on its machine right now.'));
    if (!app && !share.resource.startsWith('trm_'))
      return Promise.reject(new Error('This share cannot be opened.'));
    if (this.full()) return this.refuse();
    const p = this.openNew(
      share.machine_id,
      names.machine,
      shareItem(share, names.label),
      'auto',
      undefined,
      guestInfo(share, names.owner),
      existing === undefined ? undefined : { replace: existing.id },
    ).finally(() => this.opening.delete(key));
    this.opening.set(key, p);
    return p;
  }

  // The model's panes count too: a pane past the cap would be closed unsaid.
  full(): boolean {
    const have = this.v2 ? Math.max(this.view.tabs.length, paneCount(this.model)) : this.view.tabs.length;
    return have + this.opening.size + this.besides.size >= MAX_TABS;
  }

  private refuse(): Promise<string> {
    this.update({ notice: FULL_NOTICE });
    return Promise.reject(new WorkspaceFull());
  }

  tell(notice: string): void {
    if (!this.signal.aborted) this.update({ notice });
  }

  dismissNotice(): void {
    if (this.view.notice !== null) this.update({ notice: null });
  }

  setEngines(fn: ((machineId: string) => string | undefined) | null): void {
    this.engineOf = fn;
  }

  setRefetch(fn: ((machineId: string | null) => void) | null): void {
    this.refetch = fn;
    const owed = [...this.owed];
    this.owed.clear();
    for (const [key, since] of owed) this.ask(key, since);
  }

  private ask(key: string, since: number): void {
    if ((this.asked.get(key) ?? 0) >= since) return;
    if (this.refetch === null) {
      this.owed.set(key, Math.max(this.owed.get(key) ?? 0, since));
      return;
    }
    this.asked.set(key, since);
    this.refetch(key === '' ? null : key);
  }

  private tabOf(resourceId: string): Tab | undefined {
    const v = this.view;
    const on = v.tabs.filter((t) => t.ref.id === resourceId);
    if (this.v2) {
      return on.find((t) => this.holdsHere(t.id)) ?? on[0];
    }
    const other = v.focus === 0 ? 1 : 0;
    return on.find((t) => t.id === v.panes[v.focus]) ?? on.find((t) => t.id === v.panes[other]) ?? on[0];
  }

  // Two pages that open one terminal, or open one app, before either has read the other's document
  // give its pane the same ID: with two, the merge would drop a terminal's, and with it a live frame
  // and what was typed there, and would keep an app twice, the other page's copy never connected.
  // An app opened beside another pane is meant as one more, so it has an ID of its own.
  // Never an ID this page had before, or a close stored elsewhere would close a pane opened again.
  private idFor(machineId: string, ref: ResourceRef, one: boolean): string {
    if (!this.v2 || !one) return newTabId();
    return freshId(
      `${machineId}/${ref.id}`,
      new Set([...this.had, ...this.model.panes.map((p) => p.id), ...this.model.workspaces.map((w) => w.id)]),
    );
  }

  private async openNew(
    machineId: string,
    machineAlias: string,
    resource: InventoryItem,
    transport: Transport,
    after?: string,
    guest?: GuestInfo,
    place?: PlaceAt,
    page?: AppPage,
  ): Promise<string> {
    const one = guest === undefined && (resource.ref.kind === 'terminal' || after === undefined);
    const id = this.idFor(machineId, resource.ref, one);
    const framed = await this.frame(machineId, resource, transport, id, () => true, guest, page);
    if (framed === null) throw new DOMException('the open was given up', 'AbortError');
    // Another page's pane of this resource, adopted meanwhile, whatever its ID.
    const there =
      this.v2 && one
        ? this.view.tabs.find(
            (t) => t.guest === undefined && t.machineId === machineId && t.ref.id === resource.ref.id,
          )
        : undefined;
    if (there !== undefined) {
      framed.conn.close('user');
      if (!this.hasFrames()) this.dropLock();
      this.show(there.id);
      return there.id;
    }
    this.had.add(id);
    const tab: FramedTab = {
      id,
      seq: ++this.seq,
      machineId,
      machineAlias,
      ref: resource.ref,
      label: resource.label,
      idle: null,
      item: resource,
      ...(guest === undefined ? {} : { guest }),
      ...framed,
    };
    const tabs = [...this.view.tabs];
    const at = after === undefined ? -1 : tabs.findIndex((t) => t.id === after);
    tabs.splice(at < 0 ? tabs.length : at + 1, 0, tab);
    if (this.v2) {
      // Placed in the model in the same update as the tab, so no tab is ever drawn without its
      // pane.
      const placed = this.place(tab, place);
      if (!placed.ok) {
        framed.conn.close('user');
        if (!this.hasFrames()) this.dropLock();
        this.tell(REFUSED[placed.why]);
        throw new WorkspaceFull();
      }
      this.model = placed.layout;
      const old = place !== undefined && 'replace' in place ? place.replace : null;
      const gone = old === null ? undefined : tabs.find((t) => t.id === old);
      if (gone !== undefined) {
        tabs.splice(tabs.indexOf(gone), 1);
        gone.conn?.close('user');
        if (this.keysTo?.id === gone.id) this.keysTo = null;
      }
      this.update({ tabs, full: this.view.full === old ? null : this.view.full });
      this.show(id);
      return id;
    }
    this.update({ tabs });
    this.show(id);
    return id;
  }

  private place(t: Tab, at: PlaceAt | undefined): Edit {
    if (!MINTED_MACHINE.test(t.machineId)) return { ok: false, why: 'missing' };
    const share = t.guest === undefined ? {} : { share_id: t.guest.shareId };
    const doc: PaneDoc =
      t.ref.kind === 'app'
        ? { id: t.id, machine_id: t.machineId, kind: 'app', ref: t.ref.id, ...share }
        : { id: t.id, machine_id: t.machineId, kind: 'terminal', ref: t.ref.id, ...share };
    if (at !== undefined && 'replace' in at) {
      const there = replacePane(this.model, at.replace, doc);
      if (there.ok) return there;
    } else if (at !== undefined) {
      const beside = 'beside' in at && at.beside !== '' ? this.leafIn(at.beside) : this.here;
      const there = insertPane(this.model, doc, beside ?? this.here, at);
      if (there.ok) return there;
    }
    const o = openPane(this.model, doc, this.here, newTabId());
    return o.ok ? { ok: true, layout: o.layout } : o;
  }

  private async frame(
    machineId: string,
    resource: InventoryItem,
    transport: Transport,
    tabId: string,
    wanted: () => boolean = () => true,
    guest?: GuestInfo,
    page?: AppPage,
  ): Promise<{ conn: ResourceConnection; host: FrameHost } | null> {
    const closed = () => new DOMException('the workspace was closed (signed out)', 'AbortError');
    if (this.signal.aborted) throw closed();
    const ids = { cpOrigin: this.cfg.cpOrigin, userId: this.userId, machineId, resourceId: resource.ref.id };
    const origin = await resourceOrigin(ids, this.cfg.originSuffix, this.cfg.originPort);
    const core = resource.ref.kind === 'app' ? await originCore(ids) : null;
    if (this.signal.aborted) throw closed();
    this.framing++;
    try {
      // The lem-frames lock first: a clear under way ends before this origin is taken off the
      // pending list and framed, and none starts while it is held.
      this.update({ waiting: this.view.waiting + 1 });
      try {
        await this.holdLock();
      } finally {
        this.update({ waiting: this.view.waiting - 1 });
      }
      // Signed out while it waited: sign-out already moved the recorded origins to pending, so
      // framing this one now would leave its data behind.
      if (this.signal.aborted) {
        if (this.view.tabs.length === 0) this.dropLock();
        throw closed();
      }
      if (!wanted()) return null;
      if (core !== null) {
        // Recorded before the frame exists, so sign-out clears it. Nothing is awaited from the
        // check above to the frame.
        const entry = { user_id: this.userId, core };
        recordOrigin(localStorage, entry);
        // An ended share's tidy in another tab, judging by an older list, then leaves it alone.
        markFramed(localStorage, entry);
        unpend(localStorage, entry);
      }
      const kind = resource.ref.kind;
      // The user's own terminal, opened as its owner: the one kind of frame that is handed this
      // browser's push subscription. It rests on every machine that is not a guest's being this
      // user's own: an account with more than one member must compare the machine's owner too.
      const host = new FrameHost(kind, origin, FrameHost.title(kind, resource.label), guest === undefined);
      let first = page;
      if (kind === 'app') {
        const key = pageKey(this.userId, tabId, resource.ref.id);
        first ??= readPage(this.tabStore, key, origin);
        host.onAt = (at) => {
          if (!this.signal.aborted) keepPage(this.tabStore, key, at);
        };
      }
      const engineVersion = guest === undefined ? this.engineOf?.(machineId) : undefined;
      const conn = new ResourceConnection({
        cpOrigin: this.cfg.cpOrigin,
        build: this.cfg.build,
        userId: this.userId,
        machineId,
        engineVersion,
        resource,
        api: this.api,
        signaling: this.signaling,
        host,
        limiter: this.limiter,
        transport,
        liveness: true,
        queue: this.queue,
        ...(this.lock === undefined ? {} : { lock: forMachine(this.lock, machineId, guest !== undefined) }),
        shown: () => this.shown && this.onScreen().includes(tabId),
        revive: () => this.revive(tabId),
        // A guest's terminal never gets program copies.
        ...(guest === undefined ? { copy: this.copy } : { guest: { shareId: guest.shareId } }),
        rows: () => newRendererOn(this.cfg.staging),
        ...(kind === 'terminal' && guest === undefined && this.screens !== undefined
          ? { screen: this.screens.of(machineId, resource.ref.id) }
          : {}),
        ...(kind === 'app' ? first : {}),
      });
      return { conn, host };
    } finally {
      this.framing--;
    }
  }

  // A connection to a machine of the user's own in which none of its terminals is open, for what
  // the machine itself is asked (runtime/machine-channel.ts). Its permit lists the machine's agent
  // sessions and opens nothing: terminal, any of its own, only lends the frame its origin. It keeps
  // nothing in the browser, so sign-out has nothing of it to clear and it takes no part in the
  // frames' lock.
  async machineConnection(
    machineId: string,
    terminal: TerminalItem,
    revive: () => boolean,
  ): Promise<MachineConnection | null> {
    const ids = {
      cpOrigin: this.cfg.cpOrigin,
      userId: this.userId,
      machineId,
      resourceId: terminal.ref.id,
    };
    const origin = await resourceOrigin(ids, this.cfg.originSuffix, this.cfg.originPort);
    if (this.signal.aborted) return null;
    const host = new FrameHost('machine', origin, FrameHost.title('machine', ''));
    const lock = this.lock === undefined ? {} : { lock: forMachine(this.lock, machineId) };
    const conn = new ResourceConnection({
      cpOrigin: this.cfg.cpOrigin,
      build: this.cfg.build,
      userId: this.userId,
      machineId,
      engineVersion: this.engineOf?.(machineId),
      resource: terminal,
      api: this.api,
      signaling: this.signaling,
      host,
      limiter: this.machineLimiter,
      transport: 'auto',
      list: { load: () => this.queue.loadUnseen() },
      ...lock,
      revive,
    });
    return { conn, host, ...lock };
  }

  wantsKeys(now: number = performance.now()): string | null {
    const k = this.keysTo;
    return k !== null && now - k.at < KEYS_WAIT_MS ? k.id : null;
  }

  gaveKeys(): void {
    this.keysTo = null;
  }

  dropKeys(): void {
    this.keysTo = null;
  }

  show(tabId: string): void {
    this.keysTo = { id: tabId, at: performance.now() };
    if (this.v2) {
      const i = workspaceOf(this.model, tabId);
      const w = this.model.workspaces[i];
      if (w === undefined) {
        this.update({});
        return;
      }
      this.setCurrent(w.id, i);
      this.selectedIn.set(w.id, tabId);
      const z = this.zoomIn.get(w.id);
      if (z !== undefined && z !== tabId) this.zoomIn.delete(w.id);
      this.update({ full: this.view.full === null ? null : tabId });
      return;
    }
    const v = this.view;
    const away = v.focus === 0 ? 1 : 0;
    if (this.narrow && v.layout !== 'single' && v.panes[away] === tabId) {
      this.update({ focus: away, full: v.full === null ? null : tabId });
      return;
    }
    const panes: [string | null, string | null] = [...this.view.panes];
    const other = this.view.focus === 0 ? 1 : 0;
    if (panes[other] === tabId) panes[other] = panes[this.view.focus] ?? null;
    panes[this.view.focus] = tabId;
    this.update({ panes, full: this.view.full === null ? null : tabId });
  }

  maximize(tabId: string): void {
    if (!this.view.tabs.some((t) => t.id === tabId)) return;
    if (this.v2 ? !this.shownPanes().includes(tabId) : !this.view.panes.includes(tabId)) this.show(tabId);
    this.update({ full: tabId });
  }

  restore(): void {
    if (this.view.full !== null) this.update({ full: null });
  }

  setFocus(focus: 0 | 1): void {
    if (this.view.layout === 'single' && focus !== 0) return;
    this.update({ focus });
  }

  setLayout(layout: Layout): void {
    const v = this.view;
    if (layout === v.layout) return;
    if (layout === 'single') {
      const kept = v.full ?? v.panes[v.focus] ?? v.panes[v.focus === 0 ? 1 : 0];
      this.update({ layout, panes: [kept, null], focus: 0 });
    } else if (v.layout === 'single') this.update({ layout, focus: 0 });
    else this.update({ layout });
  }

  cycleLayout(): void {
    this.setLayout(nextLayout(this.view.layout));
  }

  setRail(rail: boolean): void {
    if (rail === this.view.rail) return;
    if (!this.signal.aborted) writeRail(this.store, this.userId, rail);
    this.update({ rail });
  }

  setNarrow(narrow: boolean): void {
    if (narrow === this.narrow && this.sized) return;
    this.narrowAt = this.sized && narrow ? Date.now() : -Infinity;
    this.sized = true;
    this.narrow = narrow;
    if (narrow) this.restore();
    this.refresh();
  }

  setShown(shown: boolean): void {
    this.shown = shown;
    this.refresh();
  }

  elsewhere(tabId: string): void {
    const t = this.view.tabs.find((x) => x.id === tabId);
    if (t === undefined || t.elsewhere === true || this.signal.aborted) return;
    t.conn?.close('user');
    const away: IdleTab = {
      id: t.id,
      seq: t.seq,
      machineId: t.machineId,
      machineAlias: t.machineAlias,
      ref: t.ref,
      label: t.label,
      ...(t.guest === undefined ? {} : { guest: t.guest }),
      elsewhere: true,
      idle: t.idle === null ? 'ready' : t.idle,
      item: t.item,
      since: t.idle === null ? stamp() : t.since,
      conn: null,
      host: null,
    };
    writeElsewhere(this.store, this.userId, t.id, true);
    this.update({ tabs: this.view.tabs.map((x) => (x.id === tabId ? away : x)) });
    if (!this.hasFrames()) this.dropLock();
  }

  useHere(tabId: string): void {
    const t = this.view.tabs.find((x) => x.id === tabId);
    if (t === undefined || t.elsewhere !== true || t.idle === null) return;
    writeElsewhere(this.store, this.userId, t.id, false);
    this.keysTo = { id: tabId, at: performance.now() };
    const here: IdleTab = { ...t };
    delete here.elsewhere;
    this.update({ tabs: this.view.tabs.map((x) => (x.id === tabId ? here : x)) });
    if (here.guest !== undefined && this.lastShared !== null) this.reconcileShares(this.lastShared, false);
  }

  close(tabId: string, reason: 'user' | 'signout' = 'user'): void {
    const tab = this.view.tabs.find((t) => t.id === tabId);
    if (!tab) return;
    if (this.keysTo?.id === tabId) this.keysTo = null;
    if (this.v2 && reason === 'user') {
      this.apply(closePaneOp(this.model, tabId), false);
      return;
    }
    tab.conn?.close(reason);
    if (tab.elsewhere === true && reason === 'user') writeElsewhere(this.store, this.userId, tabId, false);
    const tabs = this.view.tabs.filter((t) => t.id !== tabId);
    if (reason === 'user') prunePages(this.tabStore, this.userId, new Set(tabs.map((t) => t.id)));
    const panes = this.view.panes.map((p) => (p === tabId ? null : p)) as [string | null, string | null];
    const notice = this.view.notice === FULL_NOTICE ? null : this.view.notice;
    this.update({ tabs, panes, full: this.view.full === tabId ? null : this.view.full, notice });
    if (!this.hasFrames()) this.dropLock();
  }

  closeAll(): void {
    this.ended.abort();
    for (const t of [...this.view.tabs]) this.close(t.id, 'signout');
    this.dropLock();
    this.copy.close();
  }

  // Framed tabs are left as they are: a direct connection outlives its machine's control channel.
  // A close rests on a read made after the tab was adopted: an earlier one may predate a resource
  // opened on another device,
  // and closing here would be written back over that device's tab.
  reconcile(inv: InventoryState): void {
    this.lastInv = inv;
    this.screens?.listed(inv);
    if (inv.machines.state !== 'ok' || this.signal.aborted) return;
    const machines = inv.machines.value;
    const gone: string[] = [];
    const wanted = new Map<string, number>();
    const goneIf = (t: IdleTab, read: number, key: string): Tab => {
      if (read > t.since) {
        gone.push(t.id);
        return t;
      }
      wanted.set(key, Math.max(wanted.get(key) ?? 0, t.since));
      return t.idle === 'unchecked' ? t : { ...t, idle: 'unchecked' };
    };
    let changed = false;
    const tabs = this.view.tabs.map((t): Tab => {
      if (t.guest !== undefined) return t;
      const m = machines.find((x) => x.machine_id === t.machineId);
      const list = inv.resources[t.machineId];
      const listed =
        list?.state === 'ok'
          ? list.value.resources.find((r) => r.ref.id === t.ref.id && r.ref.kind === t.ref.kind)
          : undefined;
      const names = { machineAlias: m?.alias ?? t.machineAlias, label: listed?.label ?? t.label };
      let next: Tab;
      // The frame's origin does not follow: it is the resource's ID, never its label.
      if (t.idle === null) {
        next = { ...t, ...names };
        if (names.label !== t.label)
          t.host.el.setAttribute('title', FrameHost.title(t.ref.kind, names.label));
      } else if (m === undefined || m.status !== 'active') next = goneIf(t, inv.machinesRead, '');
      else if (!m.online) next = { ...t, ...names, idle: 'offline' };
      else if (list === undefined || list.state === 'loading')
        next = { ...t, ...names, idle: t.idle === 'offline' ? 'unchecked' : t.idle };
      else if (list.state === 'error') next = { ...t, ...names, idle: 'unknown' };
      else if (listed === undefined || !canOpen(m, listed))
        next = goneIf({ ...t, ...names }, inv.read[t.machineId] ?? 0, t.machineId);
      else next = { ...t, ...names, idle: 'ready', item: listed };
      if (
        next.machineAlias === t.machineAlias &&
        next.label === t.label &&
        next.idle === t.idle &&
        next.item === t.item
      )
        return t;
      changed = true;
      return next;
    });
    if (changed || gone.length > 0) this.auto();
    try {
      if (changed) this.update({ tabs });
      for (const id of gone) this.close(id);
    } finally {
      this.autoDone();
    }
    for (const [key, since] of wanted) this.ask(key, since);
  }

  // A share's pane connects only when that very share is listed active for the very resource it
  // names,
  // so a forged share_id in a document opens nothing. Never closed here: the user removes it.
  reconcileShares(shared: Loaded<ShareItem[]>, auto = true): void {
    this.lastShared = shared;
    if (!this.v2 || shared.state !== 'ok' || this.signal.aborted) return;
    let changed = false;
    const tabs = this.view.tabs.map((t): Tab => {
      if (t.guest === undefined || t.idle === null || t.elsewhere === true) return t;
      const next = this.byShare(t, shared.value);
      if (next !== t) changed = true;
      return next;
    });
    if (!changed) return;
    if (auto) this.auto();
    this.update({ tabs });
    this.autoDone();
  }

  // What the list of what is shared with the user makes of a share's pane that has no frame;
  // the same object when nothing changes.
  private byShare(t: IdleTab, shared: readonly ShareItem[]): Tab {
    const s = shared.find((x) => x.id === t.guest?.shareId);
    const fits =
      s !== undefined &&
      s.machine_id === t.machineId &&
      s.resource === t.ref.id &&
      isAppShare(s) === (t.ref.kind === 'app') &&
      (t.ref.kind === 'app') === (s.role === 'app.user');
    let next: Tab;
    if (s === undefined || !fits) next = t.idle === 'ended' ? t : { ...t, idle: 'ended' };
    else if (s.state === 'active' && (!isAppShare(s) || s.upstream !== undefined)) {
      const label = resourceName(s);
      next = {
        ...t,
        idle: 'ready',
        item: shareItem(s, label),
        label,
        machineAlias: ownersMachine(s),
        guest: guestInfo(s, ownerName(s)),
      };
    } else if (s.state === 'active') {
      next = t.idle === 'offline' ? t : { ...t, idle: 'offline' };
    } else if (isPending(s)) {
      next = t.idle === 'pending' ? t : { ...t, idle: 'pending' };
    } else next = t.idle === 'ended' ? t : { ...t, idle: 'ended' };
    const same =
      next.idle === t.idle &&
      next.label === t.label &&
      next.machineAlias === t.machineAlias &&
      JSON.stringify(next.guest) === JSON.stringify(t.guest) &&
      JSON.stringify(next.item) === JSON.stringify(t.item);
    return same ? t : next;
  }

  private onScreen(): readonly (string | null)[] {
    const v = this.view;
    if (this.v2) return this.shownPanes();
    if (v.full !== null) return [v.full];
    return v.layout === 'single' || this.narrow ? [narrowTab(v)] : v.panes;
  }

  // On screen, it would be started by wake.
  private wakes(t: Tab): t is IdleTab {
    return t.idle === 'ready' && t.elsewhere !== true && !this.heldAfterCrash(t) && t.suspended !== 'asked';
  }

  private wake(): void {
    if (!this.shown || this.signal.aborted) return;
    const v = this.view;
    for (const id of this.onScreen()) {
      const t = v.tabs.find((x) => x.id === id);
      if (t !== undefined && this.wakes(t) && !this.activating.has(t.id)) void this.activate(t);
    }
  }

  heldAfterCrash(t: Tab): boolean {
    return t.idle === 'ready' && this.held?.has(t.id) === true;
  }

  // The user's own press on Resume, of a pane held after a crash or one they suspended.
  resume(tabId: string): void {
    if (this.signal.aborted) return;
    if (this.held?.delete(tabId) === true) {
      this.update({});
      return;
    }
    const t = this.view.tabs.find((x) => x.id === tabId);
    if (t === undefined || !this.parked(t)) return;
    if (!this.limiter.take(resourceKey(t.machineId, t.ref.id))) return;
    // No longer the person's to resume: on screen, it connects as any suspended pane does.
    const next: Tab = { ...t };
    delete next.suspended;
    this.update({ tabs: this.view.tabs.map((x) => (x.id === tabId ? next : x)) });
  }

  private async activate(t: IdleTab): Promise<void> {
    const item = t.item;
    if (item === null) return;
    this.activating.add(t.id);
    try {
      const framed = await this.frame(
        t.machineId,
        item,
        t.relayOnly === true ? 'relay' : 'auto',
        t.id,
        () => this.view.tabs.some((x) => x.id === t.id && x.idle !== 'ended'),
        t.guest,
      );
      const now = this.view.tabs.find((x) => x.id === t.id);
      if (
        framed === null ||
        now === undefined ||
        now.idle === null ||
        now.idle === 'ended' ||
        now.elsewhere === true
      ) {
        framed?.conn.close('user');
        if (!this.hasFrames()) this.dropLock();
        return;
      }
      const tab: FramedTab = { ...now, idle: null, item, ...framed };
      delete tab.suspended;
      delete tab.relayOnly;
      this.update({ tabs: this.view.tabs.map((x) => (x.id === t.id ? tab : x)) });
    } catch {
      // Signed out meanwhile: closeAll has removed the tab.
    } finally {
      this.activating.delete(t.id);
    }
  }

  private hasFrames(): boolean {
    return this.framing > 0 || this.view.tabs.some((t) => t.idle === null);
  }

  toDoc(): WorkspaceDoc {
    const v = this.view;
    return sanitize({
      v: 1,
      tabs: v.tabs
        .filter((t) => t.guest === undefined)
        .map((t) =>
          t.ref.kind === 'app'
            ? { id: t.id, machine_id: t.machineId, kind: 'app', ref: t.ref.id }
            : { id: t.id, machine_id: t.machineId, kind: 'terminal', ref: t.ref.id },
        ),
      layout: v.layout,
      panes: [v.panes[0] ?? '', v.panes[1] ?? ''],
      focus: v.focus,
    });
  }

  adopt(doc: WorkspaceDoc): void {
    if (this.signal.aborted) return;
    this.auto();
    try {
      this.take(doc);
    } finally {
      this.autoDone();
    }
    if (this.lastInv !== null) this.reconcile(this.lastInv);
  }

  toLayout(): Model {
    return this.model;
  }

  adoptLayout(l: Model, selected?: string | null): void {
    if (this.signal.aborted) return;
    this.adopted = true;
    // Where a merge left the current workspace out, the user goes with the pane they were at.
    const at = this.view.tiles?.selected ?? '';
    const kept = l.workspaces.some((w) => w.id === this.current);
    const to = kept || at === '' ? -1 : workspaceOf(l, at);
    const home = l.workspaces[to];
    if (home !== undefined) {
      this.selectedIn.set(home.id, at);
      if (this.zoomIn.get(home.id) !== at) this.zoomIn.delete(home.id);
      this.setCurrent(home.id, to);
    }
    this.model = l;
    let focus = this.view.focus;
    if (selected !== undefined && selected !== null) {
      const i = project(l, this.current, this.currentAt, 0).doc.panes.indexOf(selected);
      if (i === 0 || i === 1) focus = i;
    }
    const p = project(l, this.current, this.currentAt, focus);
    this.setCurrent(p.current, p.index);
    this.auto();
    try {
      this.take(p.doc, p.shares);
    } finally {
      this.autoDone();
    }
    if (this.lastInv !== null) this.reconcile(this.lastInv);
    if (this.lastShared !== null) this.reconcileShares(this.lastShared);
  }

  asLayout(): SyncedDoc<Model> {
    return {
      toDoc: () => this.toLayout(),
      adopt: (l, selected) => this.adoptLayout(l, selected),
      subscribe: this.subscribe,
      signal: this.signal,
      tell: (notice) => this.tell(notice),
    };
  }

  private take(doc: WorkspaceDoc, shares?: ReadonlyMap<string, string>): void {
    const d = sanitize(doc);
    const since = stamp();
    const have = new Map(this.view.tabs.map((t) => [t.id, t]));
    for (const k of d.tabs) this.had.add(k.id);
    const tabs: Tab[] = d.tabs.map((k): Tab => {
      const t = have.get(k.id);
      const share = shares?.get(k.id);
      if (
        t !== undefined &&
        t.ref.id === k.ref &&
        t.machineId === k.machine_id &&
        (shares === undefined || t.guest?.shareId === share)
      )
        return t;
      const kind = k.kind === 'app' ? 'app' : 'terminal';
      return {
        id: k.id,
        seq: ++this.seq,
        machineId: k.machine_id,
        machineAlias: PLACEHOLDER.alias,
        ref: { kind, id: k.ref },
        label: PLACEHOLDER[k.kind],
        ...(share === undefined ? {} : { guest: guestUnknown(share, kind) }),
        ...(readElsewhere(this.store, this.userId, k.id) ? { elsewhere: true as const } : {}),
        idle: 'unchecked',
        item: null,
        since,
        conn: null,
        host: null,
      };
    });
    // A pane that comes later (another device's layout, the user's own opening) was not what the
    // stopped page ran, and neither was one that is in use elsewhere.
    if (this.afterCrash && this.held === null)
      this.held = new Set(
        tabs
          .filter(
            (t) => !have.has(t.id) && t.guest !== undefined && t.ref.kind === 'app' && t.elsewhere !== true,
          )
          .map((t) => t.id),
      );
    const guests = shares === undefined ? this.view.tabs.filter((t) => t.guest !== undefined) : [];
    tabs.push(...guests.slice(0, Math.max(0, MAX_TABS - tabs.length)));
    const kept = new Set(tabs);
    const gone = this.view.tabs.filter((t) => !kept.has(t));
    const ids = new Set(tabs.map((t) => t.id));
    pruneElsewhere(this.store, this.userId, ids);
    prunePages(this.tabStore, this.userId, ids);
    const isGuest = (id: string | null) => id !== null && guests.some((t) => t.id === id && kept.has(t));
    const here = this.view.panes;
    const panes: [string | null, string | null] = [
      d.panes[0] || (isGuest(here[0]) ? here[0] : null),
      d.layout === 'single'
        ? null
        : d.panes[1] || (isGuest(here[1]) && here[1] !== d.panes[0] ? here[1] : null),
    ];
    const full = this.view.full !== null && panes.includes(this.view.full) ? this.view.full : null;
    this.update({ tabs, panes, layout: d.layout, focus: d.focus, full });
    for (const t of gone) t.conn?.close('user');
    if (gone.length > 0 && !this.hasFrames()) this.dropLock();
  }

  private holdLock(): Promise<void> {
    if (this.locked !== null) return this.locked;
    if (!('locks' in navigator)) return Promise.resolve();
    let release: () => void = () => {};
    const held = new Promise<void>((r) => (release = r));
    this.releaseLock = release;
    this.locked = new Promise<void>((granted) => {
      void navigator.locks
        .request(FRAMES_LOCK, { mode: 'shared' }, () => {
          granted();
          return held;
        })
        .catch(() => granted());
    });
    return this.locked;
  }

  private dropLock(): void {
    const r = this.releaseLock;
    this.releaseLock = null;
    this.locked = null;
    r?.();
  }
}
