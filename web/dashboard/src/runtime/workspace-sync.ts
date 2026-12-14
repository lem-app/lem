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

// Nothing is written before the first read succeeded, so a page that never read the document cannot
// wipe it.
// A write goes only over a revision the control plane answered: a guessed one could overwrite
// another device's change unmerged.
// One keepalive write in flight at most, and a document is at most 32 KiB, so it stays within the
// 64 KiB keepalive allowance.

import type { Api } from '@/api/client';
import { ProblemError } from '@/api/client';
import type { WorkspaceState } from '@/api/types';
import { REFOCUS_MS } from '@/lib/inventory';
import { MAX_TABS, type WorkspaceDoc } from './workspace-doc';
import { V1, type DocFormat, type Stored } from './workspace-format';

export const DEBOUNCE_MS = 1000;
export const RETRY_MS = [2000, 5000, 15_000, 30_000, 60_000] as const;
export const MAX_CONFLICTS = 2;
export const VISIBLE_MS = 2000;
export { REFOCUS_MS };

export type SyncStatus = 'loading' | 'saved' | 'saving' | 'unsaved';

export interface SyncedDoc<D> {
  toDoc(): D;
  adopt(doc: D, selected?: string | null): void;
  subscribe(fn: () => void): () => void;
  readonly signal: AbortSignal;
  tell?(notice: string): void;
}

export interface SyncHandle {
  readonly status: SyncStatus;
  readonly refused: boolean;
  subscribe(fn: () => void): () => void;
  start(): void;
  useSaved(): void;
  tryAgain(): void;
  stop(): void;
}

export interface SyncOptions<D> {
  debounceMs?: number;
  onForeign?: () => void;
  format?: DocFormat<D>;
}

// Refused as it stands: sending the same document again cannot succeed.
const AS_IT_STANDS = new Set(['bad_request', 'too_large', 'forbidden_origin']);

export class WorkspaceSync<D = WorkspaceDoc> implements SyncHandle {
  private readonly ws: SyncedDoc<D>;
  private readonly api: Pick<Api, 'workspace' | 'putWorkspace'>;
  private readonly userId: string;
  private readonly debounceMs: number;
  private readonly onForeign: () => void;
  private readonly fmt: DocFormat<D>;
  private base: { revision: number; doc: D; rewrite: boolean } | null = null;
  private state: SyncStatus = 'loading';
  private timer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private busy = false;
  // The page went away mid-request: what waits is sent the moment that answers, not a debounce
  // later.
  private hurry = false;
  private lastRead = 0;
  private refusedDoc: D | null = null;
  private banner = false;
  private failures = 0;
  private conflicts = 0;
  // A later version than this build: nothing is adopted or written until a read finds version 1.
  private newer = false;
  private held = false;
  private deferred: { revision: number; remote: Stored<D>; conflict: boolean } | null = null;
  private stopped = false;
  private readonly listeners = new Set<() => void>();
  private readonly offs: (() => void)[] = [];

  constructor(
    ws: SyncedDoc<D>,
    api: Pick<Api, 'workspace' | 'putWorkspace'>,
    userId: string,
    opts: SyncOptions<D> = {},
  ) {
    this.ws = ws;
    this.api = api;
    this.userId = userId;
    this.debounceMs = opts.debounceMs ?? DEBOUNCE_MS;
    this.onForeign = opts.onForeign ?? (() => {});
    this.fmt = opts.format ?? (V1 as unknown as DocFormat<D>);
  }

