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
 *     working here, says "not saved" and is tried again (backing off); once
 *     it succeeds, what was done meanwhile is merged into what is stored
 *     (mergeDocs), not written over it.
 *   - A change here is written about DEBOUNCE_MS later, over the revision
 *     last read or written; the page going away (hidden, pagehide) sends it
 *     at once. Every write goes with keepalive (a document is at most 32 KiB,
 *     about 24 KB in practice, ADR-0015 M-10; one write in flight at most,
 *     so within the 64 KiB keepalive allowance), so one under way outlives
 *     the page. A write is only ever sent over a
 *     revision the control plane answered, never a guessed one, which could
 *     write over another device's change unmerged. So when the page goes
 *     while a read or write is under way, what changed since waits for its
 *     answer and is sent then, if the page still lives; if it does not, that
 *     last change is lost here (it was never stored, so nothing merges it).
 *   - A stale revision (another device wrote since) comes back with what is
 *     stored: that is adopted, this page's own change is applied to it again
 *     (tabs opened or closed, the arrangement), and the result written. Past
 *     MAX_CONFLICTS in a row the stored one is kept as it is.
 *   - When the page is shown again (at most every VISIBLE_MS) or the window
 *     gets focus (at most every REFOCUS_MS, as the inventory: focus comes
 *     back from every frame the user clicks in), and nothing of this page's
 *     is waiting to be written, the document is read again: if another
 *     device moved it on, it is adopted. No push, no polling.
 *   - Every answer names the user whose document it is. One for another
 *     user than this page's (the browser's session became someone else's,
 *     signed in in another tab) is never adopted, nothing is written after,
 *     and the page is told (onForeign): this sign-in has ended here.
 *   - A document of a later version than this build's (version 2, ADR-0015
 *     §4.5) is never adopted, merged into or written over: the page says
 *     "not saved" and writes nothing until a read finds version 1 again.
 *   - Signed out (401): it stops. A write the control plane refuses as it
 *     stands (400, 413, 403) is not sent again until the workspace changes.
 *
 * It stops when the workspace closes (sign-out): nothing is read or written
 * after. The document is the user's on the control plane; this browser
 * keeps none of it.
 */

import type { Api } from '@/api/client';
import { ProblemError } from '@/api/client';
import type { WorkspaceState, WorkspaceStateV2 } from '@/api/types';
import { REFOCUS_MS } from '@/lib/inventory';
import {
  EMPTY_DOC,
  MAX_TABS,
  lostInMerge,
  mergeDocs,
  sameDoc,
  sanitize,
  type WorkspaceDoc,
} from './workspace-doc';
import type { Workspace } from './workspace';

export const DEBOUNCE_MS = 1000;
/** Waits before trying a failed read or write again, then the last one. */
export const RETRY_MS = [2000, 5000, 15_000, 30_000, 60_000] as const;
/** Conflicts in a row after which the stored document is taken as it is. */
export const MAX_CONFLICTS = 2;
/** Shown again: the document is read if the last read is older than this. */
export const VISIBLE_MS = 2000;
export { REFOCUS_MS };

/**
 *   loading  the document has not been read yet
 *   saved    what is shown is what is stored
 *   saving   a change waits to be written, or is being written
 *   unsaved  reading or writing failed (tried again, unless signed out or
 *            refused as it stands)
 */
export type SyncStatus = 'loading' | 'saved' | 'saving' | 'unsaved';

type Doc = Pick<Workspace, 'toDoc' | 'adopt' | 'subscribe' | 'signal'> & Partial<Pick<Workspace, 'tell'>>;

export interface SyncOptions {
  debounceMs?: number;
  /** An answer for another user than `userId`: this page's sign-in ended. */
  onForeign?: () => void;
}

/** Problems a write is refused for as it stands: sending it again cannot help. */
const AS_IT_STANDS = new Set(['bad_request', 'too_large', 'forbidden_origin']);

export class WorkspaceSync {
  private readonly ws: Doc;
  private readonly api: Pick<Api, 'workspace' | 'putWorkspace'>;
  private readonly userId: string;
  private readonly debounceMs: number;
  private readonly onForeign: () => void;
  /** What is stored as last read or written; null before the first read. */
  private base: { revision: number; doc: WorkspaceDoc } | null = null;
  private state: SyncStatus = 'loading';
  private timer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private busy = false;
  /** The page went away while a read or write was under way: what waits
   * is sent the moment that answers, not a debounce later. */
  private hurry = false;
  /** When the last read started (Date.now()). */
  private lastRead = 0;
  /** The document a write was refused for as it stands (not sent again). */
  private refused: WorkspaceDoc | null = null;
  private failures = 0;
  private conflicts = 0;
  /** What is stored is of a later version than this build's: nothing is
   * adopted or written until a read finds version 1. */
  private newer = false;
  private stopped = false;
  private readonly listeners = new Set<() => void>();
  private readonly offs: (() => void)[] = [];

  constructor(ws: Doc, api: Pick<Api, 'workspace' | 'putWorkspace'>, userId: string, opts: SyncOptions = {}) {
    this.ws = ws;
    this.api = api;
    this.userId = userId;
    this.debounceMs = opts.debounceMs ?? DEBOUNCE_MS;
    this.onForeign = opts.onForeign ?? (() => {});
  }

  /** Reads the document, then follows the workspace and the page. */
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

  /** Not for this page's user: stop, adopt and write nothing, and say so. */
  private foreign(userId: string): boolean {
    if (userId === this.userId) return false;
    this.ended();
    return true;
  }

  /** The control plane refused this page's user (user_mismatch), or
   * answered for another: this sign-in has ended here. */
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
      if (this.refused !== null && sameDoc(this.ws.toDoc(), this.refused)) return;
      this.refused = null;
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

