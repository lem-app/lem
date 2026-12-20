// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// This browser's signing key, its roster and the machine keys it pinned, per user, at the
// dashboard's origin. The private key is kept as the CryptoKey object, never as bytes: nothing,
// this page's own script included, can export it. Sign-out leaves this database alone, so the
// browser stays linked; only removing the browser from the account would take it.

export const DB_NAME = 'lem-device';

export interface StoredIdentity {
  keys: CryptoKeyPair;
  // The roster's first entry, as signed: sent verbatim in the link ceremony.
  entry: string;
  root: Uint8Array;
  head: Uint8Array;
}

// A machine's key, written only by the link ceremony in this browser.
export interface MachinePin {
  pub: string;
  key_version: number;
  hostname: string;
}

export interface DeviceStore {
  identity(userId: string): Promise<StoredIdentity | null>;
  // First wins: what another tab stored first is kept and returned, and this one is dropped.
  keepIdentity(userId: string, id: StoredIdentity): Promise<StoredIdentity>;
  pins(userId: string): Promise<Map<string, MachinePin>>;
  setPin(userId: string, machineId: string, pin: MachinePin): Promise<void>;
}

export class MemoryDeviceStore implements DeviceStore {
  readonly ids = new Map<string, StoredIdentity>();
  readonly pinned = new Map<string, Map<string, MachinePin>>();

  identity(userId: string): Promise<StoredIdentity | null> {
    return Promise.resolve(this.ids.get(userId) ?? null);
  }
  keepIdentity(userId: string, id: StoredIdentity): Promise<StoredIdentity> {
    const had = this.ids.get(userId);
    if (had !== undefined) return Promise.resolve(had);
    this.ids.set(userId, id);
    return Promise.resolve(id);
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
}

const IDENTITY = 'identity';
const PINS = 'pins';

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

  private open(): Promise<IDBDatabase> {
    this.db ??= new Promise((resolve, reject) => {
      const r = indexedDB.open(DB_NAME, 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore(IDENTITY);
        r.result.createObjectStore(PINS, { keyPath: ['user', 'machine'] }).createIndex('user', 'user');
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error ?? new Error('lem-device did not open'));
      r.onblocked = () => reject(new Error('lem-device is blocked'));
    });
    this.db.catch(() => {
      this.db = null;
    });
    return this.db;
  }

  async identity(userId: string): Promise<StoredIdentity | null> {
    const db = await this.open();
    const v = (await req(db.transaction(IDENTITY).objectStore(IDENTITY).get(userId))) as
      StoredIdentity | undefined;
    return v ?? null;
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
}
