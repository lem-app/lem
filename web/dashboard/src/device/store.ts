// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// This browser's signing key, its roster and the machine keys it pinned, per user, at the
// dashboard's origin. The private key is kept as the CryptoKey object, never as bytes: nothing,
// this page's own script included, can export it. Sign-out leaves this database alone, so the
// browser stays linked; only "Sign out and forget this browser" takes it.

export const DB_NAME = 'lem-device';

// The roster as this browser holds it: every entry, first first, each text exactly as signed, and
// where it stands. Written only after the whole chain verified.
export interface StoredChain {
  entries: string[];
  root: Uint8Array;
  seq: number;
  head: Uint8Array;
}

export interface StoredIdentity extends StoredChain {
  keys: CryptoKeyPair;
  // ECDH P-256, made with the signing key and as unexportable: what the account key is boxed to.
  // A record from before box keys has none, and its roster no longer verifies: the device starts
  // afresh in its place.
  box?: CryptoKeyPair;
  // The highest roster sequence whose notices the person has seen here.
  ack?: number;
  // Notices after ack seen one by one: seeing a later one hides none before it.
  seen?: number[];
  // The origin suffix every frame and tab origin of this browser is made under, pinned with the
  // key: the page states its suffix as data its server put there, so the suffix the key was made
  // with, or the one a browser that added this one sealed to it, is the one believed. Empty when a
  // record holds none, which the device refuses: nothing in it says where it was set up.
  suffix: string;
}

// A browser that stored its key before the roster could grow kept its one entry as `entry`.
interface OneEntryIdentity {
  keys: CryptoKeyPair;
  entry: string;
  root: Uint8Array;
  head: Uint8Array;
  suffix?: string;
}

function current(v: StoredIdentity | OneEntryIdentity | undefined): StoredIdentity | null {
  if (v === undefined) return null;
  if ('entries' in v) return { ...v, suffix: v.suffix ?? '' };
  return { keys: v.keys, entries: [v.entry], root: v.root, seq: 0, head: v.head, suffix: v.suffix ?? '' };
}

// A machine's key, written only by the link ceremony in this browser.
export interface MachinePin {
  pub: string;
  key_version: number;
  hostname: string;
}

// The machine's secret as the machine handed it to this browser: a key nothing can export, which
// derives the operation keys and nothing else, and which of the machine's secrets it is.
export interface HeldSecret {
  key: CryptoKey;
  epoch: number;
  // The account's epoch when it was asked for: each removal moves it, and the machine replaces its
  // secret when it takes a removal.
  ae?: number;
}

export interface DeviceStore {
  identity(userId: string): Promise<StoredIdentity | null>;
  // First wins: what another tab stored first is kept and returned, and this one is dropped.
  keepIdentity(userId: string, id: StoredIdentity): Promise<StoredIdentity>;
  // Replaces the chain only while the stored head is still `from`: false, and nothing written,
  // when another tab changed it since it was read. The key is never replaced.
  replaceChain(userId: string, from: Uint8Array, to: StoredChain): Promise<boolean>;
  pins(userId: string): Promise<Map<string, MachinePin>>;
  setPin(userId: string, machineId: string, pin: MachinePin): Promise<void>;
  // Stores the pin only where this machine has none: false, and nothing written, otherwise.
  addPin(userId: string, machineId: string, pin: MachinePin): Promise<boolean>;
  // Raises the seen mark; never lowers it.
  acknowledge(userId: string, seq: number): Promise<void>;
  // Marks one notice seen, and no other.
  see(userId: string, seq: number): Promise<void>;
  // This browser's key, roster and pins for the user: gone, as a browser never set up.
  forget(userId: string): Promise<void>;
  // The next of this browser's operation counters for the machine: each value is handed out once,
  // across tabs too, and never again, since the machine refuses one it took. A plain count, so the
  // control plane that relays it learns nothing but how many operations went before.
  takeCounter(userId: string, machineId: string): Promise<number>;
  // Counts on from past n where the count is below it: the machine's count, which it signed, for a
  // browser whose own went back.
  countPast(userId: string, machineId: string, n: number): Promise<void>;
  secret(userId: string, machineId: string): Promise<HeldSecret | null>;
  keepSecret(userId: string, machineId: string, s: HeldSecret): Promise<void>;
  dropSecret(userId: string, machineId: string): Promise<void>;
}

