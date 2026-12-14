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

// A t host frames one resource only, so a kind read under any key of it holds for every later one
// (an end's clear needs it).

import type { TabJwk } from '@/api/types';

export const DB_NAME = 'lem-tab';
export const MAX_PENDING = 16;
export const PENDING_MS = 300_000;

export interface PendingOpen {
  i: string;
  key: CryptoKey;
  jwk: TabJwk;
  jkt: string;
  o: string;
  path: string | null;
  time: number;
}

export interface CurrentKey {
  key: CryptoKey;
  jkt: string;
  since: number;
  kind?: 'terminal' | 'app';
}

export interface TabStore {
  putPending(p: PendingOpen, now: number): Promise<void>;
  takePending(i: string, now: number): Promise<PendingOpen | null>;
  newestPath(now: number): Promise<string | null>;
  current(): Promise<CurrentKey | null>;
  setCurrent(c: CurrentKey): Promise<void>;
  setKind(jkt: string, kind: 'terminal' | 'app'): Promise<void>;
  dropCurrent(jkt: string): Promise<void>;
}

export function keepPending(list: readonly PendingOpen[], now: number): PendingOpen[] {
  return list
    .filter((p) => now - p.time >= 0 && now - p.time < PENDING_MS)
    .sort((a, b) => b.time - a.time)
    .slice(0, MAX_PENDING);
}

export class MemoryTabStore implements TabStore {
  pending = new Map<string, PendingOpen>();
  cur: CurrentKey | null = null;

  putPending(p: PendingOpen, now: number): Promise<void> {
    const keep = keepPending([...this.pending.values(), p], now);
    this.pending = new Map(keep.map((x) => [x.i, x]));
    return Promise.resolve();
  }
  takePending(i: string, now: number): Promise<PendingOpen | null> {
    const p = this.pending.get(i) ?? null;
    this.pending.delete(i);
    return Promise.resolve(p !== null && keepPending([p], now).length === 1 ? p : null);
  }
  newestPath(now: number): Promise<string | null> {
    return Promise.resolve(keepPending([...this.pending.values()], now)[0]?.path ?? null);
  }
  current(): Promise<CurrentKey | null> {
    return Promise.resolve(this.cur);
  }
  setCurrent(c: CurrentKey): Promise<void> {
    const kind = c.kind ?? this.cur?.kind;
    this.cur = kind === undefined ? c : { ...c, kind };
    return Promise.resolve();
  }
  setKind(jkt: string, kind: 'terminal' | 'app'): Promise<void> {
    if (this.cur?.jkt === jkt) this.cur = { ...this.cur, kind };
    return Promise.resolve();
  }
  dropCurrent(jkt: string): Promise<void> {
    if (this.cur?.jkt === jkt) this.cur = null;
    return Promise.resolve();
  }
}

const PENDING = 'pending';
const CURRENT = 'current';
const CURRENT_KEY = 'current';

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('IndexedDB request failed'));
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

export class IdbTabStore implements TabStore {
  private db: Promise<IDBDatabase> | null = null;

  private open(): Promise<IDBDatabase> {
    this.db ??= new Promise((resolve, reject) => {
      const r = indexedDB.open(DB_NAME, 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore(PENDING, { keyPath: 'i' });
        r.result.createObjectStore(CURRENT);
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error ?? new Error('lem-tab did not open'));
      r.onblocked = () => reject(new Error('lem-tab is blocked'));
    });
    return this.db;
  }

  async putPending(p: PendingOpen, now: number): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(PENDING, 'readwrite');
    const s = tx.objectStore(PENDING);
    const all = (await req(s.getAll())) as PendingOpen[];
    const keep = new Set(keepPending([...all, p], now).map((x) => x.i));
    for (const x of all) if (!keep.has(x.i)) s.delete(x.i);
    if (keep.has(p.i)) s.put(p);
    await done(tx);
  }

  async takePending(i: string, now: number): Promise<PendingOpen | null> {
    const db = await this.open();
    const tx = db.transaction(PENDING, 'readwrite');
    const s = tx.objectStore(PENDING);
    const p = ((await req(s.get(i))) as PendingOpen | undefined) ?? null;
    s.delete(i);
    await done(tx);
    return p !== null && keepPending([p], now).length === 1 ? p : null;
  }

  async newestPath(now: number): Promise<string | null> {
    const db = await this.open();
    const all = (await req(db.transaction(PENDING).objectStore(PENDING).getAll())) as PendingOpen[];
    return keepPending(all, now)[0]?.path ?? null;
  }

  async current(): Promise<CurrentKey | null> {
    const db = await this.open();
    const c = (await req(db.transaction(CURRENT).objectStore(CURRENT).get(CURRENT_KEY))) as
      CurrentKey | undefined;
    return c ?? null;
  }

  async setCurrent(c: CurrentKey): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(CURRENT, 'readwrite');
    const s = tx.objectStore(CURRENT);
    const was = (await req(s.get(CURRENT_KEY))) as CurrentKey | undefined;
    const kind = c.kind ?? was?.kind;
    s.put(kind === undefined ? c : { ...c, kind }, CURRENT_KEY);
    await done(tx);
  }

  private async update(jkt: string, fn: (c: CurrentKey) => CurrentKey | null): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(CURRENT, 'readwrite');
    const s = tx.objectStore(CURRENT);
    const c = (await req(s.get(CURRENT_KEY))) as CurrentKey | undefined;
    if (c !== undefined && c.jkt === jkt) {
      const next = fn(c);
      if (next === null) s.delete(CURRENT_KEY);
      else s.put(next, CURRENT_KEY);
    }
    await done(tx);
  }

  setKind(jkt: string, kind: 'terminal' | 'app'): Promise<void> {
    return this.update(jkt, (c) => ({ ...c, kind }));
  }

  dropCurrent(jkt: string): Promise<void> {
    return this.update(jkt, () => null);
  }
}
