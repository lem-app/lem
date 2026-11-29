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
 * tabs with an optional two-pane split. While it has frames, the tab holds
 * the shared Web Lock lem-frames (ADR-0003 §9.4), which sign-out waits on.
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

export interface WorkspaceView {
  tabs: Tab[];
  panes: [string | null, string | null];
  split: boolean;
  focus: 0 | 1;
}

export class Workspace {
  private view: WorkspaceView = { tabs: [], panes: [null, null], split: false, focus: 0 };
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

  /** Opens a resource in a new tab (or focuses its tab) and shows it in the focused pane. */
  async open(
    machineId: string,
    machineAlias: string,
    resource: InventoryItem,
    transport: Transport = 'auto',
  ): Promise<string> {
    const existing = this.view.tabs.find((t) => t.resource.ref.id === resource.ref.id);
    if (existing) {
      this.show(existing.id);
      return existing.id;
    }
    const ids = { cpOrigin: this.cfg.cpOrigin, userId: this.userId, machineId, resourceId: resource.ref.id };
    const origin = await resourceOrigin(ids, this.cfg.originSuffix, this.cfg.originPort);
    // The lem-frames lock first: a signed-out tab's clearing pass that is
    // under way (it holds the lock exclusively) ends before this origin is
    // taken off the pending list and framed, and none starts while it is
    // held (review signout-clear-1, S1).
    await this.holdLock();
    if (resource.ref.kind === 'app') {
      // Recorded before the frame exists, so sign-out clears it.
      const entry = { user_id: this.userId, core: await originCore(ids) };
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
    this.update({ panes });
  }

  setFocus(focus: 0 | 1): void {
    this.update({ focus });
  }

  toggleSplit(): void {
    const split = !this.view.split;
    const panes: [string | null, string | null] = split
      ? this.view.panes
      : [this.view.panes[0] ?? this.view.panes[1], null];
    this.update({ split, panes, focus: 0 });
  }

  close(tabId: string, reason: 'user' | 'signout' = 'user'): void {
    const tab = this.view.tabs.find((t) => t.id === tabId);
    if (!tab) return;
    tab.conn.close(reason);
    const tabs = this.view.tabs.filter((t) => t.id !== tabId);
    const panes = this.view.panes.map((p) => (p === tabId ? null : p)) as [string | null, string | null];
    this.update({ tabs, panes });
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
