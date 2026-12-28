// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A t host frames one resource only, so a kind read under any key of it holds for every later one
// (an end's clear needs it).

import type { TabJwk } from '@/api/types';
import type { Handover } from '@/lock/tab';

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
  // The order they were kept in: a clock can be set back. An older page kept one without it.
  seq?: number;
  // Set when the dashboard asked for a key of this tab's own: the open then goes live only with the
  // dashboard's answer to it, which n tells from anyone else's.
  lock?: { key: CryptoKey; pub: Uint8Array; n: string };
}

// What the dashboard handed over, and the key it names. The machine's key in it outlives the rest: a
// tab that has let go of its key and its delegation still holds the machine to it.
export interface Held {
  handover: Handover;
  key: CryptoKey | null;
  // Hashed: the run of the browser it came in, the only one it is good in where the person does not
  // trust that.
  run?: string;
}

export interface CurrentKey {
  key: CryptoKey;
  jkt: string;
  since: number;
  kind?: 'terminal' | 'app';
}

export interface TabStore {
  putPending(p: Omit<PendingOpen, 'seq'>, now: number): Promise<void>;
  takePending(i: string, now: number): Promise<PendingOpen | null>;
  newestPath(now: number): Promise<string | null>;
  current(): Promise<CurrentKey | null>;
  // lock, in the same transaction: what to hold from now on, null for nothing. Without it what is held
  // stays.
  // name: without one, the name kept before stays.
  setCurrent(c: CurrentKey, lock?: Held | null, name?: string): Promise<void>;
  held(): Promise<Held | null>;
  name(): Promise<string | null>;
  // Lets go of the key, the delegation and the name, and keeps the machine's key.
  letGo(): Promise<void>;
  setKind(jkt: string, kind: 'terminal' | 'app'): Promise<void>;
  dropCurrent(jkt: string): Promise<void>;
}

export function keepPending(list: readonly PendingOpen[], now: number): PendingOpen[] {
  return list
    .filter((p) => now - p.time < PENDING_MS)
    .sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0))
    .slice(0, MAX_PENDING);
}

function addPending(list: readonly PendingOpen[], p: Omit<PendingOpen, 'seq'>, now: number): PendingOpen[] {
  const seq = Math.max(0, ...list.map((x) => x.seq ?? 0)) + 1;
  return keepPending([...list, { ...p, seq }], now);
}

const withoutKey = (h: Held): Held => ({
  handover: { ...h.handover, delegation: null, lockKey: null },
  key: null,
});

export class MemoryTabStore implements TabStore {
  lock: Held | null = null;
  called: string | null = null;
  pending = new Map<string, PendingOpen>();
  cur: CurrentKey | null = null;

  putPending(p: Omit<PendingOpen, 'seq'>, now: number): Promise<void> {
    const keep = addPending([...this.pending.values()], p, now);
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
  held(): Promise<Held | null> {
    return Promise.resolve(this.lock);
  }
  name(): Promise<string | null> {
    return Promise.resolve(this.called);
  }
  letGo(): Promise<void> {
    this.called = null;
    if (this.lock !== null) this.lock = withoutKey(this.lock);
    return Promise.resolve();
  }
  setCurrent(c: CurrentKey, lock?: Held | null, name?: string): Promise<void> {
    if (lock !== undefined) this.lock = lock;
    if (name !== undefined) this.called = name;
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
// Beside the current key rather than in a database or a version of their own: one transaction writes
// them all, and an older tab left open cannot hold up an upgrade.
const LOCK_KEY = 'lock';
const NAME_KEY = 'name';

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

  async putPending(p: Omit<PendingOpen, 'seq'>, now: number): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(PENDING, 'readwrite');
    const s = tx.objectStore(PENDING);
    const all = (await req(s.getAll())) as PendingOpen[];
    const keep = addPending(all, p, now);
    for (const x of all) if (!keep.some((k) => k.i === x.i)) s.delete(x.i);
    for (const k of keep) if (k.i === p.i) s.put(k);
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

  async held(): Promise<Held | null> {
    const db = await this.open();
    const h = (await req(db.transaction(CURRENT).objectStore(CURRENT).get(LOCK_KEY))) as Held | undefined;
    return h ?? null;
  }

  async name(): Promise<string | null> {
    const db = await this.open();
    const n: unknown = await req(db.transaction(CURRENT).objectStore(CURRENT).get(NAME_KEY));
    return typeof n === 'string' ? n : null;
  }

  async letGo(): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(CURRENT, 'readwrite');
    const s = tx.objectStore(CURRENT);
    s.delete(NAME_KEY);
    const h = (await req(s.get(LOCK_KEY))) as Held | undefined;
    if (h !== undefined) s.put(withoutKey(h), LOCK_KEY);
    await done(tx);
  }

  async setCurrent(c: CurrentKey, lock?: Held | null, name?: string): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(CURRENT, 'readwrite');
    const s = tx.objectStore(CURRENT);
    if (lock === null) s.delete(LOCK_KEY);
    else if (lock !== undefined) s.put(lock, LOCK_KEY);
    if (name !== undefined) s.put(name, NAME_KEY);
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
