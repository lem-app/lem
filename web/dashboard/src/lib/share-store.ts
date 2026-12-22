// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Sharing off: no sharing request is ever made; a not_found while on turns it off too.

import { createContext, useContext, useEffect, useSyncExternalStore } from 'react';
import { ProblemError, type Api } from '@/api/client';
import type { ShareItem, SharedListResponse } from '@/api/types';
import type { Loaded } from '@/app-context';
import { activatedAt, isAppShare, SHARE_POLL_MS } from './sharing';

export type SharingState = 'on' | 'off';
export type ListKind = 'owned' | 'shared';

export interface SharingSnapshot {
  state: SharingState;
  apps: boolean;
  owned: Loaded<ShareItem[]>;
  shared: Loaded<ShareItem[]>;
  sharedMore: number;
  seenAt: number;
  // The owner's list was not read at its latest poll: what is kept of it may be out of date.
  ownedFailed: boolean;
}

export type SharingEvent =
  | { kind: 'accepted'; share: ShareItem }
  | { kind: 'joined'; share: ShareItem }
  | { kind: 'invited'; share: ShareItem }
  | { kind: 'given'; share: ShareItem };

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

export function sharedBadge(snap: Pick<SharingSnapshot, 'shared' | 'sharedMore' | 'seenAt'>): number {
  if (snap.shared.state !== 'ok') return 0;
  const invited = snap.shared.value.filter((s) => s.state === 'invited').length + snap.sharedMore;
  const given = snap.shared.value.filter((s) => (activatedAt(s) ?? 0) > snap.seenAt).length;
  return invited + given;
}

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
  ownedFailed: false,
};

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
  private readonly inflight: Record<ListKind, Promise<unknown> | null> = { owned: null, shared: null };
  private stopped = false;

  constructor(
    private readonly api: Pick<Api, 'shares' | 'shared'>,
    private readonly seen: {
      on: boolean;
      apps?: boolean;
      storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
      key?: string;
      // Whether the owner may be told that someone has access. Without it, the control plane's word is taken.
      access?: (s: ShareItem) => boolean;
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
          ownedFailed: false,
        }
      : OFF;
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisible);
  }

  onEvent(fn: (e: SharingEvent) => void): () => void {
    this.events.add(fn);
    return () => this.events.delete(fn);
  }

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

  refresh = (kind: ListKind): Promise<void> => this.load(kind).then(() => {});

  readPolled = async (): Promise<'ok'> => {
    for (const k of ['owned', 'shared'] as const) {
      if (this.polls[k] === 0) continue;
      const e = await this.load(k);
      if (e !== undefined) throw e;
    }
    return 'ok';
  };

  private load(kind: ListKind): Promise<unknown> {
    if (this.stopped || this.snap.state === 'off') return Promise.resolve(undefined);
    const running = this.inflight[kind];
    if (running !== null) return running;
    const p = (kind === 'owned' ? this.api.shares() : this.api.shared())
      .then(
        (r): unknown => {
          if (this.stopped) return undefined;
          const before = this.snap[kind];
          // Where apps are not shared, an app share a control plane still lists gives no access:
          // not shown.
          const listed = this.snap.apps ? r.shares : r.shares.filter((s) => !isAppShare(s));
          const access = this.seen.access ?? (() => true);
          const shares =
            kind === 'owned'
              ? listed.map((s) =>
                  s.joined_notice === true && !access(s) ? { ...s, joined_notice: false } : s,
                )
              : listed;
          this.set({
            state: 'on',
            [kind]: { state: 'ok', value: shares },
            ...(kind === 'shared'
              ? { sharedMore: moreInvitations(r as SharedListResponse) }
              : { ownedFailed: false }),
          });
          if (before.state === 'ok')
            for (const ev of sharingEvents(kind, before.value, shares))
              if (ev.kind !== 'joined' || access(ev.share)) for (const fn of this.events) fn(ev);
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
          if (this.snap[kind].state !== 'ok')
            this.set({ [kind]: { state: 'error', message: e instanceof Error ? e.message : 'Failed.' } });
          if (kind === 'owned' && !this.snap.ownedFailed) this.set({ ownedFailed: true });
          return e;
        },
      )
      .finally(() => {
        this.inflight[kind] = null;
      });
    this.inflight[kind] = p;
    return p;
  }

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

  stop(): void {
    for (const k of ['owned', 'shared'] as const) {
      const t = this.timers[k];
      if (t !== null) clearInterval(t);
      this.timers[k] = null;
    }
  }

  close(): void {
    this.stop();
    this.stopped = true;
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisible);
  }
}

export const SharingContext = createContext<SharingStore | null>(null);

const noSubscription = () => () => {};

export function useSharing(): SharingSnapshot {
  const store = useContext(SharingContext);
  return useSyncExternalStore(store === null ? noSubscription : store.subscribe, () =>
    store === null ? OFF : store.getSnapshot(),
  );
}

export function useSharingStore(): SharingStore | null {
  return useContext(SharingContext);
}

export function useAppSharing(): boolean {
  const s = useSharing();
  return s.state === 'on' && s.apps;
}

export function usePoll(kind: ListKind, when = true): void {
  const store = useContext(SharingContext);
  useEffect(() => {
    if (store === null || !when) return;
    return store.poll(kind);
  }, [store, kind, when]);
}
