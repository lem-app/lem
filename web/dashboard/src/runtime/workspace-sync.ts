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
 * Keeps the workspace the same on every device: the control plane holds one
 * document per user (GET and PUT /v1/workspace, with a revision), and this
 * store reads it into the Workspace and writes the Workspace's changes back.
 *
 *   - At sign-in it reads the document and the workspace adopts it (tabs
 *     come idle: runtime/workspace.ts connects them lazily). Nothing is
 *     written before that first read succeeded, so a page that has not read
 *     the document can never wipe it. A read that fails leaves the workspace
 *     working here, says "not saved" and is tried again (backing off, and on
 *     focus); once it succeeds, what was done meanwhile is merged into what
 *     is stored (mergeDocs), not written over it.
 *   - A change here is written about DEBOUNCE_MS later, over the revision
 *     last read or written; the page going away (hidden, pagehide) sends it
 *     at once, with keepalive.
 *   - A stale revision (another device wrote since) comes back with what is
 *     stored: that is adopted, this page's own change is applied to it again
 *     (tabs opened or closed, the arrangement), and the result written. Past
 *     MAX_CONFLICTS in a row the stored one is kept as it is.
 *   - When the window gets focus or becomes visible, and nothing of this
 *     page's is waiting to be written, the document is read again: if
 *     another device moved it on, it is adopted (new tabs idle, tabs closed
 *     there closed here). No push, no polling.
 *
 * It stops when the workspace closes (sign-out): nothing is read or written
 * after. The document is the user's on the control plane; this browser
 * keeps none of it.
 */

import type { Api } from '@/api/client';
import { ProblemError } from '@/api/client';
import { EMPTY_DOC, mergeDocs, sameDoc, sanitize, type WorkspaceDoc } from './workspace-doc';
import type { Workspace } from './workspace';

export const DEBOUNCE_MS = 1000;
/** Waits before trying a failed read or write again, then the last one. */
export const RETRY_MS = [2000, 5000, 15_000, 30_000, 60_000] as const;
/** Conflicts in a row after which the stored document is taken as it is. */
export const MAX_CONFLICTS = 2;

/**
 *   loading  the document has not been read yet
 *   saved    what is shown is what is stored
 *   saving   a change waits to be written, or is being written
 *   unsaved  reading or writing failed; tried again
 */
export type SyncStatus = 'loading' | 'saved' | 'saving' | 'unsaved';

type Doc = Pick<Workspace, 'toDoc' | 'adopt' | 'subscribe' | 'signal'>;

export class WorkspaceSync {
  private readonly ws: Doc;
  private readonly api: Pick<Api, 'workspace' | 'putWorkspace'>;
  private readonly debounceMs: number;
  /** What is stored as last read or written; null before the first read. */
  private base: { revision: number; doc: WorkspaceDoc } | null = null;
  private state: SyncStatus = 'loading';
  private timer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private busy = false;
  private failures = 0;
  private conflicts = 0;
  private stopped = false;
  private readonly listeners = new Set<() => void>();
  private readonly offs: (() => void)[] = [];

  constructor(ws: Doc, api: Pick<Api, 'workspace' | 'putWorkspace'>, opts: { debounceMs?: number } = {}) {
    this.ws = ws;
    this.api = api;
    this.debounceMs = opts.debounceMs ?? DEBOUNCE_MS;
  }