  start(): void {
    if (this.ws.signal.aborted) {
      this.stop();
      return;
    }
    this.offs.push(this.ws.subscribe(this.changed));
    const onVisibility = () =>
      document.visibilityState === 'hidden' ? this.flush() : this.refresh(VISIBLE_MS);
    const onFocus = () => this.refresh(REFOCUS_MS);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onFocus);
    window.addEventListener('pagehide', this.flush);
    this.offs.push(() => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('pagehide', this.flush);
    });
    const end = () => this.stop();
    this.ws.signal.addEventListener('abort', end, { once: true });
    this.offs.push(() => this.ws.signal.removeEventListener('abort', end));
    void this.load();
  }

  stop(): void {
    this.stopped = true;
    this.clear();
    for (const off of this.offs.splice(0)) off();
  }

  get status(): SyncStatus {
    return this.state;
  }

  get refused(): boolean {
    return this.banner;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = (): SyncStatus => this.state;

  private set(s: SyncStatus): void {
    if (s === this.state) return;
    this.state = s;
    this.tellAll();
  }

  private tellAll(): void {
    for (const fn of this.listeners) fn();
  }

  private setBanner(on: boolean): void {
    if (this.fmt.version === 1 || on === this.banner) return;
    this.banner = on;
    this.tellAll();
  }

  private pending(): boolean {
    return this.base !== null && (this.base.rewrite || !this.fmt.same(this.ws.toDoc(), this.base.doc));
  }

  private stillRefused(): boolean {
    return this.refusedDoc !== null && this.fmt.same(this.ws.toDoc(), this.refusedDoc);
  }

  private foreign(userId: string): boolean {
    if (userId === this.userId) return false;
    this.ended();
    return true;
  }

  private ended(): void {
    this.stop();
    this.set('unsaved');
    this.onForeign();
  }

  private mismatch(e: unknown): boolean {
    if (!(e instanceof ProblemError && e.problem.code === 'user_mismatch')) return false;
    this.ended();
    return true;
  }

  private changed = (): void => {
    if (this.stopped || this.base === null || this.newer) return;
    if (this.pending()) {
      if (this.stillRefused()) return;
      this.refusedDoc = null;
      if (this.state !== 'unsaved') this.set('saving');
      this.schedule(this.debounceMs);
    } else if (this.state === 'saving' && !this.busy) this.set('saved');
  };

  private schedule(ms: number): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.write();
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

  // While a read or write is under way, what waits goes when it answers, over the revision it
  // answers: never over a guessed one.
  private flush = (): void => {
    if (this.stopped || this.base === null || this.newer || !this.pending()) return;
    if (this.stillRefused()) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.busy) {
      this.hurry = true;
      return;
    }
    void this.write();
  };

  private next(ms: number): void {
    if (!this.hurry) {
      this.schedule(ms);
      return;
    }
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    void this.write();
  }

  private refresh(minMs: number): void {
    if (this.stopped || this.busy) return;
    if (this.base !== null && Date.now() - this.lastRead < minMs) return;
    if (this.base === null || this.newer || !this.pending()) void this.load();
  }

  private later(state: WorkspaceState, revision: number): Stored<D> | null {
    const stored = this.fmt.read(state, revision);
    if (stored !== null) {
      this.newer = false;
      return stored;
    }
    this.newer = true;
    this.set('unsaved');
    return null;
  }

  private signedOut(e: unknown): boolean {
    if (!(e instanceof ProblemError && e.problem.code === 'unauthenticated')) return false;
    this.stop();
    this.set('unsaved');
    return true;
  }

  private async load(): Promise<void> {
    if (this.stopped || this.busy) return;
    this.busy = true;
    this.lastRead = Date.now();
    let ok = false;
    try {
      const r = await this.api.workspace();
      if (this.stopped || this.foreign(r.user_id)) return;
      const remote = this.later(r.state, r.revision);
      if (remote === null) return;
      ok = true;
      this.failures = 0;
      if (this.retryTimer !== null && this.base === null) clearTimeout(this.retryTimer);
      const base = this.base;
      if (base === null || r.revision !== base.revision) this.arrive(r.revision, remote, false);
    } catch (e) {
      if (this.stopped || this.signedOut(e) || this.mismatch(e)) return;
      if (this.base === null) {
        this.failures++;
        this.set('unsaved');
        this.retry(() => void this.load());
      }
    } finally {
      this.busy = false;
    }
    if (!ok || this.stopped) return;
    this.settle(0);
  }

  private settle(ms: number): void {
    if (this.deferred !== null) return;
    if (this.pending()) {
      this.set('saving');
      this.next(ms);
    } else {
      this.hurry = false;
      this.set('saved');
    }
  }

  private arrive(revision: number, remote: Stored<D>, conflict: boolean): void {
    if (this.held) {
      this.deferred = { revision, remote, conflict };
      return;
    }
    const from = this.base?.doc ?? this.fmt.empty;
    const local = this.ws.toDoc();
    this.base = { revision, doc: remote.doc, rewrite: remote.rewrite };
    let asIs = false;
    if (conflict) {
      this.conflicts++;
      asIs = this.conflicts > MAX_CONFLICTS;
      if (asIs) this.conflicts = 0;
    }
    this.take(from, local, remote, asIs);
  }

  private take(from: D, local: D, remote: Stored<D>, asIs: boolean): void {
    if (asIs || this.fmt.same(local, from)) {
      this.ws.adopt(remote.doc, remote.selected);
      return;
    }
    const { doc: merged, lost } = this.fmt.merge(from, local, remote.doc);
    this.ws.adopt(merged);
    if (lost > 0)
      this.ws.tell?.(
        `${lost === 1 ? 'A tab' : `${lost} tabs`} opened here did not fit in the workspace (at most ${MAX_TABS} tabs, with those opened on your other devices) and ${lost === 1 ? 'was' : 'were'} closed.`,
      );
  }

  hold(on: boolean): void {
    if (this.fmt.version === 1 || on === this.held) return;
    this.held = on;
    if (on || this.stopped) return;
    const d = this.deferred;
    this.deferred = null;
    if (d === null) return;
    this.arrive(d.revision, d.remote, d.conflict);
    this.settle(0);
  }

  useSaved(): void {
    const base = this.base;
    if (this.stopped || base === null) return;
    this.refusedDoc = null;
    this.setBanner(false);
    this.ws.adopt(base.doc);
    this.settle(this.debounceMs);
    void this.load();
  }

  tryAgain(): void {
    if (this.stopped) return;
    this.refusedDoc = null;
    this.setBanner(false);
    if (this.pending()) {
      this.set('saving');
      void this.write();
    }
  }

  private async write(): Promise<void> {
    if (this.stopped || this.base === null) return;
    if (this.newer) {
      this.set('unsaved');
      return;
    }
    if (this.busy) {
      this.schedule(this.debounceMs);
      return;
    }
    if (this.deferred !== null) return;
    if (!this.pending()) {
      this.set('saved');
      return;
    }
    const base = this.base;
    const doc = this.ws.toDoc();
    if (!this.fmt.writable(doc, this.userId, base.revision)) {
      // A bug of this build (normalise keeps every document writable): never sent.
      this.refusedDoc = doc;
      this.set('unsaved');
      this.setBanner(true);
      return;
    }
    this.busy = true;
    this.hurry = false;
    let again = false;
    try {
      const r = await this.api.putWorkspace(this.userId, base.revision, this.fmt.wire(doc));
      if (this.stopped) return;
      if (r.kind === 'conflict' && this.foreign(r.userId)) return;
      this.failures = 0;
      if (this.retryTimer !== null) clearTimeout(this.retryTimer);
      if (r.kind === 'stored') {
        this.conflicts = 0;
        this.base = { revision: r.revision, doc, rewrite: false };
        this.setBanner(false);
      } else {
        const remote = this.later(r.state, r.revision);
        if (remote === null) return;
        this.arrive(r.revision, remote, true);
        again = true;
      }
    } catch (e) {
      if (this.stopped || this.signedOut(e) || this.mismatch(e)) return;
      this.set('unsaved');
      if (e instanceof ProblemError && AS_IT_STANDS.has(e.problem.code)) {
        this.refusedDoc = doc;
        this.setBanner(true);
        return;
      }
      this.failures++;
      this.hurry = false;
      this.retry(() => void this.write());
      return;
    } finally {
      this.busy = false;
    }
    this.settle(again ? 0 : this.debounceMs);
  }
}
