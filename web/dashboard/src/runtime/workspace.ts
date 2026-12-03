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
 * The workspace: the resources open in this tab, each in its own frame, as
 * tabs in one pane or two (side by side or one above the other). While it
 * has frames, the tab holds the shared Web Lock lem-frames (ADR-0003 §9.4),
 * which sign-out waits on.
 */

import { originCore, resourceOrigin } from '@lem/runtime/lem-label.js';
import type { Api } from '@/api/client';
import type { Signaling } from '@/api/signaling';
import type { InventoryItem, Transport } from '@/api/types';
import type { DashboardConfig } from '@/lib/config';
import { recordOrigin } from '@/session/origins';
import { FRAMES_LOCK, unpend } from '@/session/signout';
import { FrameHost } from './frame-host';
import { ReconnectLimiter } from './reconnect';
import { ResourceConnection } from './connection';

export interface Tab {
  id: string;
  machineId: string;
  machineAlias: string;
  resource: InventoryItem;
  conn: ResourceConnection;
  host: FrameHost;
}

/** One pane, two side by side, or two one above the other. */
export type Layout = 'single' | 'split' | 'stack';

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
   * (docs/adr/0003-implementation-notes.md §G), or null. In memory only, as
   * the tabs are: a reload has no tab to show. */
  full: string | null;
  /** Opens waiting for lem-frames (a sign-out clean-up under way). */
  waiting: number;
}

export class Workspace {
  private view: WorkspaceView = {
    tabs: [],
    panes: [null, null],
    layout: 'single',
    focus: 0,
    full: null,
    waiting: 0,
  };
  private readonly opening = new Map<string, Promise<string>>();
  private readonly listeners = new Set<() => void>();
  private readonly limiter = new ReconnectLimiter();
  private releaseLock: (() => void) | null = null;
  private locked: Promise<void> | null = null;
  private seq = 0;
  private readonly cfg: DashboardConfig;
  private readonly api: Api;
  private readonly signaling: Signaling;
  private readonly userId: string;
  private readonly ended = new AbortController();
  /** Aborted by closeAll (sign-out): operations of this sign-in stop. */
  readonly signal: AbortSignal = this.ended.signal;

  constructor(cfg: DashboardConfig, api: Api, signaling: Signaling, userId: string) {
    this.cfg = cfg;
    this.api = api;
    this.signaling = signaling;
    this.userId = userId;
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
    for (const fn of this.listeners) fn();
  }

  /** Opens a resource in a new tab (or focuses its tab) and shows it in the
   * focused pane. Rejects with an AbortError if the workspace is closed (a
   * sign-out) before the resource is framed. */
  open(
    machineId: string,
    machineAlias: string,
    resource: InventoryItem,
    transport: Transport = 'auto',
  ): Promise<string> {
    const existing = this.view.tabs.find((t) => t.resource.ref.id === resource.ref.id);
    if (existing) {
      this.show(existing.id);
      return Promise.resolve(existing.id);
    }
    // A second click while this resource's open waits: the same open, one tab.
    const inFlight = this.opening.get(resource.ref.id);
    if (inFlight) return inFlight;
    const p = this.openNew(machineId, machineAlias, resource, transport).finally(() =>
      this.opening.delete(resource.ref.id),
    );
    this.opening.set(resource.ref.id, p);
    return p;
  }

  private async openNew(
    machineId: string,
    machineAlias: string,
    resource: InventoryItem,
    transport: Transport,
  ): Promise<string> {
    const closed = () => new DOMException('the workspace was closed (signed out)', 'AbortError');
    if (this.signal.aborted) throw closed();
    const ids = { cpOrigin: this.cfg.cpOrigin, userId: this.userId, machineId, resourceId: resource.ref.id };
    const origin = await resourceOrigin(ids, this.cfg.originSuffix, this.cfg.originPort);
    const core = resource.ref.kind === 'app' ? await originCore(ids) : null;
    if (this.signal.aborted) throw closed();
    // The lem-frames lock first: a clear under way (it holds the lock
    // exclusively, one origin at a time) ends before this origin is taken off
    // the pending list and framed, and none starts while it is held (review
    // signout-clear-1, S1).
    this.update({ waiting: this.view.waiting + 1 });
    try {
      await this.holdLock();
    } finally {
      this.update({ waiting: this.view.waiting - 1 });
    }
    // Signed out while it waited (here or in another tab): sign-out has
    // already moved the recorded origins to pending, so recording, un-pending
    // or framing this one now would leave its data behind, untold (review
    // signout-clear-2, M1).
    if (this.signal.aborted) {
      if (this.view.tabs.length === 0) this.dropLock();
      throw closed();
    }
    if (core !== null) {
      // Recorded before the frame exists, so sign-out clears it. Nothing is
      // awaited from the check above to the frame.
      const entry = { user_id: this.userId, core };
      recordOrigin(localStorage, entry);
      // Opened again by its own user: its data is theirs, no longer pending.
      unpend(localStorage, entry);
    }
    const kind = resource.ref.kind;
    const host = new FrameHost(kind, origin, `${kind === 'app' ? 'App' : 'Terminal'}: ${resource.label}`);
    const conn = new ResourceConnection({
      cpOrigin: this.cfg.cpOrigin,
      build: this.cfg.build,
      userId: this.userId,
      machineId,
      resource,
      api: this.api,
      signaling: this.signaling,
      host,
      limiter: this.limiter,
      transport,
    });
    const id = `tab-${++this.seq}`;
    this.update({ tabs: [...this.view.tabs, { id, machineId, machineAlias, resource, conn, host }] });
    this.show(id);
    return id;
  }

  show(tabId: string): void {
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
    if (!this.view.panes.includes(tabId)) this.show(tabId);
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

  close(tabId: string, reason: 'user' | 'signout' = 'user'): void {
    const tab = this.view.tabs.find((t) => t.id === tabId);
    if (!tab) return;
    tab.conn.close(reason);
    const tabs = this.view.tabs.filter((t) => t.id !== tabId);
    const panes = this.view.panes.map((p) => (p === tabId ? null : p)) as [string | null, string | null];
    this.update({ tabs, panes, full: this.view.full === tabId ? null : this.view.full });
    if (tabs.length === 0) this.dropLock();
  }

  /** Sign-out: every frame goes, then the lock. */
  closeAll(): void {
    this.ended.abort();
    for (const t of [...this.view.tabs]) this.close(t.id, 'signout');
    this.dropLock();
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
