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
 * The store asks once, at sign-in (GET /v1/shares, which the owner's list
 * needs anyway): not_found means off, and then nothing about sharing shows
 * and no other sharing request is ever made. Any other failure leaves it
 * unknown (nothing shows), and the next read asks again.
 *
 * While a page that shows a list is open (usePoll), that list is read every
 * SHARE_POLL_MS (there is no push in phase 1); each list is also read on
 * demand after a change (refresh).
 */

import { createContext, useContext, useEffect, useSyncExternalStore } from 'react';
import { ProblemError, type Api } from '@/api/client';
import type { ShareItem, SharedListResponse } from '@/api/types';
import type { Loaded } from '@/app-context';
import { SHARE_POLL_MS } from './sharing';

export type SharingState = 'unknown' | 'on' | 'off';
export type ListKind = 'owned' | 'shared';

export interface SharingSnapshot {
  state: SharingState;
  /** The shares the user made (GET /v1/shares), newest first. */
  owned: Loaded<ShareItem[]>;
  /** Shared with me (GET /v1/shared). */
  shared: Loaded<ShareItem[]>;
  /** Invitations to the user beyond those Shared with me lists. */
  sharedMore: number;
}

const OFF: SharingSnapshot = {
  state: 'off',
  owned: { state: 'ok', value: [] },
  shared: { state: 'ok', value: [] },
  sharedMore: 0,
};

/** Open invitations the list does not hold. */
function moreInvitations(r: SharedListResponse): number {
  if (r.invitations_total === undefined) return 0;
  const shown = r.shares.filter((s) => s.state === 'invited').length;
  return Math.max(0, r.invitations_total - shown);
}

export class SharingStore {
  private snap: SharingSnapshot = {
    state: 'unknown',
    owned: { state: 'loading' },
    shared: { state: 'loading' },
    sharedMore: 0,
  };
  private readonly listeners = new Set<() => void>();
  private readonly polls: Record<ListKind, number> = { owned: 0, shared: 0 };
  private readonly timers: Record<ListKind, ReturnType<typeof setInterval> | null> = {
    owned: null,
    shared: null,
  };
  private readonly inflight: Record<ListKind, Promise<void> | null> = { owned: null, shared: null };
  private stopped = false;

  constructor(private readonly api: Pick<Api, 'shares' | 'shared'>) {}

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = (): SharingSnapshot => this.snap;

  private set(p: Partial<SharingSnapshot>): void {
    this.snap = { ...this.snap, ...p };
    for (const fn of this.listeners) fn();
  }

  /** Reads a list again (the owner's list is also the probe). Once sharing
   * is known to be off, nothing is sent. */
  refresh = (kind: ListKind): Promise<void> => {
    if (this.stopped || this.snap.state === 'off') return Promise.resolve();
    if (kind === 'shared' && this.snap.state !== 'on') return this.refresh('owned');
    const running = this.inflight[kind];
    if (running !== null) return running;
    const p = (kind === 'owned' ? this.api.shares() : this.api.shared())
      .then(
        (r) => {
          if (this.stopped) return;
          this.set({ state: 'on', [kind]: { state: 'ok', value: r.shares } });
          if (kind === 'shared') this.set({ sharedMore: moreInvitations(r) });
        },
        (e: unknown) => {
          if (this.stopped) return;
          if (e instanceof ProblemError && e.problem.code === 'not_found') {
            this.stop();
            this.snap = OFF;
            for (const fn of this.listeners) fn();
            return;
          }
          // A list already shown stays; one never read says why.
          if (this.snap[kind].state !== 'ok')
            this.set({ [kind]: { state: 'error', message: e instanceof Error ? e.message : 'Failed.' } });
        },
      )
      .finally(() => {
        this.inflight[kind] = null;
      });
    this.inflight[kind] = p;
    return p;
  };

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

/** Reads `kind` every SHARE_POLL_MS while the caller is mounted (and
 * `when`). */
export function usePoll(kind: ListKind, when = true): void {
  const store = useContext(SharingContext);
  useEffect(() => {
    if (store === null || !when) return;
    return store.poll(kind);
  }, [store, kind, when]);
}
