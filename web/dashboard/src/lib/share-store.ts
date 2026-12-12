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
 * The share lists of one signed-in shell, and whether sharing is on at all.
 *
 * Sharing is off by default on a control plane, and then every sharing
 * route is the uniform not_found an unknown path gets (sharing-api.md §1).
 * GET /v1/me says which (`sharing`, the shell passes it as `on`): off, and
 * nothing about sharing shows and no sharing request is ever made. A
 * not_found while on (a control plane that turned sharing off since) turns
 * it off too.
 *
 * While anything polls a list (usePoll: the shell does, for its notices
 * and badges), that list is read every SHARE_POLL_MS (there is no push in
 * phase 1), not while the page is hidden (there the shell's Activity reads
 * them slowly: readPolled, lib/hidden-poll.ts), and at once when it is shown
 * again; each list is also read on demand after a change (refresh). Each
 * answer after the first is compared with the one before, and what
 * changed for the user goes to onEvent: someone accepted an invitation
 * (the owner's list), an invitation arrived or access was given (Shared
 * with me).
 */

import { createContext, useContext, useEffect, useSyncExternalStore } from 'react';
import { ProblemError, type Api } from '@/api/client';
import type { ShareItem, SharedListResponse } from '@/api/types';
import type { Loaded } from '@/app-context';
import { activatedAt, isAppShare, SHARE_POLL_MS } from './sharing';

export type SharingState = 'on' | 'off';
export type ListKind = 'owned' | 'shared';

export interface SharingSnapshot {
  state: SharingState;
  /** Apps can be shared too (GET /v1/me app_sharing, ADR-0013 §7.1): off,
   * nothing about sharing apps shows, and the lists hold no app share. */
  apps: boolean;
  /** The shares the user made (GET /v1/shares), newest first. */
  owned: Loaded<ShareItem[]>;
  /** Shared with me (GET /v1/shared). */
  shared: Loaded<ShareItem[]>;
  /** Invitations to the user beyond those Shared with me lists. */
  sharedMore: number;
  /** When the user last looked at Shared with me (ms; 0: never). */
  seenAt: number;
}

/** What changed in a list, for the user. */
export type SharingEvent =
  | { kind: 'accepted'; share: ShareItem }
  /** The owner's invitation by email was accepted, which gave access
   * (ADR-0010 §18): told, not asked. */
  | { kind: 'joined'; share: ShareItem }
  | { kind: 'invited'; share: ShareItem }
  | { kind: 'given'; share: ShareItem };

/** What `after` brings that `before` did not have. */
export function sharingEvents(
  kind: ListKind,
  before: readonly ShareItem[],
  after: readonly ShareItem[],
): SharingEvent[] {
  const was = new Map(before.map((s) => [s.id, s]));
  const out: SharingEvent[] = [];
  for (const s of after) {
    const b = was.get(s.id);
    if (kind === 'owned') {
      if (s.state === 'accepted' && b?.state !== 'accepted') out.push({ kind: 'accepted', share: s });
      else if (s.state === 'active' && b?.state === 'invited') out.push({ kind: 'joined', share: s });
    } else if (s.state === 'invited' && b === undefined) out.push({ kind: 'invited', share: s });
    else if (s.state === 'active' && b !== undefined && b.state !== 'active')
      out.push({ kind: 'given', share: s });
  }
  return out;
}

/** The Shared with me count: open invitations, and shares given since the
 * user last looked. */
export function sharedBadge(snap: Pick<SharingSnapshot, 'shared' | 'sharedMore' | 'seenAt'>): number {
  if (snap.shared.state !== 'ok') return 0;
  const invited = snap.shared.value.filter((s) => s.state === 'invited').length + snap.sharedMore;
  const given = snap.shared.value.filter((s) => (activatedAt(s) ?? 0) > snap.seenAt).length;
  return invited + given;
}

/** The Home count: accounts that accepted and wait for the owner, and
 * shares given on acceptance the owner has not dismissed. */
export function waitingBadge(snap: Pick<SharingSnapshot, 'owned'>): number {
  return snap.owned.state === 'ok'
    ? snap.owned.value.filter((s) => s.state === 'accepted' || joined(s)).length
    : 0;
}

/** An active share given on its acceptance, its notice not dismissed. */
export function joined(s: ShareItem): boolean {
  return s.state === 'active' && s.joined_notice === true;
}

const OFF: SharingSnapshot = {
  state: 'off',
  apps: false,
  owned: { state: 'ok', value: [] },
  shared: { state: 'ok', value: [] },
  sharedMore: 0,
  seenAt: 0,
};

/** Open invitations the list does not hold. */
function moreInvitations(r: SharedListResponse): number {
  const shown = r.shares.filter((s) => s.state === 'invited').length;
  return Math.max(0, r.invitations_total - shown);
}

export class SharingStore {
  private snap: SharingSnapshot;
  private readonly listeners = new Set<() => void>();
  private readonly events = new Set<(e: SharingEvent) => void>();
  private readonly onVisible = () => {
    if (document.visibilityState !== 'visible') return;
    for (const k of ['owned', 'shared'] as const) if (this.polls[k] > 0) void this.refresh(k);
  };
  private readonly polls: Record<ListKind, number> = { owned: 0, shared: 0 };
  private readonly timers: Record<ListKind, ReturnType<typeof setInterval> | null> = {
    owned: null,
    shared: null,
  };
  /** A read in flight, to the error it failed with (undefined: none). */
  private readonly inflight: Record<ListKind, Promise<unknown> | null> = { owned: null, shared: null };
  private stopped = false;