  /** Reads the document, then follows the workspace and the page. */
  start(): void {
    if (this.ws.signal.aborted) {
      this.stop();
      return;
    }
    this.offs.push(this.ws.subscribe(this.changed));
    const onVisibility = () => (document.visibilityState === 'hidden' ? this.flush() : this.refresh());
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', this.refresh);
    window.addEventListener('pagehide', this.flush);
    this.offs.push(() => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', this.refresh);
      window.removeEventListener('pagehide', this.flush);
    });
    const end = () => this.stop();
    this.ws.signal.addEventListener('abort', end, { once: true });
    this.offs.push(() => this.ws.signal.removeEventListener('abort', end));
    void this.load();
  }

  /** Nothing is read or written after (sign-out). */
  stop(): void {
    this.stopped = true;
    this.clear();
    for (const off of this.offs.splice(0)) off();
  }

  get status(): SyncStatus {
    return this.state;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = (): SyncStatus => this.state;

  private set(s: SyncStatus): void {
    if (s === this.state) return;
    this.state = s;
    for (const fn of this.listeners) fn();
  }

  /** Something of this page's is not stored yet. */
  private pending(): boolean {
    return this.base !== null && !sameDoc(this.ws.toDoc(), this.base.doc);
  }

  private changed = (): void => {
    if (this.stopped || this.base === null) return;
    if (this.pending()) {
      if (this.state !== 'unsaved') this.set('saving');
      this.schedule(this.debounceMs);
    } else if (this.state === 'saving' && !this.busy) this.set('saved');
  };

  private schedule(ms: number): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.write(false);
    }, ms);
  }

  private clear(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.timer = null;
    this.retryTimer = null;
  }

  private retry(then: () => void): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    const ms = RETRY_MS[Math.min(this.failures, RETRY_MS.length) - 1] ?? RETRY_MS[0];
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      then();
    }, ms);
  }

  /** The page goes away: what waits is sent now, with keepalive. */
  private flush = (): void => {
    if (this.stopped || this.busy || !this.pending()) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    void this.write(true);
  };

  /** Focus or visible again: read the document unless a change waits. */
  private refresh = (): void => {
    if (this.stopped || this.busy) return;
    if (this.base === null || !this.pending()) void this.load();
  };

  /** Reads the document; adopts it if it moved on (merging this page's
   * changes when there are any). */
  private async load(): Promise<void> {
    if (this.stopped || this.busy) return;
    this.busy = true;
    let ok = false;
    try {
      const r = await this.api.workspace();
      if (this.stopped) return;
      ok = true;
      this.failures = 0;
      if (this.retryTimer !== null && this.base === null) clearTimeout(this.retryTimer);
      const remote = sanitize(r.state);
      const base = this.base;
      if (base === null || r.revision !== base.revision) {
        const local = this.ws.toDoc();
        const from = base?.doc ?? EMPTY_DOC;
        this.base = { revision: r.revision, doc: remote };
        this.ws.adopt(sameDoc(local, from) ? remote : mergeDocs(from, local, remote));
      }
    } catch (e) {
      if (this.stopped) return;
      if (this.base === null) {
        // Not read yet: the workspace works here, unsaved, and the read is
        // tried again. An expired session ends with the sign-out instead.
        this.failures++;
        this.set('unsaved');
        if (!(e instanceof ProblemError && e.problem.code === 'unauthenticated'))
          this.retry(() => void this.load());
      }
    } finally {
      this.busy = false;
    }
    if (!ok || this.stopped) return;
    if (this.pending()) {
      this.set('saving');
      this.schedule(0);
    } else this.set('saved');
  }

  /** Writes the workspace over the revision last known. */
  private async write(keepalive: boolean): Promise<void> {
    if (this.stopped || this.base === null) return;
    if (this.busy) {
      this.schedule(this.debounceMs);
      return;
    }
    if (!this.pending()) {
      this.set('saved');
      return;
    }
    this.busy = true;
    const base = this.base;
    const doc = this.ws.toDoc();
    let again = false;
    try {
      const r = await this.api.putWorkspace(base.revision, doc, { keepalive });
      if (this.stopped) return;
      this.failures = 0;
      if (this.retryTimer !== null) clearTimeout(this.retryTimer);
      if (r.kind === 'stored') {
        this.conflicts = 0;
        this.base = { revision: r.revision, doc };
      } else {
        // Another device wrote since: its document, with this page's
        // change made again on it, unless that keeps conflicting.
        const remote = sanitize(r.state);
        this.base = { revision: r.revision, doc: remote };
        this.conflicts++;
        this.ws.adopt(this.conflicts > MAX_CONFLICTS ? remote : mergeDocs(base.doc, this.ws.toDoc(), remote));
        if (this.conflicts > MAX_CONFLICTS) this.conflicts = 0;
        again = true;
      }
    } catch {
      if (this.stopped) return;
      this.failures++;
      this.set('unsaved');
      this.retry(() => void this.write(false));
      return;
    } finally {
      this.busy = false;
    }
    if (this.pending()) {
      this.set('saving');
      this.schedule(again ? 0 : this.debounceMs);
    } else this.set('saved');
  }
}
