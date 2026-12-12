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
 * Workspaces (ADR-0015 §3.1; today's one Workspace until step 3's tiling):
 * the resources open in this tab, each in its own frame, as
 * tabs in one pane or two (side by side or one above the other). While it
 * has frames, the tab holds the shared Web Lock lem-frames (ADR-0003 §9.4),
 * which sign-out waits on.
 *
 * A tab is not its resource: two tabs can show one app, each with its own
 * frame and connection (beside()). Opening a resource from a list still
 * shows its tab when it has one (open()).
 *
 * The same on every device: the control plane keeps the tabs, the panes,
 * the layout and the focus as one document per user (toDoc, adopt;
 * runtime/workspace-sync.ts reads and writes it). Tabs adopted from it come
 * without a frame ("idle"), and nothing connects until the inventory has
 * confirmed the resource (reconcile) and the tab is shown in a pane while
 * the workspace page is shown (setShown): a reload costs one connection per
 * pane shown, not one per tab. On a narrow screen (setNarrow) one pane is
 * shown, the focused one, whatever the layout, and the layout is left as it
 * is for wider screens. Only the rail's state stays in this browser
 * (runtime/persist.ts).
 *
 * Version 2 (the default; opts.panes false is version 1): what is kept is the
 * workspaces model of ADR-0015 §4 (toLayout, adoptLayout; layout/). The
 * view above is its current workspace on this device (kept in this
 * browser, persist.ts), and every change made in the view is folded into
 * the model (layout/today.ts). A guest's tab is a pane like any other, its
 * share named in it (§8: shared panes are synced): adopted on another
 * device, it waits for Shared with me (reconcileShares) as an own tab waits
 * for the inventory, connects only through an active share of that very
 * resource, and is never closed by a read (§8.2: "Access ended"). Version 1
 * cannot say "through a share", so there a guest's tab stays this page's.
 * The current workspace can be switched (switchTo); another device's
 * document waits while the page holds (hold: a press, a drag).
 *
 * A tab adopted from the document is closed by reconcile (its resource or
 * machine gone) only on an inventory read made after it was adopted: one
 * read earlier may predate the resource (opened on another device a moment
 * ago), and a close here would be written back over that device's tab.
 * Until a later read says, it stays unchecked, and that read is asked for
 * (setRefetch).
 *
 * At most MAX_TABS tabs: an open past that is refused (WorkspaceFull) and
 * the workspace says why (notice); none is dropped quietly.
 */