  constructor(
    private readonly api: Pick<Api, 'shares' | 'shared'>,
    /** Whether sharing is on, as GET /v1/me said; and where the time the
     * user last looked at Shared with me is kept. */
    private readonly seen: {
      on: boolean;
      /** Apps can be shared too (GET /v1/me app_sharing). */
      apps?: boolean;
      storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
      key?: string;
    },
  ) {
    let seenAt = 0;
    try {
      seenAt = Number(seen.storage?.getItem(seen.key ?? '') ?? 0) || 0;
    } catch {
      // No storage: every given share counts until looked at.
    }
    this.snap = seen.on
      ? {
          state: 'on',
          apps: seen.apps === true,
          owned: { state: 'loading' },
          shared: { state: 'loading' },
          sharedMore: 0,
          seenAt,
        }
      : OFF;
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisible);
  }

  /** What changed for the user in a list read again. */
  onEvent(fn: (e: SharingEvent) => void): () => void {
    this.events.add(fn);
    return () => this.events.delete(fn);
  }

  /** The user is looking at Shared with me now. */
  markSeen(): void {
    const now = Date.now();
    try {
      this.seen.storage?.setItem(this.seen.key ?? '', String(now));
    } catch {
      // Kept for this page only.
    }
    this.set({ seenAt: now });
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = (): SharingSnapshot => this.snap;

  private set(p: Partial<SharingSnapshot>): void {
    this.snap = { ...this.snap, ...p };
    for (const fn of this.listeners) fn();
  }

  /** Reads a list again. While sharing is off, nothing is sent. */
  refresh = (kind: ListKind): Promise<void> => this.load(kind).then(() => {});

  /**
   * Reads the lists something polls, now (the page hidden: lib/hidden-poll.ts,
   * for Activity's notifications). Rejects with the first failure; while
   * sharing is off, nothing is sent.
   */
  readPolled = async (): Promise<'ok'> => {
    for (const k of ['owned', 'shared'] as const) {
      if (this.polls[k] === 0) continue;
      const e = await this.load(k);
      if (e !== undefined) throw e;
    }
    return 'ok';
  };

  /** A list read again, to the error it failed with (undefined: none). */
  private load(kind: ListKind): Promise<unknown> {
    if (this.stopped || this.snap.state === 'off') return Promise.resolve(undefined);
    const running = this.inflight[kind];
    if (running !== null) return running;
    const p = (kind === 'owned' ? this.api.shares() : this.api.shared())
      .then(
        (r): unknown => {
          if (this.stopped) return undefined;
          const before = this.snap[kind];
          // Where apps are not shared, no app share shows (one a control
          // plane still lists gives no access: messages.md, app sharing).
          const shares = this.snap.apps ? r.shares : r.shares.filter((s) => !isAppShare(s));
          this.set({
            state: 'on',
            [kind]: { state: 'ok', value: shares },
            ...(kind === 'shared' ? { sharedMore: moreInvitations(r as SharedListResponse) } : {}),
          });
          if (before.state === 'ok')
            for (const ev of sharingEvents(kind, before.value, shares)) for (const fn of this.events) fn(ev);
          return undefined;
        },
        (e: unknown): unknown => {
          if (this.stopped) return undefined;
          if (e instanceof ProblemError && e.problem.code === 'not_found') {
            this.stop();
            this.snap = OFF;
            for (const fn of this.listeners) fn();
            return undefined;
          }
          // A list already shown stays; one never read says why.
          if (this.snap[kind].state !== 'ok')
            this.set({ [kind]: { state: 'error', message: e instanceof Error ? e.message : 'Failed.' } });
          return e;
        },
      )
      .finally(() => {
        this.inflight[kind] = null;
      });
    this.inflight[kind] = p;
    return p;
  }

  /** Reads `kind` now and every SHARE_POLL_MS until the returned stop is
   * called (by every caller that asked). */
  poll(kind: ListKind): () => void {
    this.polls[kind]++;
    void this.refresh(kind);
    if (this.timers[kind] === null && this.snap.state !== 'off')
      this.timers[kind] = setInterval(() => {
        if (document.visibilityState !== 'hidden') void this.refresh(kind);
      }, SHARE_POLL_MS);
    return () => {
      this.polls[kind]--;
      const t = this.timers[kind];
      if (this.polls[kind] === 0 && t !== null) {
        clearInterval(t);
        this.timers[kind] = null;
      }
    };
  }

  /** Signed out, or sharing found off: no more requests. */
  stop(): void {
    for (const k of ['owned', 'shared'] as const) {
      const t = this.timers[k];
      if (t !== null) clearInterval(t);
      this.timers[k] = null;
    }
  }

  /** The shell went away. */
  close(): void {
    this.stop();
    this.stopped = true;
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisible);
  }
}

export const SharingContext = createContext<SharingStore | null>(null);

const noSubscription = () => () => {};

/** Sharing's state and lists; off where no store is provided (tests, and
 * pages outside the signed-in shell). */
export function useSharing(): SharingSnapshot {
  const store = useContext(SharingContext);
  return useSyncExternalStore(store === null ? noSubscription : store.subscribe, () =>
    store === null ? OFF : store.getSnapshot(),
  );
}

/** The store, or null where none is provided. */
export function useSharingStore(): SharingStore | null {
  return useContext(SharingContext);
}

/** Whether apps can be shared here: sharing on, and the deployment's
 * frames cross-site with its dashboard (me.response app_sharing). */
export function useAppSharing(): boolean {
  const s = useSharing();
  return s.state === 'on' && s.apps;
}

/** Reads `kind` every SHARE_POLL_MS while the caller is mounted (and
 * `when`). */
export function usePoll(kind: ListKind, when = true): void {
  const store = useContext(SharingContext);
  useEffect(() => {
    if (store === null || !when) return;
    return store.poll(kind);
  }, [store, kind, when]);
}