  /** The page goes away: what waits is sent now. While a read or write is
   * under way it is sent the moment that answers, over the revision it
   * answers: never over a guessed one. */
  private flush = (): void => {
    if (this.stopped || this.base === null || this.newer || !this.pending()) return;
    if (this.refused !== null && sameDoc(this.ws.toDoc(), this.refused)) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.busy) {
      this.hurry = true;
      return;
    }
    void this.write();
  };

  /** What waits is written now if the page went away, else `ms` later. */
  private next(ms: number): void {
    if (!this.hurry) {
      this.schedule(ms);
      return;
    }
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    void this.write();
  }

  /** Shown again or focused: read the document unless a change waits, or
   * it was read less than `minMs` ago. */
  private refresh(minMs: number): void {
    if (this.stopped || this.busy) return;
    if (this.base !== null && Date.now() - this.lastRead < minMs) return;
    if (this.base === null || this.newer || !this.pending()) void this.load();
  }

  /** A stored document of a later version: say so, adopt and write nothing.
   * The check every answer passes before it is used (ADR-0015 §4.5). */
  private later(state: WorkspaceState): state is WorkspaceStateV2 {
    if (state.v === 1) {
      this.newer = false;
      return false;
    }
    this.newer = true;
    this.set('unsaved');
    return true;
  }

  /** Signed out: nothing more is read or written. */
  private signedOut(e: unknown): boolean {
    if (!(e instanceof ProblemError && e.problem.code === 'unauthenticated')) return false;
    this.stop();
    this.set('unsaved');
    return true;
  }

  /** Reads the document; adopts it if it moved on (merging this page's
   * changes when there are any). */
  private async load(): Promise<void> {
    if (this.stopped || this.busy) return;
    this.busy = true;
    this.lastRead = Date.now();
    let ok = false;
    try {
      const r = await this.api.workspace();
      if (this.stopped || this.foreign(r.user_id)) return;
      const state = r.state;
      if (this.later(state)) return;
      ok = true;
      this.failures = 0;
      if (this.retryTimer !== null && this.base === null) clearTimeout(this.retryTimer);
      const remote = sanitize(state);
      const base = this.base;
      if (base === null || r.revision !== base.revision) {
        const local = this.ws.toDoc();
        const from = base?.doc ?? EMPTY_DOC;
        this.base = { revision: r.revision, doc: remote };
        this.take(from, local, remote, false);
      }
    } catch (e) {
      if (this.stopped || this.signedOut(e) || this.mismatch(e)) return;
      if (this.base === null) {
        // Not read yet: the workspace works here, unsaved, and the read is
        // tried again.
        this.failures++;
        this.set('unsaved');
        this.retry(() => void this.load());
      }
    } finally {
      this.busy = false;
    }
    if (!ok || this.stopped) return;
    if (this.pending()) {
      this.set('saving');
      this.next(0);
    } else {
      this.hurry = false;
      this.set('saved');
    }
  }

  /** Adopts what is stored, with this page's change since `from` made
   * again on it (unless `as` says to take it as it is). A tab opened here
   * that does not fit is said, not dropped quietly. */
  private take(from: WorkspaceDoc, local: WorkspaceDoc, remote: WorkspaceDoc, asIs: boolean): void {
    if (asIs || sameDoc(local, from)) {
      this.ws.adopt(remote);
      return;
    }
    const merged = mergeDocs(from, local, remote);
    const lost = lostInMerge(from, local, merged);
    this.ws.adopt(merged);
    if (lost > 0)
      this.ws.tell?.(
        `${lost === 1 ? 'A tab' : `${lost} tabs`} opened here did not fit in the workspace (at most ${MAX_TABS} tabs, with those opened on your other devices) and ${lost === 1 ? 'was' : 'were'} closed.`,
      );
  }

  /** Writes the workspace over the revision the control plane last
   * answered (a read, a stored write or a conflict); with keepalive. */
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
    if (!this.pending()) {
      this.set('saved');
      return;
    }
    this.busy = true;
    this.hurry = false;
    const base = this.base;
    const doc = this.ws.toDoc();
    let again = false;
    try {
      const r = await this.api.putWorkspace(this.userId, base.revision, doc);
      if (this.stopped) return;
      if (r.kind === 'conflict' && this.foreign(r.userId)) return;
      this.failures = 0;
      if (this.retryTimer !== null) clearTimeout(this.retryTimer);
      if (r.kind === 'stored') {
        this.conflicts = 0;
        this.base = { revision: r.revision, doc };
      } else {
        // Another device wrote since: its document, with this page's
        // change made again on it, unless that keeps conflicting.
        const state = r.state;
        if (this.later(state)) return;
        const remote = sanitize(state);
        this.base = { revision: r.revision, doc: remote };
        this.conflicts++;
        this.take(base.doc, this.ws.toDoc(), remote, this.conflicts > MAX_CONFLICTS);
        if (this.conflicts > MAX_CONFLICTS) this.conflicts = 0;
        again = true;
      }
    } catch (e) {
      if (this.stopped || this.signedOut(e) || this.mismatch(e)) return;
      this.set('unsaved');
      if (e instanceof ProblemError && AS_IT_STANDS.has(e.problem.code)) {
        // Sending it again cannot help: not until the workspace changes.
        this.refused = doc;
        return;
      }
      this.failures++;
      this.hurry = false;
      this.retry(() => void this.write());
      return;
    } finally {
      this.busy = false;
    }
    if (this.pending()) {
      this.set('saving');
      this.next(again ? 0 : this.debounceMs);
    } else {
      this.hurry = false;
      this.set('saved');
    }
  }
}