import { originCore, resourceOrigin } from '@lem/runtime/lem-label.js';
import type { Api } from '@/api/client';
import type { Signaling } from '@/api/signaling';
import type {
  InventoryItem,
  MachineSummary,
  ResourceListResponse,
  ResourceRef,
  ShareItem,
  ShareRole,
  Transport,
} from '@/api/types';
import type { Loaded } from '@/app-context';
import type { DashboardConfig } from '@/lib/config';
import { canOpen } from '@/lib/open-resource';
import { isAppShare, isPending, ownerName, ownersMachine, resourceName } from '@/lib/sharing';
import { stamp } from '@/lib/stamp';
import { markFramed, recordOrigin } from '@/session/origins';
import { FRAMES_LOCK, unpend } from '@/session/signout';
import { FrameHost } from './frame-host';
import {
  MAX_WORKSPACES,
  MINTED_MACHINE,
  leaf,
  leaves,
  split,
  workspaceOf,
  type Item,
  type Layout as Model,
  type PaneDoc,
  type TreeNode,
} from './layout/model';
import {
  closeEmpty as closeEmptyOp,
  closePane as closePaneOp,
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
import { ProgramCopy } from './program-copy';
import { MAX_TABS, newTabId, sanitize, type WorkspaceDoc } from './workspace-doc';
import { V2 } from './workspace-format';
import type { SyncedDoc } from './workspace-sync';
import { ReconnectLimiter } from './reconnect';
import { ResourceConnection } from './connection';

interface TabBase {
  /** The tab's own ID: two tabs on one resource have two. */
  id: string;
  /** Creation order: the order of the frame slots, which never changes. */
  seq: number;
  machineId: string;
  /** As last known (the inventory updates it); a placeholder until it has. */
  machineAlias: string;
  ref: ResourceRef;
  /** As last known (the inventory updates it); a placeholder until it has. */
  label: string;
  /** Set on a terminal or app another user shares with this one (Shared
   * with me): it connects as a guest, through the share. */
  guest?: GuestInfo;
  /** Open in its own tab (ADR-0014 §13): the pane keeps its place with no
   * frame and no connection until Use here. Kept in this browser
   * (persist.ts, elsewhereKey), so a reload does not connect it again. */
  elsewhere?: true;
}

/** A shared terminal's or app's tab: which share it opens, with which
 * role, whose. */
export interface GuestInfo {
  shareId: string;
  role: ShareRole;
  /** The owner's name, as the control plane knows it (display text). */
  ownerName: string;
  /** The owner's account: presence calls them "owner". */
  ownerId: string;
  /** How the owner signed in, and their email when the provider verified
   * it (display text): who this is, beside the owner's chosen name. */
  ownerProvider?: string;
  ownerEmail?: string;
}

/** A share's resource as its frame is made: an app's port and family from
 * the share (without them nothing opens), a terminal as running. */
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

/** Whose a share is, and the role it gives, as its pane says it. */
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

/** A share's pane adopted from the document, before Shared with me says
 * whose it is: the least it can be (an app's one role; a terminal "View
 * only", never more than it may turn out to be), no owner named. */
function guestUnknown(shareId: string, kind: ResourceRef['kind']): GuestInfo {
  return {
    shareId,
    role: kind === 'app' ? 'app.user' : 'terminal.viewer',
    ownerName: PLACEHOLDER.alias,
    ownerId: '',
  };
}

/** A tab with its frame and connection. */
export interface FramedTab extends TabBase {
  idle: null;
  /** The resource as it was framed. */
  item: InventoryItem;
  conn: ResourceConnection;
  host: FrameHost;
}

/**
 * Why a kept tab has no frame yet:
 *   unchecked  the inventory has not said yet
 *   ready      confirmed: it connects when shown
 *   offline    its machine is not online: it waits for the machine
 *   unknown    its machine's list could not be read
 *   ended      a share's pane (version 2) whose share Shared with me does
 *              not list as active for this very resource: it does not
 *              connect, and stays until the user removes it (§8.2); only
 *              that share listed active again connects it
 *   pending    a share's pane (version 2) whose share is listed but not
 *              active yet (invited, or waiting for the owner): it does not
 *              connect until the share is active
 */
export type Idle = 'unchecked' | 'ready' | 'offline' | 'unknown' | 'ended' | 'pending';

/** A share's pane whose access ended: its share over before it connected
 * (ended), or its connection ended by the share's end (a guest's view
 * ended, a revoke). It counts as not shown for the keys (ADR-0015 §6.3
 * rule 3): the pane is a card, not the resource. */
export function accessEnded(t: Tab): boolean {
  if (t.guest === undefined) return false;
  if (t.idle === 'ended') return true;
  if (t.conn === null) return false;
  const s = t.conn.snapshot;
  return s.viewEnd !== undefined || s.revoked === true;
}

/** A tab from the stored workspace, not connected yet. */
export interface IdleTab extends TabBase {
  idle: Idle;
  /** The resource as the inventory last confirmed it; null before. */
  item: InventoryItem | null;
  /** When it was adopted (lib/stamp.ts): only an inventory read made after
   * may close it. */
  since: number;
  conn: null;
  host: null;
}

/** A tab the user showed gets the keys if its frame is drawn within this
 * long (ms): an open's frame is made after the click, and a kept tab
 * connects once shown. */
export const KEYS_WAIT_MS = 10_000;

/** An open refused: the workspace has MAX_TABS tabs. */
export class WorkspaceFull extends Error {
  constructor() {
    super(FULL_NOTICE);
    this.name = 'WorkspaceFull';
  }
}

export const FULL_NOTICE = `The workspace holds at most ${MAX_TABS} tabs. Close one to open another.`;

export type Tab = FramedTab | IdleTab;

/** One pane, two side by side, or two one above the other. */
export type Layout = 'single' | 'split' | 'stack';

/** What a tab adopted from the document is called until the inventory says. */
export const PLACEHOLDER = { alias: '…', terminal: 'Terminal', app: 'App' } as const;

/** The tab a narrow screen shows: the focused pane's, else the other's. */
export function narrowTab(v: Pick<WorkspaceView, 'panes' | 'focus' | 'layout'>): string | null {
  if (v.layout === 'single') return v.panes[0];
  return v.panes[v.focus] ?? v.panes[v.focus === 0 ? 1 : 0];
}

/** The layout after `l` in the layout button's cycle. */
export function nextLayout(l: Layout): Layout {
  return l === 'single' ? 'split' : l === 'split' ? 'stack' : 'single';
}

export interface WorkspaceView {
  tabs: Tab[];
  /** The tab in each pane; the second is always null in 'single'. */
  panes: [string | null, string | null];
  layout: Layout;
  /** The pane tabs open in ("tabs open here"); always 0 in 'single'. */
  focus: 0 | 1;
  /** The tab shown full screen, alone and without the dashboard's chrome
   * (docs/adr/0003-implementation-notes.md §G), or null. Not kept across
   * reloads. */
  full: string | null;
  /** The resources rail is shown (md and up). */
  rail: boolean;
  /** Opens waiting for lem-frames (a sign-out clean-up under way). */
  waiting: number;
  /** Something the workspace refused or could not keep, said until
   * dismissed (an open past MAX_TABS); null when there is none. */
  notice: string | null;
  /** Version 2: the workspaces and this device's view of them
   * (ADR-0015 step 3's tiling); null in version 1. */
  tiles: Tiles | null;
}

/** The workspaces as this device shows them (ADR-0015 §3.1, §4.6: the
 * current workspace, the selection and zoom are per device, never synced). */
export interface Tiles {
  /** Every workspace, in order: the stored model's. */
  workspaces: readonly Item[];
  /** This device's current workspace. */
  current: Item;
  /** Its position. */
  index: number;
  /** The selected leaf of the current workspace: a pane's ID, or '' for the
   * empty pane. What a narrow screen shows. */
  selected: string;
  /** The current workspace's zoomed pane, or null. */
  zoom: string | null;
}

/** Where a pane goes (a drop, or a Move item of its menu). */
export type PanePlace =
  | { workspace: string }
  | { newWorkspace: true }
  | { beside: string; side: Side }
  | { edge: Side }
  | { swap: string };

/** Where a resource dragged onto the workspace opens (§4.7, §5.2): beside a
 * leaf of the current workspace ('' its empty pane), or along its edge. */
export type OpenAt = { beside: string; side: Side } | { edge: Side };

/** Where openNew puts a pane: an OpenAt, or in the place of a pane it
 * replaces (a share's pane giving way to another share's, openShared). */
type PlaceAt = OpenAt | { replace: string };

/** How much a share lets its guest do: a better one's pane replaces a lesser one's. */
const ROLE_RANK: Record<ShareRole, number> = { 'terminal.viewer': 0, 'terminal.typist': 1, 'app.user': 1 };

/** What an edit refused says (ADR-0015 §3.5, §4.8). */
export const REFUSED: Record<Refusal, string> = {
  workspaces: `${MAX_WORKSPACES} workspaces is the most. Close one to make room.`,
  panes: `The workspaces hold at most ${MAX_TABS} panes. Close one to open another.`,
  leaves: 'A workspace holds at most 8 panes.',
  empty: 'This workspace already has an empty pane.',
  duplicate: 'Only your own apps can be in two panes.',
  name: 'That name cannot be used. Use at most 32 bytes, with no control characters.',
  weights: 'Those sizes cannot be used.',
  missing: 'That is no longer there.',
};

/** What reconcile reads of the inventory (lib/inventory.ts). */
export interface InventoryState {
  machines: Loaded<MachineSummary[]>;
  resources: Readonly<Record<string, Loaded<ResourceListResponse>>>;
  /** The stamp (lib/stamp.ts) of the read the machines come from. */
  machinesRead: number;
  /** Likewise per machine's list. */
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
  private readonly besides = new Map<string, Promise<string>>();
  private readonly activating = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private readonly limiter = new ReconnectLimiter();
  private releaseLock: (() => void) | null = null;
  private locked: Promise<void> | null = null;
  /** Frames being made (between the lock and their tab). */
  private framing = 0;
  private seq = 0;
  /** The tab the user last showed here (show), and when: its frame is to
   * get the keys once drawn (wantsKeys). Never one adopted from another
   * device's document. */
  private keysTo: { id: string; at: number } | null = null;
  private shown = false;
  private narrow = false;
  /** The inventory as reconcile last had it, for tabs adopted later. */
  private lastInv: InventoryState | null = null;
  /** A machine's engine version as the inventory last read it (setEngines):
   * a terminal's frame is told from it whether its engine takes touch
   * scroll (connection.ts, touchScrollByVersion). */
  private engineOf: ((machineId: string) => string | undefined) | null = null;
  /** Asks the inventory to read a machine's list again (null: the machines). */
  private refetch: ((machineId: string | null) => void) | null = null;
  /** The newest adoption a fresh read was asked for, per machine ('' for
   * the machines): asked once per adoption, not at every reconcile. */
  private readonly asked = new Map<string, number>();
  /** Reads reconcile wanted while no one could ask (setRefetch(null)):
   * asked for as soon as someone can. */
  private readonly owed = new Map<string, number>();
  private readonly cfg: DashboardConfig;
  private readonly api: Api;
  private readonly signaling: Signaling;
  private readonly userId: string;
  private readonly store: Storage | null;
  private readonly ended = new AbortController();
  /** Aborted by closeAll (sign-out): operations of this sign-in stop. */
  readonly signal: AbortSignal = this.ended.signal;
  /** Program copy: this browser's decision per machine (program-copy.ts). */
  readonly copy: ProgramCopy;
  /** The document is version 2 (ADR-0015), the default: the model below is
   * what is stored, and the view is today's view of it (layout/today.ts).
   * opts.panes false keeps version 1, the view the document itself: no page
   * builds that any more; its unit tests still run on it. */
  private readonly v2: boolean;
  /** Version 2: the workspaces and panes, as stored and merged. */
  private model: Model = V2.empty;
  /** Version 2: this device's current workspace (never synced), by ID, and
   * its position, for when another device closes it. */
  private current = '';
  private currentAt = 0;
  /** Counts the changes made by no act of the user's on this device (another
   * device's document, an inventory read, Shared with me, a share's end, a
   * pane taken to its own tab from another page): the focus guard's reading
   * of ADR-0015 §6.3 rule 3 (autoMark). */
  private autos = 0;
  private autoNext = false;
  /** Shared with me as last read, for share panes adopted later. */
  private lastShared: Loaded<ShareItem[]> | null = null;
  /** The guest connections watched for their end (accessEnded). */
  private readonly watched = new Map<string, () => void>();
  /** What holds another device's document back (hold): 'press', 'drag', … */
  private readonly holds = new Set<string>();
  private onHold: ((on: boolean) => void) | null = null;
  /** Version 2, per device: the selected leaf ('' the empty pane) and the
   * zoomed pane of each workspace this page has shown. */
  private readonly selectedIn = new Map<string, string>();
  private readonly zoomIn = new Map<string, string>();
  /** Version 2: the current workspace cannot give every pane its least size
   * here (the fit rule, §4.7): one pane is shown, as on a narrow screen. */
  private cramped = false;

  constructor(
    cfg: DashboardConfig,
    api: Api,
    signaling: Signaling,
    userId: string,
    store: Storage | null = pageStorage(),
    opts: { panes?: boolean } = {},
  ) {
    this.cfg = cfg;
    this.api = api;
    this.signaling = signaling;
    this.userId = userId;
    this.store = store;
    this.v2 = opts.panes !== false;
    if (this.v2) {
      const c = currentOf(this.model, readCurrent(store, userId), 0);
      this.current = c.item.id;
      this.view = { ...this.view, tiles: this.tilesOf() };
    }
    this.view = { ...this.view, rail: readRail(store, userId) };
    this.copy = new ProgramCopy(store, userId);
    // Another Workspace page of this user, in this browser, put a pane in
    // its own tab: this page's pane of that tab lets go too (ADR-0014 §13).
    // Use here there is that page's own: here the pane stays as it is, so
    // this path never makes a second connected pane.
    if (store !== null && typeof window !== 'undefined') {
      const mine = elsewhereKey(userId, '');
      window.addEventListener(
        'storage',
        (e: StorageEvent) => {
          if (e.storageArea !== store || e.key === null || !e.key.startsWith(mine) || e.newValue !== '1')
            return;
          // Not this page's act: the keys, if its frame had them, go to the
          // Workspace with Enter and Space held back (ADR-0015 §6.3 rule 3).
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
    // Version 2: the model is what changes (apply, adoptLayout); the view
    // follows it, never the reverse.
    if (this.v2) {
      this.view.tiles = this.tilesOf();
      // Version 1's fields, read by what has not moved to the tiles yet: the
      // current workspace's first two leaves (layout/today.ts project).
      const p = project(this.model, this.current, this.currentAt, this.view.focus).doc;
      const has = (id: string) => (id !== '' && this.view.tabs.some((t) => t.id === id) ? id : null);
      this.view.layout = p.layout;
      this.view.panes = [has(p.panes[0]), has(p.panes[1])];
      this.view.focus = p.focus;
    }
    // This update is part of a change of no act of the user's (autoMark).
    if (this.autoNext) this.autos++;
    if (v.tabs !== undefined) this.watchEnds();
    for (const fn of this.listeners) fn();
    this.wake();
  }

  /** Version 2: the model and this device's state, as the view draws them. */
  private tilesOf(): Tiles {
    const { item, index } = currentOf(this.model, this.current, this.currentAt);
    const keys = leaves(item.root).map(keyOf);
    const sel = this.selectedIn.get(item.id);
    const z = this.zoomIn.get(item.id);
    return {
      workspaces: this.model.workspaces,
      current: item,
      index,
      selected: sel !== undefined && keys.includes(sel) ? sel : (keys[0] ?? ''),
      zoom: z !== undefined && keys.length > 1 && keys.includes(z) ? z : null,
    };
  }

  /**
   * How many views were made by a change of no act of the user's on this
   * device so far: it moves with the snapshot that change made, and with no
   * other. A pane that stops being shown while it has the keys is then not
   * the user's doing: the keys go to the Workspace and Enter and Space are
   * ignored a moment (ADR-0015 §6.3 rule 3; WorkspaceView, focus guard).
   */
  get autoMark(): number {
    return this.autos;
  }

  /** A change of no act of the user's on this device begins: every update
   * until autoDone is counted (autoMark). Each caller ends it with
   * autoDone, in the same task, so no later update of the user's is. */
  private auto(): void {
    this.autoNext = true;
  }

  private autoDone(): void {
    this.autoNext = false;
  }

  /** A guest's connection that ends by the share's end (accessEnded) is a
   * change of no act of the user's: watched while its tab is framed. */
  private watchEnds(): void {
    const framed = new Map(
      this.view.tabs.flatMap((t) => (t.guest !== undefined && t.conn !== null ? [[t.id, t]] : [])),
    );
    for (const [id, off] of [...this.watched]) {
      if (framed.has(id)) continue;
      off();
      this.watched.delete(id);
    }
    for (const [id, t] of framed) {
      if (this.watched.has(id) || t.conn === null) continue;
      let ended = accessEnded(t);
      this.watched.set(
        id,
        t.conn.subscribe(() => {
          const now = this.view.tabs.find((x) => x.id === id);
          if (now === undefined || ended || !accessEnded(now)) return;
          ended = true;
          this.auto();
          this.update({});
          this.autoDone();
        }),
      );
    }
  }

  /** Version 2: this device's current workspace, kept in this browser. */
  private setCurrent(id: string, at: number): void {
    this.currentAt = at;
    if (id === this.current) return;
    this.current = id;
    if (!this.signal.aborted) writeCurrent(this.store, this.userId, id);
  }

  /**
   * The tree this device draws its panes from (ADR-0015 §5.1;
   * layout/place.ts): the view's arrangement as a tree, one leaf or a split
   * of two in the layout's direction (row: side by side; column: one above
   * the other), each leaf the tab in that pane. In version 2 a split takes
   * its weights from the current workspace's tree when that is the same
   * split, as stored; else, and in version 1, equal. A narrow screen draws
   * one leaf, narrowTab's.
   */
  shownTree(narrow: boolean): TreeNode {
    const v = this.view;
    if (narrow || v.layout === 'single') return leaf(narrow ? narrowTab(v) : v.panes[0]);
    const dir = v.layout === 'split' ? 'row' : 'column';
    let w: [number, number] = [5000, 5000];
    if (this.v2) {
      const r = currentOf(this.model, this.current, this.currentAt).item.root;
      const [a, b] = r.kind === 'split' && r.dir === dir && r.children.length === 2 ? r.children : [];
      if (a !== undefined && b !== undefined) w = [a.weight, b.weight];
    }
    return split(dir, [leaf(v.panes[0], w[0]), leaf(v.panes[1], w[1])]);
  }

  /** Version 2: this device's current workspace (its ID); '' in version 1. */
  get currentWorkspace(): string {
    return this.v2 ? this.current : '';
  }

  /** Version 2: the workspaces' IDs, in order; none in version 1. */
  get workspaceIds(): string[] {
    return this.v2 ? this.model.workspaces.map((w) => w.id) : [];
  }

  /**
   * Version 2: makes `id` this device's current workspace, the user's act
   * (ADR-0015 §3.5, Switch; step 3's strip calls it). Its panes are shown,
   * the others' hidden; no frame moves, and none is given the keys: the
   * frame that had them stops being shown, and the focus guard puts them on
   * the Workspace (§6.3 rule 3, the user's own act). Never another device's
   * doing: a remote document keeps the current one (rule 4). False if there
   * is no such workspace, or in version 1.
   */
  switchTo(id: string): boolean {
    if (!this.v2 || this.signal.aborted) return false;
    const at = this.model.workspaces.findIndex((w) => w.id === id);
    if (at < 0) return false;
    if (id === this.current) return true;
    this.setCurrent(id, at);
    this.update({});
    return true;
  }

  /**
   * Holds another device's document back while `on` for `who` (a press in
   * the dashboard, step 3's drags): one that arrives meanwhile is taken at
   * the last release, merged with this page's (ADR-0015 §4.6, §5.2). Each
   * holder is its own: a drag's end does not end a press still down.
   */
  hold(on: boolean, who = 'press'): void {
    const was = this.holds.size > 0;
    if (on) this.holds.add(who);
    else this.holds.delete(who);
    const now = this.holds.size > 0;
    if (now !== was) this.onHold?.(now);
  }

  /** Where hold goes: the sync's (session/page.ts). */
  setHold(fn: ((on: boolean) => void) | null): void {
    this.onHold = fn;
    if (this.holds.size > 0) fn?.(true);
  }

  // ---- version 2: the tiling's edits (ADR-0015 §3.5, §4.7, §5) -------------
  //
  // Each is the user's own act on this device: an edit of the model
  // (layout/ops.ts), which refuses what §4.8 refuses and ends in normalise,
  // so what is written always passes the control plane's checks. A pane the
  // model no longer has is closed here (apply). Nothing here moves a frame:
  // the view places the slots from the model (components/workspace/Tiling.tsx).

  /** Takes an edit's model; closes the tabs of the panes it dropped. Null
   * when applied, else why not (said in the notice when `say`). */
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
    this.setCurrent(c.item.id, c.index);
    for (const t of gone) {
      t.conn?.close('user');
      if (t.elsewhere === true) writeElsewhere(this.store, this.userId, t.id, false);
    }
    const full = this.view.full !== null && keep.has(this.view.full) ? this.view.full : null;
    const notice = gone.length > 0 && this.view.notice === FULL_NOTICE ? null : this.view.notice;
    this.update({ tabs: this.view.tabs.filter((t) => keep.has(t.id)), full, notice });
    if (gone.length > 0 && !this.hasFrames()) this.dropLock();
    return null;
  }

  /** The current workspace's ID (version 2). */
  private get here(): string {
    return currentOf(this.model, this.current, this.currentAt).item.id;
  }

  /** Selects a leaf of the current workspace ('' its empty pane): what a
   * narrow screen shows, where the Move items act. */
  select(key: string): void {
    if (!this.v2) return;
    this.selectedIn.set(this.here, key);
    this.update({});
  }

  /** New workspace (§3.5): after the current one, holding the empty pane,
   * and current. Refused at 20. */
  newWorkspace(): Refusal | null {
    const id = newTabId();
    const why = this.apply(createWorkspaceOp(this.model, id, this.here));
    if (why !== null) return why;
    this.selectedIn.set(id, '');
    this.switchTo(id);
    return null;
  }

  /** Rename (§3.5): '' names it after its panes. Not said: the field says why. */
  renameWorkspace(id: string, name: string): Refusal | null {
    return this.apply(renameWorkspaceOp(this.model, id, name.trim()), false);
  }

  /** Close workspace (§3.5): its panes close; the only one keeps the empty
   * pane. The current one closed: the one now at its place is current. */
  closeWorkspace(id: string): Refusal | null {
    return this.apply(closeWorkspaceOp(this.model, id));
  }

  /** Moves a workspace to position `to` (a drag in the list). */
  moveWorkspace(id: string, to: number): Refusal | null {
    return this.apply(moveWorkspaceOp(this.model, id, to));
  }

  /** Split: an empty pane beside `paneId` on `side`, selected; unzoomed. */
  splitPane(paneId: string, side: Side): Refusal | null {
    const w = this.model.workspaces[workspaceOf(this.model, paneId)];
    const why = this.apply(splitPane(this.model, paneId, side));
    if (why !== null || w === undefined) return why;
    this.zoomIn.delete(w.id);
    this.selectedIn.set(w.id, '');
    this.update({});
    return null;
  }

  /** Close a leaf of the current workspace: a pane (its connection ends;
   * what runs in it goes on), or '' the empty pane. */
  closeLeaf(key: string): Refusal | null {
    if (key === '') return this.apply(closeEmptyOp(this.model, this.here));
    if (!this.model.panes.some((p) => p.id === key)) return 'missing';
    this.close(key);
    return null;
  }

  /** Zoom (§5.3): the pane fills its workspace, the others hidden and live;
   * null unzooms. Per device. */
  zoom(paneId: string | null): void {
    if (!this.v2) return;
    if (paneId === null) this.zoomIn.delete(this.here);
    else {
      this.zoomIn.set(this.here, paneId);
      this.selectedIn.set(this.here, paneId);
    }
    this.update({});
  }

  /** A divider's new sizes for the current workspace's split at `path`. */
  resize(path: number[], weights: number[]): Refusal | null {
    return this.apply(resizeSplit(this.model, this.here, path, weights), false);
  }

  /** Even sizes for the split holding `key` in the current workspace. */
  evenSizes(key: string): Refusal | null {
    return this.apply(evenSizes(this.model, this.here, key));
  }

  /**
   * Moves a pane (a drop, or a Move item): to another workspace (into its
   * empty pane if it has one, else beside its panes), a new workspace, beside
   * a leaf of the current workspace, along its outer edge, or into another
   * leaf's place (swap; the empty pane's is a fill). Unzoomed; the pane stays
   * selected where it lands in the current workspace.
   */
  movePane(paneId: string, to: PanePlace): Refusal | null {
    if (!this.v2) return 'missing';
    const here = this.here;
    let e: Edit;
    if ('newWorkspace' in to) {
      const id = newTabId();
      const made = createWorkspaceOp(this.model, id, here);
      e = made.ok ? fillEmpty(made.layout, paneId, id) : made;
    } else if ('workspace' in to) {
      const t = this.model.workspaces.find((w) => w.id === to.workspace);
      e =
        t !== undefined && leaves(t.root).some((x) => x.pane === null)
          ? fillEmpty(this.model, paneId, to.workspace)
          : movePaneOp(this.model, paneId, { workspace: to.workspace });
    } else if ('edge' in to) e = moveToEdge(this.model, paneId, here, to.edge);
    else if ('swap' in to) e = swapLeaves(this.model, here, paneId, to.swap);
    else e = moveBeside(this.model, paneId, here, to.beside, to.side);
    const why = this.apply(e);
    if (why !== null) return why;
    this.zoomIn.delete(here);
    if (workspaceOf(this.model, paneId) === this.model.workspaces.findIndex((w) => w.id === this.here))
      this.selectedIn.set(this.here, paneId);
    this.update({});
    return null;
  }

  /** Move left, right, up, down (§5.4): swaps with the neighbour there, or
   * at the workspace's edge spans it. Null if it moved. */
  nudge(paneId: string, side: Side): Refusal | null {
    const root = currentOf(this.model, this.current, this.currentAt).item.root;
    const next = neighbour(root, paneId, side);
    if (next !== null) return this.movePane(paneId, { swap: next });
    if (spansEdge(root, paneId, side)) return 'missing';
    return this.movePane(paneId, { edge: side });
  }

  /** Whether nudge can move `paneId` to `side`. */
  canNudge(paneId: string, side: Side): boolean {
    const root = currentOf(this.model, this.current, this.currentAt).item.root;
    if (leaves(root).length < 2) return false;
    return neighbour(root, paneId, side) !== null || !spansEdge(root, paneId, side);
  }

  /** The current workspace's model (version 2): for the view. */
  get workspaceModel(): Model {
    return this.model;
  }

  /** The fit rule failed here (§4.7): one pane shown, its tree kept. */
  setCramped(cramped: boolean): void {
    if (cramped === this.cramped) return;
    this.cramped = cramped;
    this.update({});
  }

  /** The panes shown on this device (version 2): the zoomed pane, or the
   * selected one on a narrow screen or under the fit rule, or every pane of
   * the current workspace; full screen, its pane alone. */
  shownPanes(): string[] {
    const v = this.view;
    if (v.full !== null) return [v.full];
    const t = v.tiles;
    if (t === null) return [];
    if (t.zoom !== null) return [t.zoom];
    const keys = leaves(t.current.root).map(keyOf);
    const one = this.narrow || this.cramped ? [t.selected] : keys;
    return one.filter((k) => k !== '');
  }

  /** Opens a resource in a new tab (or shows its tab) in the focused pane.
   * Rejects with an AbortError if the workspace is closed (a sign-out)
   * before the resource is framed. */
  open(
    machineId: string,
    machineAlias: string,
    resource: InventoryItem,
    transport: Transport = 'auto',
    at?: OpenAt,
  ): Promise<string> {
    const existing = this.tabOf(resource.ref.id);
    if (existing) {
      // Version 2, dropped where it should go: its pane moves there.
      if (at !== undefined && this.v2)
        this.movePane(existing.id, 'edge' in at ? { edge: at.edge } : { beside: at.beside, side: at.side });
      this.show(existing.id);
      return Promise.resolve(existing.id);
    }
    // A second click while this resource's open waits: the same open, one tab.
    const inFlight = this.opening.get(resource.ref.id);
    if (inFlight) return inFlight;
    if (this.full()) return this.refuse();
    const p = this.openNew(machineId, machineAlias, resource, transport, undefined, undefined, at).finally(
      () => this.opening.delete(resource.ref.id),
    );
    this.opening.set(resource.ref.id, p);
    return p;
  }

  /**
   * Opens `resource` in a new tab next to `tabId`, in that tab's pane, even
   * if it has a tab already: another tab onto the same app (its own frame
   * and connection), or a new terminal beside one. A second call for the
   * same tab while one waits is that one.
   */
  beside(tabId: string, machineId: string, machineAlias: string, resource: InventoryItem): Promise<string> {
    const inFlight = this.besides.get(tabId);
    if (inFlight) return inFlight;
    if (this.full()) return this.refuse();
    const pane = this.view.panes.indexOf(tabId);
    if (!this.v2 && (pane === 0 || pane === 1)) this.setFocus(pane);
    const p = this.openNew(machineId, machineAlias, resource, 'auto', tabId).finally(() =>
      this.besides.delete(tabId),
    );
    this.besides.set(tabId, p);
    return p;
  }

  /**
   * Opens a terminal or app another user shares with this one (an active
   * share) in a new tab, or shows its tab. The tab connects as a guest (the
   * share's ID on the connection request) and is this page's only: the
   * stored workspace has no way to say "through a share", so it is never
   * written there (toDoc), and a document adopted later keeps it (adopt).
   *
   * An app's frame is on the guest's own label (ADR-0013 §7.1, ADR-0003
   * §3): its origin is derived from this page's user, as for the user's own
   * apps (frame()), never from the owner's ID, so it differs from the
   * owner's frame of the same app, and sign-out clears it with the rest.
   * Its port comes from the share (upstream): without it, nothing opens.
   */
  openShared(share: ShareItem, names: { label: string; machine: string; owner: string }): Promise<string> {
    // Its tab. Version 1: by the share only, as before. Version 2: one pane
    // per shared resource, whichever share it is through, a terminal's as an
    // app's (ADR-0015 §3.3; the document keeps one, rule 7 by resource, so a
    // second would be shown but never saved, and closed by the next document
    // taken: review of #302, S2-1). A pane whose access ended is never the
    // answer: it gives way to this share's (S2-2).
    const same = this.view.tabs.find((t) => t.guest?.shareId === share.id);
    const existing = !this.v2
      ? same
      : (same ??
        this.view.tabs.find(
          (t) => t.guest !== undefined && t.ref.id === share.resource && t.machineId === share.machine_id,
        ));
    // Version 2: the pane gives way to this share's, in its place, when its
    // access ended, or when it is through another share and is not connected
    // or lets the user do less (a View only pane, and Open on Can type):
    // review of #302, S2-2 and V-S3-1.
    const gives =
      this.v2 &&
      existing !== undefined &&
      (accessEnded(existing) ||
        (existing.guest?.shareId !== share.id &&
          (existing.idle !== null || ROLE_RANK[share.role] > ROLE_RANK[existing.guest?.role ?? share.role])));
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

  /** No room for another tab: those there are and those being opened. In
   * version 2, the model's panes count too (review of #298, S3-3: a pane
   * the view does not have, past the cap, would be closed unsaid). */
  private full(): boolean {
    const have = this.v2 ? Math.max(this.view.tabs.length, this.model.panes.length) : this.view.tabs.length;
    return have + this.opening.size + this.besides.size >= MAX_TABS;
  }

  /** Says why, and refuses the open. */
  private refuse(): Promise<string> {
    this.update({ notice: FULL_NOTICE });
    return Promise.reject(new WorkspaceFull());
  }

  /** Says something the workspace could not do (see notice). */
  tell(notice: string): void {
    if (!this.signal.aborted) this.update({ notice });
  }

  /** The notice read: it goes. */
  dismissNotice(): void {
    if (this.view.notice !== null) this.update({ notice: null });
  }

  /** Where frame() reads a machine's engine version (the inventory); null:
   * not known. */
  setEngines(fn: ((machineId: string) => string | undefined) | null): void {
    this.engineOf = fn;
  }

  /** How reconcile asks for a fresh read of the inventory. */
  setRefetch(fn: ((machineId: string | null) => void) | null): void {
    this.refetch = fn;
    const owed = [...this.owed];
    this.owed.clear();
    for (const [key, since] of owed) this.ask(key, since);
  }

  /** Asks for a fresh read for `key` ('' for the machines), once per
   * adoption; owed until someone can ask. */
  private ask(key: string, since: number): void {
    if ((this.asked.get(key) ?? 0) >= since) return;
    if (this.refetch === null) {
      this.owed.set(key, Math.max(this.owed.get(key) ?? 0, since));
      return;
    }
    this.asked.set(key, since);
    this.refetch(key === '' ? null : key);
  }

  /** The tab to show for a resource: one in the focused pane, then one in
   * the other, then the first. */
  private tabOf(resourceId: string): Tab | undefined {
    const v = this.view;
    const on = v.tabs.filter((t) => t.ref.id === resourceId);
    if (this.v2) {
      // Version 2: one in the current workspace, else the first.
      const here = new Set(v.tiles === null ? [] : leaves(v.tiles.current.root).map(keyOf));
      return on.find((t) => here.has(t.id)) ?? on[0];
    }
    const other = v.focus === 0 ? 1 : 0;
    return on.find((t) => t.id === v.panes[v.focus]) ?? on.find((t) => t.id === v.panes[other]) ?? on[0];
  }

  private async openNew(
    machineId: string,
    machineAlias: string,
    resource: InventoryItem,
    transport: Transport,
    after?: string,
    guest?: GuestInfo,
    place?: PlaceAt,
  ): Promise<string> {
    const framed = await this.frame(machineId, resource, transport, () => true, guest);
    // Never: an open always wants its frame.
    if (framed === null) throw new DOMException('the open was given up', 'AbortError');
    const id = newTabId();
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
      // Placed in the model in the same update as the tab, so no tab is ever
      // drawn without its pane (§4.7): where a drop put it, else beside the
      // pane it was made from, else the current workspace's empty pane, else
      // a new workspace after it.
      const placed = this.place(
        tab,
        place ?? (after === undefined ? undefined : { beside: after, side: 'right' }),
      );
      if (!placed.ok) {
        framed.conn.close('user');
        if (!this.hasFrames()) this.dropLock();
        this.tell(REFUSED[placed.why]);
        throw new WorkspaceFull();
      }
      this.model = placed.layout;
      // A pane it replaced: its tab goes, its connection ends (the user's act).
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

  /** Version 2: the model with `t`'s pane placed (openNew). */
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
      const there = insertPane(this.model, doc, 'edge' in at ? { edge: at.edge, workspace: this.here } : at);
      if (there.ok) return there;
    }
    const o = openPane(this.model, doc, this.here, newTabId());
    return o.ok ? { ok: true, layout: o.layout } : o;
  }

  /**
   * Makes a resource's frame and connection, the lem-frames lock held.
   * Null if `wanted` says no once the lock is held (the tab closed
   * meanwhile). Throws an AbortError if the workspace was closed.
   */
  private async frame(
    machineId: string,
    resource: InventoryItem,
    transport: Transport,
    wanted: () => boolean = () => true,
    guest?: GuestInfo,
  ): Promise<{ conn: ResourceConnection; host: FrameHost } | null> {
    const closed = () => new DOMException('the workspace was closed (signed out)', 'AbortError');
    if (this.signal.aborted) throw closed();
    const ids = { cpOrigin: this.cfg.cpOrigin, userId: this.userId, machineId, resourceId: resource.ref.id };
    const origin = await resourceOrigin(ids, this.cfg.originSuffix, this.cfg.originPort);
    const core = resource.ref.kind === 'app' ? await originCore(ids) : null;
    if (this.signal.aborted) throw closed();
    this.framing++;
    try {
      // The lem-frames lock first: a clear under way (it holds the lock
      // exclusively, one origin at a time) ends before this origin is taken
      // off the pending list and framed, and none starts while it is held
      // (review signout-clear-1, S1).
      this.update({ waiting: this.view.waiting + 1 });
      try {
        await this.holdLock();
      } finally {
        this.update({ waiting: this.view.waiting - 1 });
      }
      // Signed out while it waited (here or in another tab): sign-out has
      // already moved the recorded origins to pending, so recording,
      // un-pending or framing this one now would leave its data behind,
      // untold (review signout-clear-2, M1).
      if (this.signal.aborted) {
        if (this.view.tabs.length === 0) this.dropLock();
        throw closed();
      }
      if (!wanted()) return null;
      if (core !== null) {
        // Recorded before the frame exists, so sign-out clears it. Nothing is
        // awaited from the check above to the frame.
        const entry = { user_id: this.userId, core };
        recordOrigin(localStorage, entry);
        // When: an ended share's tidy in another tab, judging by an older
        // list, leaves it alone (session/guest-origins.ts).
        markFramed(localStorage, entry);
        // Opened again by its own user: its data is theirs, no longer pending.
        unpend(localStorage, entry);
      }
      const kind = resource.ref.kind;
      const host = new FrameHost(kind, origin, FrameHost.title(kind, resource.label));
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
        // A guest's terminal never gets program copies (sharing-api.md §5):
        // no decision of this browser's applies, and its frame says Off.
        ...(guest === undefined ? { copy: this.copy } : { guest: { shareId: guest.shareId } }),
      });
      return { conn, host };
    } finally {
      this.framing--;
    }
  }

  /** The tab the user last showed on this device, for KEYS_WAIT_MS:
   * WorkspaceView gives its frame the keys once it is drawn, and calls
   * gaveKeys (runtime/focus-guard.ts). */
  wantsKeys(now: number = performance.now()): string | null {
    const k = this.keysTo;
    return k !== null && now - k.at < KEYS_WAIT_MS ? k.id : null;
  }

  gaveKeys(): void {
    this.keysTo = null;
  }

  /** The user has since put the keys in a field of the dashboard's: the
   * shown tab no longer gets them once drawn (focus guard's userField). */
  dropKeys(): void {
    this.keysTo = null;
  }

  /** Shows a tab in the focused pane: the user's act on this device (a tab
   * picked, opened or opened again), so its frame is to get the keys. */
  show(tabId: string): void {
    this.keysTo = { id: tabId, at: performance.now() };
    if (this.v2) {
      // Version 2: its workspace made current, the pane selected, and shown
      // (a zoom on another pane there ends).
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
    // A narrow screen shows the focused pane only: a tab in the other pane
    // takes the focus there, and the arrangement stays as wider screens have it.
    if (this.narrow && v.layout !== 'single' && v.panes[away] === tabId) {
      this.update({ focus: away, full: v.full === null ? null : tabId });
      return;
    }
    const panes: [string | null, string | null] = [...this.view.panes];
    const other = this.view.focus === 0 ? 1 : 0;
    if (panes[other] === tabId) panes[other] = panes[this.view.focus] ?? null;
    panes[this.view.focus] = tabId;
    // Full screen follows the tab shown: it never shows a tab not in a pane.
    this.update({ panes, full: this.view.full === null ? null : tabId });
  }

  /** Shows a tab full screen; it goes into the focused pane if in none. */
  maximize(tabId: string): void {
    if (!this.view.tabs.some((t) => t.id === tabId)) return;
    if (this.v2 ? !this.shownPanes().includes(tabId) : !this.view.panes.includes(tabId)) this.show(tabId);
    this.update({ full: tabId });
  }

  /** Back to the workspace's layout, as it was. */
  restore(): void {
    if (this.view.full !== null) this.update({ full: null });
  }

  /** The pane tabs open in; one pane has only pane 0. */
  setFocus(focus: 0 | 1): void {
    if (this.view.layout === 'single' && focus !== 0) return;
    this.update({ focus });
  }

  /**
   * Changes the layout. From one pane to two, the tab stays in the first
   * pane and the second starts empty; between two-pane layouts the panes
   * and the focus stay; back to one pane, the tab of the focused pane stays
   * (the full-screen tab, if any, as full screen never shows a tab in no
   * pane), or the other pane's if the focused one is empty.
   */
  setLayout(layout: Layout): void {
    const v = this.view;
    if (layout === v.layout) return;
    if (layout === 'single') {
      const kept = v.full ?? v.panes[v.focus] ?? v.panes[v.focus === 0 ? 1 : 0];
      this.update({ layout, panes: [kept, null], focus: 0 });
    } else if (v.layout === 'single') this.update({ layout, focus: 0 });
    else this.update({ layout });
  }

  /** Single, then split, then stack, then single again. */
  cycleLayout(): void {
    this.setLayout(nextLayout(this.view.layout));
  }

  /** Shows or hides the resources rail; kept in this browser only. */
  setRail(rail: boolean): void {
    if (rail === this.view.rail) return;
    if (!this.signal.aborted) writeRail(this.store, this.userId, rail);
    this.update({ rail });
  }

  /** A narrow screen: one pane shown (narrowTab), the layout kept. */
  setNarrow(narrow: boolean): void {
    if (narrow === this.narrow) return;
    this.narrow = narrow;
    this.wake();
  }

  /** Whether the workspace page is shown: kept tabs connect only then. */
  setShown(shown: boolean): void {
    this.shown = shown;
    this.wake();
  }

  /**
   * The tab is open in its own tab (its open's mark came, ADR-0014 §13):
   * the pane keeps its place, order and stored entry, and lets go of its
   * frame and connection, so the resource has one connection, the tab's.
   * Kept in this browser until Use here or the tab's close.
   */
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
      // Framed, the resource was confirmed: Use here connects it again.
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

  /** Use here: the tab connects in its pane again (when shown, as a kept
   * tab does). The own tab is left as it is. */
  useHere(tabId: string): void {
    const t = this.view.tabs.find((x) => x.id === tabId);
    if (t === undefined || t.elsewhere !== true || t.idle === null) return;
    writeElsewhere(this.store, this.userId, t.id, false);
    // The user's act on this device: its frame gets the keys once drawn,
    // as a tab shown does (wantsKeys; dropped as any held give is, focus
    // guard's userField).
    this.keysTo = { id: tabId, at: performance.now() };
    const here: IdleTab = { ...t };
    delete here.elsewhere;
    this.update({ tabs: this.view.tabs.map((x) => (x.id === tabId ? here : x)) });
    // A share's pane is checked against Shared with me now, not at its next
    // change: it was skipped while in its own tab (review of #302, S3-5).
    if (here.guest !== undefined && this.lastShared !== null) this.reconcileShares(this.lastShared, false);
  }

  close(tabId: string, reason: 'user' | 'signout' = 'user'): void {
    const tab = this.view.tabs.find((t) => t.id === tabId);
    if (!tab) return;
    // A give it was waiting for has nothing to give to (review of #302, V-S3-3).
    if (this.keysTo?.id === tabId) this.keysTo = null;
    // Version 2: the pane's leaf goes from the model, and its split closes up.
    if (this.v2 && reason === 'user') {
      this.apply(closePaneOp(this.model, tabId), false);
      return;
    }
    tab.conn?.close(reason);
    if (tab.elsewhere === true && reason === 'user') writeElsewhere(this.store, this.userId, tabId, false);
    const tabs = this.view.tabs.filter((t) => t.id !== tabId);
    const panes = this.view.panes.map((p) => (p === tabId ? null : p)) as [string | null, string | null];
    const notice = this.view.notice === FULL_NOTICE ? null : this.view.notice;
    this.update({ tabs, panes, full: this.view.full === tabId ? null : this.view.full, notice });
    if (!this.hasFrames()) this.dropLock();
  }

  /** Sign-out: every frame goes, then the lock. Nothing is written after. */
  closeAll(): void {
    this.ended.abort();
    for (const t of [...this.view.tabs]) this.close(t.id, 'signout');
    this.dropLock();
    this.copy.close();
  }

  /**
   * Reconciles the kept tabs not framed yet with the inventory: one whose
   * machine is gone or removed, or whose resource is no longer listed or can
   * no longer be opened (a terminal that ended, an app deleted), is closed;
   * one whose machine is offline waits for it ('offline'); one confirmed
   * becomes 'ready', with the resource as listed. Framed tabs are left as
   * they are (a direct connection outlives its machine's control channel);
   * every tab takes its machine's alias and its resource's name as listed.
   *
   * A close rests on a read made after the tab was adopted: on an older one
   * the tab stays unchecked and a fresh read is asked for.
   */
  reconcile(inv: InventoryState): void {
    this.lastInv = inv;
    if (inv.machines.state !== 'ok' || this.signal.aborted) return;
    const machines = inv.machines.value;
    const gone: string[] = [];
    const wanted = new Map<string, number>();
    // Gone, if this read is newer than the tab; else unchecked, and read again.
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
      // A shared terminal is not in the user's inventory: its names are the share's.
      if (t.guest !== undefined) return t;
      const m = machines.find((x) => x.machine_id === t.machineId);
      const list = inv.resources[t.machineId];
      const listed =
        list?.state === 'ok'
          ? list.value.resources.find((r) => r.ref.id === t.ref.id && r.ref.kind === t.ref.kind)
          : undefined;
      const names = { machineAlias: m?.alias ?? t.machineAlias, label: listed?.label ?? t.label };
      let next: Tab;
      // Renamed: the frame's name follows (its origin does not: it is the
      // resource's ID, never its label).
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

  /**
   * Version 2: the share panes not framed yet, against Shared with me (as
   * reconcile does with the inventory). One whose share is listed active,
   * for the very machine, kind and resource the pane names (an app's with
   * its port), becomes 'ready', named by the share; one listed for it but
   * not active yet, 'pending'; one whose share is listed but over, or for
   * another resource, or not listed at all, is 'ended': it does not
   * connect, and is never closed here (ADR-0015 §8.2: the user removes it).
   * Only that very share listed active again makes it 'ready'. Until the
   * list is read, unchecked. A forged share_id in a document thus opens
   * nothing (and the control plane would refuse it anyway, §4.2). `auto`:
   * false when the user's own act on this device asks (useHere).
   */
  reconcileShares(shared: Loaded<ShareItem[]>, auto = true): void {
    this.lastShared = shared;
    // Version 1 checks no guest tab against the list (as main: review of
    // #302, V-S3-2): its connection asks, and the control plane answers.
    if (!this.v2 || shared.state !== 'ok' || this.signal.aborted) return;
    let changed = false;
    const tabs = this.view.tabs.map((t): Tab => {
      if (t.guest === undefined || t.idle === null || t.elsewhere === true) return t;
      const s = shared.value.find((x) => x.id === t.guest?.shareId);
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
        // An app's share with no port: the app is not on its machine now.
        next = t.idle === 'offline' ? t : { ...t, idle: 'offline' };
      } else if (isPending(s)) {
        // Invited, or waiting for the owner: not over (review of #302, S3-4).
        next = t.idle === 'pending' ? t : { ...t, idle: 'pending' };
      } else next = t.idle === 'ended' ? t : { ...t, idle: 'ended' };
      const same =
        next.idle === t.idle &&
        next.label === t.label &&
        next.machineAlias === t.machineAlias &&
        JSON.stringify(next.guest) === JSON.stringify(t.guest) &&
        JSON.stringify(next.item) === JSON.stringify(t.item);
      if (same) return t;
      changed = true;
      return next;
    });
    if (!changed) return;
    if (auto) this.auto();
    this.update({ tabs });
    this.autoDone();
  }

  /** Frames the kept tabs that are ready and shown in a pane, while the
   * workspace page is shown. */
  private wake(): void {
    if (!this.shown || this.signal.aborted) return;
    const v = this.view;
    const shownIds = this.v2
      ? this.shownPanes()
      : v.full !== null
        ? [v.full]
        : v.layout === 'single' || this.narrow
          ? [narrowTab(v)]
          : v.panes;
    for (const id of shownIds) {
      const t = v.tabs.find((x) => x.id === id);
      // Open in its own tab: nothing connects until Use here.
      if (t !== undefined && t.idle === 'ready' && t.elsewhere !== true && !this.activating.has(t.id))
        void this.activate(t);
    }
  }

  private async activate(t: IdleTab): Promise<void> {
    const item = t.item;
    if (item === null) return;
    this.activating.add(t.id);
    try {
      // A share's pane connects as the guest, through its share, as when it
      // was opened (openShared).
      const framed = await this.frame(
        t.machineId,
        item,
        'auto',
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
        // Closed as it was framed: the frame was never mounted.
        framed?.conn.close('user');
        if (!this.hasFrames()) this.dropLock();
        return;
      }
      const tab: FramedTab = { ...now, idle: null, item, ...framed };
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

  /**
   * The document the control plane keeps: the tabs in order (at most
   * MAX_TABS), the layout, the tab in each pane and the focus. No names and
   * nothing of the connections; not full screen.
   */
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

  /**
   * Takes the stored document as the workspace: its tabs in its order, its
   * layout, panes and focus. A tab this page has keeps its frame and
   * connection; a new one comes idle, not connected (named by a
   * placeholder until the inventory says); a tab the document lacks is
   * closed here, its connection ended. Nothing once the workspace is closed.
   */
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

  /**
   * Version 2: the model as stored (ADR-0015 §4), what to keep and merge;
   * the view is today's view of it on this device (layout/today.ts).
   */
  toLayout(): Model {
    return this.model;
  }

  /**
   * Version 2: takes the stored model, and shows this device's current
   * workspace of it as adopt shows a version-1 document. The focus is this
   * device's own (never synced), but for `selected`, the pane a migration
   * selected here (§4.5).
   */
  adoptLayout(l: Model, selected?: string | null): void {
    if (this.signal.aborted) return;
    this.model = l;
    let focus = this.view.focus;
    if (selected !== undefined && selected !== null) {
      const i = project(l, this.current, this.currentAt, 0).doc.panes.indexOf(selected);
      if (i === 0 || i === 1) focus = i;
    }
    const p = project(l, this.current, this.currentAt, focus);
    // Never another workspace by this: the current one by ID, else the one
    // now at its place (§6.3 rule 4).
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

  /** The workspace as runtime/workspace-sync.ts keeps version 2 (V2). */
  asLayout(): SyncedDoc<Model> {
    return {
      toDoc: () => this.toLayout(),
      adopt: (l, selected) => this.adoptLayout(l, selected),
      subscribe: this.subscribe,
      signal: this.signal,
      tell: (notice) => this.tell(notice),
    };
  }

  /** Takes a version-1 document as the view (adopt's work, but for the
   * inventory's check that follows it). `shares`, in version 2: the share
   * each shared pane is through (project); the document then has every
   * tab, a guest's too. */
  private take(doc: WorkspaceDoc, shares?: ReadonlyMap<string, string>): void {
    const d = sanitize(doc);
    const since = stamp();
    const have = new Map(this.view.tabs.map((t) => [t.id, t]));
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
        // Whose, from Shared with me (reconcileShares); until then the least.
        ...(share === undefined ? {} : { guest: guestUnknown(share, kind) }),
        // Open in its own tab in this browser before a reload: it stays so.
        ...(readElsewhere(this.store, this.userId, k.id) ? { elsewhere: true as const } : {}),
        idle: 'unchecked',
        item: null,
        since,
        conn: null,
        host: null,
      };
    });
    // Version 1: shared terminals and apps are this page's own, as the
    // document cannot have them. Version 2's has them.
    const guests = shares === undefined ? this.view.tabs.filter((t) => t.guest !== undefined) : [];
    tabs.push(...guests.slice(0, Math.max(0, MAX_TABS - tabs.length)));
    const kept = new Set(tabs);
    const gone = this.view.tabs.filter((t) => !kept.has(t));
    // Marks of tabs the workspace no longer has (closed on another device).
    pruneElsewhere(this.store, this.userId, new Set(tabs.map((t) => t.id)));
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

  /** Resolves once the shared lock is held (at once if it already is). */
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
