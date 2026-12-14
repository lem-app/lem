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

import { createContext, useContext, useEffect, useSyncExternalStore } from 'react';
import type { Api } from '@/api/client';
import type { PresenceEntry, PresenceResponse } from '@/api/types';
import { PRESENCE_POLL_MS } from './sharing';

export const PRESENCE_SLOW_MS = 15_000;

export type PresenceSource = { kind: 'machine'; machineId: string } | { kind: 'share'; shareId: string };

export const sourceKey = (s: PresenceSource): string =>
  s.kind === 'machine' ? `m:${s.machineId}` : `s:${s.shareId}`;

export interface PresenceChange {
  source: PresenceSource;
  resource: string;
  change: 'joined' | 'left';
  entry: PresenceEntry;
}

interface Source {
  source: PresenceSource;
  watchers: number;
  fast: number;
  resources: Map<string, number>;
  last: PresenceResponse | null;
  timer: ReturnType<typeof setTimeout> | null;
  busy: boolean;
}

function keyed(list: readonly PresenceEntry[]): Map<string, PresenceEntry> {
  const out = new Map<string, PresenceEntry>();
  let unnamed = 0;
  for (const e of list) out.set(e.user_id !== undefined ? `u:${e.user_id}:${e.mode}` : `?:${unnamed++}`, e);
  return out;
}

export class PresenceStore {
  private readonly sources = new Map<string, Source>();
  private readonly listeners = new Set<() => void>();
  private readonly changes = new Set<(c: PresenceChange) => void>();
  private version = 0;
  private closed = false;
  private readonly onVisible = () => {
    if (document.visibilityState !== 'visible') return;
    for (const s of this.sources.values()) this.schedule(s, 0);
  };

  constructor(
    private readonly api: Pick<Api, 'machinePresence' | 'sharedPresence'>,
    private readonly self: string,
  ) {
    document.addEventListener('visibilitychange', this.onVisible);
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = (): number => this.version;

  onChange(fn: (c: PresenceChange) => void): () => void {
    this.changes.add(fn);
    return () => this.changes.delete(fn);
  }

  get(source: PresenceSource, resource: string): { online: boolean; people: PresenceEntry[] } | null {
    const last = this.sources.get(sourceKey(source))?.last ?? null;
    if (last === null) return null;
    return {
      online: last.online,
      people: last.attached_by.filter((e) => e.resource === resource && e.user_id !== this.self),
    };
  }

  watch(source: PresenceSource, resource: string, fast: boolean): () => void {
    const key = sourceKey(source);
    let s = this.sources.get(key);
    if (s === undefined) {
      s = { source, watchers: 0, fast: 0, resources: new Map(), last: null, timer: null, busy: false };
      this.sources.set(key, s);
    }
    const src = s;
    src.watchers++;
    if (fast) src.fast++;
    src.resources.set(resource, (src.resources.get(resource) ?? 0) + 1);
    if (src.last === null || fast) this.schedule(src, 0);
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      src.watchers--;
      if (fast) src.fast--;
      const n = (src.resources.get(resource) ?? 1) - 1;
      if (n === 0) src.resources.delete(resource);
      else src.resources.set(resource, n);
      if (src.watchers === 0) {
        if (src.timer !== null) clearTimeout(src.timer);
        this.sources.delete(key);
      }
    };
  }

  private schedule(s: Source, ms: number): void {
    if (this.closed || this.sources.get(sourceKey(s.source)) !== s) return;
    if (s.timer !== null) clearTimeout(s.timer);
    s.timer = setTimeout(() => void this.tick(s), ms);
  }

  private async tick(s: Source): Promise<void> {
    s.timer = null;
    if (this.closed || this.sources.get(sourceKey(s.source)) !== s) return;
    if (document.visibilityState === 'hidden') return;
    if (s.busy) return;
    s.busy = true;
    try {
      const r =
        s.source.kind === 'machine'
          ? await this.api.machinePresence(s.source.machineId)
          : await this.api.sharedPresence(s.source.shareId);
      if (this.closed) return;
      const before = s.last;
      s.last = r;
      this.version++;
      for (const fn of this.listeners) fn();
      if (before !== null) this.compare(s, before, r);
    } catch {
      // The next read tries again; what was shown stays.
    } finally {
      s.busy = false;
    }
    this.schedule(s, s.fast > 0 ? PRESENCE_POLL_MS : PRESENCE_SLOW_MS);
  }

  private compare(s: Source, before: PresenceResponse, after: PresenceResponse): void {
    for (const resource of s.resources.keys()) {
      const was = keyed(before.attached_by.filter((e) => e.resource === resource && e.user_id !== this.self));
      const now = keyed(after.attached_by.filter((e) => e.resource === resource && e.user_id !== this.self));
      for (const [k, e] of now)
        if (!was.has(k)) this.emit({ source: s.source, resource, change: 'joined', entry: e });
      for (const [k, e] of was)
        if (!now.has(k)) this.emit({ source: s.source, resource, change: 'left', entry: e });
    }
  }

  private emit(c: PresenceChange): void {
    for (const fn of this.changes) fn(c);
  }

  close(): void {
    this.closed = true;
    document.removeEventListener('visibilitychange', this.onVisible);
    for (const s of this.sources.values()) if (s.timer !== null) clearTimeout(s.timer);
    this.sources.clear();
  }
}

export const PresenceContext = createContext<PresenceStore | null>(null);

const noSubscription = () => () => {};

export function usePresenceOf(
  source: PresenceSource | null,
  resource: string,
  fast: boolean,
): { online: boolean; people: PresenceEntry[] } | null {
  const store = useContext(PresenceContext);
  const key = source === null ? null : sourceKey(source);
  useSyncExternalStore(store === null ? noSubscription : store.subscribe, () => store?.getSnapshot() ?? 0);
  useEffect(() => {
    if (store === null || source === null) return;
    return store.watch(source, resource, fast);
    // The source is its key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, key, resource, fast]);
  return store === null || source === null ? null : store.get(source, resource);
}

export function usePresenceStore(): PresenceStore | null {
  return useContext(PresenceContext);
}