// What a chain's replacement keeps of the record: everything but the chain.
function withChain(had: StoredIdentity, to: StoredChain): StoredIdentity {
  return {
    keys: had.keys,
    suffix: had.suffix,
    ...(had.box === undefined ? {} : { box: had.box }),
    ...(had.ack === undefined ? {} : { ack: had.ack }),
    ...(had.seen === undefined ? {} : { seen: had.seen }),
    ...copyChain(to),
  };
}

// The seen list with seq in it: only what is after the mark, and no more than a chain holds.
function withSeen(had: StoredIdentity, seq: number): number[] {
  const ack = had.ack ?? -1;
  const out = [...new Set([...(had.seen ?? []), seq])].filter((n) => n > ack).sort((x, y) => x - y);
  return out.slice(-64);
}

export class MemoryDeviceStore implements DeviceStore {
  readonly ids = new Map<string, StoredIdentity>();
  readonly pinned = new Map<string, Map<string, MachinePin>>();
  readonly counters = new Map<string, number>();
  readonly secrets = new Map<string, HeldSecret>();

  identity(userId: string): Promise<StoredIdentity | null> {
    return Promise.resolve(this.ids.get(userId) ?? null);
  }
  keepIdentity(userId: string, id: StoredIdentity): Promise<StoredIdentity> {
    const had = this.ids.get(userId);
    if (had !== undefined) return Promise.resolve(had);
    this.ids.set(userId, id);
    return Promise.resolve(id);
  }
  replaceChain(userId: string, from: Uint8Array, to: StoredChain): Promise<boolean> {
    const had = this.ids.get(userId);
    if (had === undefined || !sameBytes(had.head, from)) return Promise.resolve(false);
    this.ids.set(userId, withChain(had, to));
    return Promise.resolve(true);
  }
  acknowledge(userId: string, seq: number): Promise<void> {
    const had = this.ids.get(userId);
    if (had !== undefined && (had.ack ?? -1) < seq) this.ids.set(userId, { ...had, ack: seq });
    return Promise.resolve();
  }
  see(userId: string, seq: number): Promise<void> {
    const had = this.ids.get(userId);
    if (had !== undefined) this.ids.set(userId, { ...had, seen: withSeen(had, seq) });
    return Promise.resolve();
  }
  forget(userId: string): Promise<void> {
    this.ids.delete(userId);
    this.pinned.delete(userId);
    return Promise.resolve();
  }
  pins(userId: string): Promise<Map<string, MachinePin>> {
    return Promise.resolve(new Map(this.pinned.get(userId)));
  }
  setPin(userId: string, machineId: string, pin: MachinePin): Promise<void> {
    const m = this.pinned.get(userId) ?? new Map<string, MachinePin>();
    m.set(machineId, { ...pin });
    this.pinned.set(userId, m);
    return Promise.resolve();
  }
  addPin(userId: string, machineId: string, pin: MachinePin): Promise<boolean> {
    if (this.pinned.get(userId)?.has(machineId) === true) return Promise.resolve(false);
    return this.setPin(userId, machineId, pin).then(() => true);
  }
  takeCounter(userId: string, machineId: string): Promise<number> {
    const k = `${userId}\n${machineId}`;
    const n = (this.counters.get(k) ?? 0) + 1;
    this.counters.set(k, n);
    return Promise.resolve(n);
  }
  countPast(userId: string, machineId: string, n: number): Promise<void> {
    const k = `${userId}\n${machineId}`;
    this.counters.set(k, Math.max(this.counters.get(k) ?? 0, n));
    return Promise.resolve();
  }
  secret(userId: string, machineId: string): Promise<HeldSecret | null> {
    return Promise.resolve(this.secrets.get(`${userId}\n${machineId}`) ?? null);
  }
  keepSecret(userId: string, machineId: string, s: HeldSecret): Promise<void> {
    this.secrets.set(`${userId}\n${machineId}`, { ...s });
    return Promise.resolve();
  }
  dropSecret(userId: string, machineId: string): Promise<void> {
    this.secrets.delete(`${userId}\n${machineId}`);
    return Promise.resolve();
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function copyChain(c: StoredChain): StoredChain {
  return { entries: [...c.entries], root: c.root.slice(), seq: c.seq, head: c.head.slice() };
}

const IDENTITY = 'identity';
const PINS = 'pins';
const COUNTERS = 'counters';
const SECRETS = 'secrets';
// The database's version: an upgrade adds what an older one lacks.
export const DB_VERSION = 3;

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

interface PinRow extends MachinePin {
  user: string;
  machine: string;
}

export class IdbDeviceStore implements DeviceStore {
  private db: Promise<IDBDatabase> | null = null;

  // A page of a newer version upgrades the database while this one may hold it open: this page
  // closes its connection at once, so the upgrade is not blocked, and opens the database as it is
  // then on its next read, so what it reads is what is stored then. A page that waits on another's
  // old connection waits until that one closes; nothing is read or written meanwhile, and an
  // operation waiting on it ends at its deadline.
  private open(): Promise<IDBDatabase> {
    this.db ??= this.openAt(DB_VERSION).catch((e: unknown) => {
      if (e instanceof DOMException && e.name === 'VersionError') return this.openAt(undefined);
      throw e;
    });
    this.db.catch(() => {
      this.db = null;
    });
    return this.db;
  }

  // version: undefined opens the database at the version it has, a newer page's.
  private openAt(version: number | undefined): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const r = version === undefined ? indexedDB.open(DB_NAME) : indexedDB.open(DB_NAME, version);
      r.onupgradeneeded = (ev) => {
        if (ev.oldVersion < 1) {
          r.result.createObjectStore(IDENTITY);
          r.result.createObjectStore(PINS, { keyPath: ['user', 'machine'] }).createIndex('user', 'user');
        }
        if (ev.oldVersion < 2) r.result.createObjectStore(COUNTERS);
        if (ev.oldVersion < 3) r.result.createObjectStore(SECRETS);
      };
      r.onsuccess = () => {
        const db = r.result;
        db.onversionchange = () => {
          db.close();
          this.db = null;
        };
        db.onclose = () => {
          this.db = null;
        };
        resolve(db);
      };
      r.onerror = () => reject(r.error ?? new Error('lem-device did not open'));
    });
  }

  async identity(userId: string): Promise<StoredIdentity | null> {
    const db = await this.open();
    const v = (await req(db.transaction(IDENTITY).objectStore(IDENTITY).get(userId))) as
      StoredIdentity | OneEntryIdentity | undefined;
    return current(v);
  }

  // One readwrite transaction: IndexedDB runs those over the same store one at a time, across tabs
  // too, so the read and the write cannot interleave with another tab's.
  async keepIdentity(userId: string, id: StoredIdentity): Promise<StoredIdentity> {
    const db = await this.open();
    const tx = db.transaction(IDENTITY, 'readwrite');
    const s = tx.objectStore(IDENTITY);
    const had = (await req(s.get(userId))) as StoredIdentity | undefined;
    if (had === undefined) s.add(id, userId);
    await done(tx);
    // Read again: what is stored is what every later page load uses.
    const kept = await this.identity(userId);
    if (kept === null) throw new Error('the device key was not stored');
    return kept;
  }

  // One readwrite transaction, as keepIdentity: the check and the write cannot interleave with
  // another tab's.
  async replaceChain(userId: string, from: Uint8Array, to: StoredChain): Promise<boolean> {
    const db = await this.open();
    const tx = db.transaction(IDENTITY, 'readwrite');
    const s = tx.objectStore(IDENTITY);
    const had = current((await req(s.get(userId))) as StoredIdentity | OneEntryIdentity | undefined);
    const ok = had !== null && sameBytes(had.head, from);
    if (ok) s.put(withChain(had, to), userId);
    await done(tx);
    return ok;
  }

  async acknowledge(userId: string, seq: number): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(IDENTITY, 'readwrite');
    const s = tx.objectStore(IDENTITY);
    const had = current((await req(s.get(userId))) as StoredIdentity | OneEntryIdentity | undefined);
    if (had !== null && (had.ack ?? -1) < seq) s.put({ ...had, ack: seq }, userId);
    await done(tx);
  }

  async see(userId: string, seq: number): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(IDENTITY, 'readwrite');
    const s = tx.objectStore(IDENTITY);
    const had = current((await req(s.get(userId))) as StoredIdentity | OneEntryIdentity | undefined);
    if (had !== null) s.put({ ...had, seen: withSeen(had, seq) }, userId);
    await done(tx);
  }

  // One transaction over both stores: no page sees the key gone and the pins still there.
  async forget(userId: string): Promise<void> {
    const db = await this.open();
    const tx = db.transaction([IDENTITY, PINS], 'readwrite');
    tx.objectStore(IDENTITY).delete(userId);
    const pins = tx.objectStore(PINS);
    for (const k of (await req(pins.index('user').getAllKeys(userId))) as IDBValidKey[]) pins.delete(k);
    await done(tx);
  }

  async pins(userId: string): Promise<Map<string, MachinePin>> {
    const db = await this.open();
    const rows = (await req(db.transaction(PINS).objectStore(PINS).index('user').getAll(userId))) as PinRow[];
    return new Map(
      rows.map((r) => [r.machine, { pub: r.pub, key_version: r.key_version, hostname: r.hostname }]),
    );
  }

  async setPin(userId: string, machineId: string, pin: MachinePin): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(PINS, 'readwrite');
    const row: PinRow = { user: userId, machine: machineId, ...pin };
    tx.objectStore(PINS).put(row);
    await done(tx);
  }

  // One readwrite transaction: the look and the write cannot interleave with another tab's.
  async addPin(userId: string, machineId: string, pin: MachinePin): Promise<boolean> {
    const db = await this.open();
    const tx = db.transaction(PINS, 'readwrite');
    const s = tx.objectStore(PINS);
    const had = (await req(s.get([userId, machineId]))) as PinRow | undefined;
    if (had === undefined) s.add({ user: userId, machine: machineId, ...pin } satisfies PinRow);
    await done(tx);
    return had === undefined;
  }

  // One readwrite transaction: IndexedDB runs those over one store one at a time, across tabs and
  // workers of the origin, so two taking at once get two values.
  async takeCounter(userId: string, machineId: string): Promise<number> {
    const db = await this.open();
    const tx = db.transaction(COUNTERS, 'readwrite');
    const s = tx.objectStore(COUNTERS);
    const k = [userId, machineId];
    const had = (await req(s.get(k))) as number | undefined;
    const n = (had ?? 0) + 1;
    s.put(n, k);
    await done(tx);
    return n;
  }

  async countPast(userId: string, machineId: string, n: number): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(COUNTERS, 'readwrite');
    const s = tx.objectStore(COUNTERS);
    const k = [userId, machineId];
    const had = (await req(s.get(k))) as number | undefined;
    if ((had ?? 0) < n) s.put(n, k);
    await done(tx);
  }

  async secret(userId: string, machineId: string): Promise<HeldSecret | null> {
    const db = await this.open();
    const v = (await req(db.transaction(SECRETS).objectStore(SECRETS).get([userId, machineId]))) as
      HeldSecret | undefined;
    return v ?? null;
  }

  async keepSecret(userId: string, machineId: string, s: HeldSecret): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(SECRETS, 'readwrite');
    tx.objectStore(SECRETS).put({ key: s.key, epoch: s.epoch, ...(s.ae === undefined ? {} : { ae: s.ae }) }, [
      userId,
      machineId,
    ]);
    await done(tx);
  }

  async dropSecret(userId: string, machineId: string): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(SECRETS, 'readwrite');
    tx.objectStore(SECRETS).delete([userId, machineId]);
    await done(tx);
  }
}
