// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What this browser keeps of the signed-in account until sign-out, as keys nothing can export: the
// account's own (HeldAccount), with the newest versions seen, and the one that opens each machine's
// names (HeldNameKey), and what opens the names of a lock's passkeys; and the last screens of its
// terminals, sealed (runtime/saved-screens.ts). Only a convenience: whatever fails here reads as nothing
// kept, and a machine gives it again.

import { bytesEqual, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import type { SavedScreen } from '@/api/types';
import type { Account, DocKind, HeldAccount, HeldNameKey, Seen } from './names';

export const NAMES_DB = 'lem-names';
// Apart, so that a dashboard from before it opens the other as ever.
export const SCREENS_DB = 'lem-screens';
const ACCOUNTS = 'accounts';
// By [account id, machine id].
const MACHINES = 'machines';
// By [account id, names key ID].
const LOCKS = 'locks';
// By [account id, machine id, terminal id].
const SCREENS = 'screens';
const OF_ACCOUNT = [MACHINES, LOCKS] as const;
type Store = typeof ACCOUNTS | (typeof OF_ACCOUNT)[number] | typeof SCREENS;
const FORGET_WAIT_MS = 3_000;

const factory = (): IDBFactory | undefined => globalThis.indexedDB;

function connect(idb: IDBFactory, store: Store): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const name = store === SCREENS ? SCREENS_DB : NAMES_DB;
    const r = store === SCREENS ? idb.open(name, 1) : idb.open(name, 3);
    r.onupgradeneeded = (e) => {
      if (store === SCREENS) {
        r.result.createObjectStore(SCREENS);
        return;
      }
      if (e.oldVersion < 1) r.result.createObjectStore(ACCOUNTS);
      if (e.oldVersion < 2) r.result.createObjectStore(MACHINES);
      r.result.createObjectStore(LOCKS);
    };
    r.onsuccess = () => {
      r.result.onversionchange = () => r.result.close();
      resolve(r.result);
    };
    r.onerror = () => reject(r.error ?? new Error(`${name} did not open`));
    r.onblocked = () => reject(new Error(`${name} is blocked`));
  });
}

// One connection per use, so sign-out's deleteDatabase never waits for this tab.
async function withStore(run: (s: IDBObjectStore) => unknown, store: Store = ACCOUNTS): Promise<void> {
  const idb = factory();
  if (idb === undefined) throw new Error('no IndexedDB');
  const db = await connect(idb, store);
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error(`${db.name} failed`));
      tx.onabort = () => reject(tx.error ?? new Error(`${db.name} aborted`));
      run(tx.objectStore(store));
    });
  } finally {
    db.close();
  }
}

const isSecret = (k: unknown) => (k as CryptoKey | undefined)?.type === 'secret';

function readHeld(v: unknown, a: Account): HeldAccount | null {
  const h = v as Partial<HeldAccount> | null | undefined;
  const whole =
    typeof h === 'object' &&
    h !== null &&
    h.account?.id === a.id &&
    h.account.cpOrigin === a.cpOrigin &&
    isSecret(h.names) &&
    isSecret(h.workspace) &&
    isSecret(h.own?.key) &&
    h.seen !== undefined;
  return whole ? (h as HeldAccount) : null;
}

function readNameKey(v: unknown, machineId: string): HeldNameKey | null {
  const h = v as Partial<HeldNameKey> | null | undefined;
  const whole =
    typeof h === 'object' &&
    h !== null &&
    h.machineId === machineId &&
    Number.isInteger(h.keyVersion) &&
    Number.isInteger(h.epoch) &&
    isSecret(h.key);
  return whole ? (h as HeldNameKey) : null;
}

// [machine id, terminal id]
export type ScreenPlace = [string, string];

export interface KeptScreen extends SavedScreen {
  session: string;
  // This browser's half of the key it is sealed with.
  half: CryptoKey;
}

function readScreen(v: unknown): KeptScreen | null {
  const s = v as Partial<KeptScreen> | null | undefined;
  const whole =
    typeof s === 'object' &&
    s !== null &&
    typeof s.session === 'string' &&
    typeof s.at === 'number' &&
    typeof s.sealed === 'string' &&
    isSecret(s.half);
  return whole ? (s as KeptScreen) : null;
}

interface KeptLockKey {
  under: CryptoKey;
  iv: Uint8Array<ArrayBuffer>;
  sealed: ArrayBuffer;
}

const newer = (x: Seen | null, y: Seen | null) =>
  x === null || (y !== null && y.version > x.version) ? y : x;

// One sign-in's view of the store. Once that sign-in ended it writes nothing, so what was still
// under way when the store was emptied does not bring the record back.
export class AccountStore {
  private readonly a: Account;
  private readonly mayKeep: () => boolean;
  private over = false;

  // mayKeep: whether a key may be kept here now.
  constructor(a: Account, mayKeep = () => true) {
    this.a = a;
    this.mayKeep = mayKeep;
  }

  // What is kept for this account; every other account's goes, as one browser is one person's at a
  // time.
  async load(): Promise<HeldAccount | null> {
    if (this.over) return null;
    let found: unknown;
    try {
      await withStore((s) => {
        if (this.over) return;
        const keys = s.getAllKeys();
        keys.onsuccess = () => {
          for (const k of keys.result) if (k !== this.a.id) s.delete(k);
        };
        const mine = s.get(this.a.id);
        mine.onsuccess = () => {
          found = mine.result;
        };
      });
      for (const store of OF_ACCOUNT)
        await withStore((s) => {
          if (this.over) return;
          const keys = s.getAllKeys();
          keys.onsuccess = () => {
            for (const k of keys.result) if (!Array.isArray(k) || k[0] !== this.a.id) s.delete(k);
          };
        }, store);
    } catch {
      return null;
    }
    return this.over ? null : readHeld(found, this.a);
  }

  // Tabs share the record: one that is behind takes back neither a newer key nor a version seen,
  // and another key of the same generation takes nothing's place. A newer key does take the older
  // one's place, and with it goes the way to open what is under the older: whoever keeps a new key
  // first reads what the replaced set holds and writes it under the new one.
  async keep(h: HeldAccount): Promise<void> {
    if (this.over || h.account.id !== this.a.id) return;
    try {
      await withStore((s) => {
        const r = s.get(this.a.id);
        r.onsuccess = () => {
          if (this.over || !this.mayKeep()) return;
          const was = readHeld(r.result, this.a);
          if (was === null || was.generation < h.generation) {
            s.put(h, this.a.id);
            return;
          }
          if (was.generation > h.generation || !bytesEqual(was.id, h.id)) return;
          const seen = (d: DocKind) => newer(was.seen[d], h.seen[d]);
          const vouched = [h.vouched, was.vouched].find((v) => v instanceof Uint8Array) ?? h.vouched;
          const removed = was.removed === true || h.removed === true;
          s.put(
            { ...h, vouched, removed, seen: { names: seen('names'), workspace: seen('workspace') } },
            this.a.id,
          );
        };
      });
    } catch {
      // Not kept: the next page asks a machine.
    }
  }

  // False where it may still be there.
  async dropAccount(): Promise<boolean> {
    try {
      await withStore((s) => {
        if (!this.over) s.delete(this.a.id);
      });
      return !this.over;
    } catch {
      return false;
    }
  }

  async nameKey(machineId: string): Promise<HeldNameKey | null> {
    if (this.over) return null;
    let found: unknown;
    try {
      await withStore((s) => {
        const r = s.get([this.a.id, machineId]);
        r.onsuccess = () => {
          found = r.result;
        };
      }, MACHINES);
    } catch {
      return null;
    }
    return this.over ? null : readNameKey(found, machineId);
  }

  // One for each machine: what was sealed before the machine's secret changed opens here no more.
  // Whether it may be kept is asked once the transaction has begun: another page's delete is then either
  // done, and what it wrote before it is there to see, or it comes after this.
  async keepNameKey(k: HeldNameKey): Promise<void> {
    const at = [this.a.id, k.machineId];
    await this.onNameKeys((s) => {
      s.get(at).onsuccess = () => {
        if (!this.over && this.mayKeep()) s.put(k, at);
      };
    });
  }

  // False where it may still be there.
  async dropNameKey(machineId: string): Promise<boolean> {
    return this.onNameKeys((s) => s.delete([this.a.id, machineId]));
  }

  private async onNameKeys(run: (s: IDBObjectStore) => unknown): Promise<boolean> {
    try {
      await withStore((s) => {
        if (!this.over) run(s);
      }, MACHINES);
      return !this.over;
    } catch {
      // Not kept: the next page asks the machine.
      return false;
    }
  }

  // A lock's names key is needed as bytes, to hand to its next machine, so it is kept under one that
  // nothing can export.
  async lockNamesKey(id: Uint8Array): Promise<Uint8Array | null> {
    if (this.over) return null;
    let found: unknown;
    try {
      await withStore((s) => {
        const r = s.get([this.a.id, encodeBase64Url(id)]);
        r.onsuccess = () => {
          found = r.result;
        };
      }, LOCKS);
      const { under, iv, sealed } = found as KeptLockKey;
      const key = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, under, sealed));
      return this.over ? null : key;
    } catch {
      return null;
    }
  }

  // Throws where it is not kept: the only copy there is of a new one must not be lost.
  async keepLockNamesKey(id: Uint8Array, key: Uint8Array): Promise<void> {
    const under = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
      'encrypt',
      'decrypt',
    ]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, under, new Uint8Array(key));
    const kept: KeptLockKey = { under, iv, sealed };
    await withStore((s) => {
      if (this.over) throw new Error('signed out');
      s.put(kept, [this.a.id, encodeBase64Url(id)]);
    }, LOCKS);
  }

  async dropLockNamesKey(id: Uint8Array): Promise<void> {
    try {
      await withStore((s) => s.delete([this.a.id, encodeBase64Url(id)]), LOCKS);
    } catch {
      // It opens nothing of a lock there is, and goes with the rest at sign-out.
    }
  }

  async screen(at: ScreenPlace): Promise<KeptScreen | null> {
    if (this.over) return null;
    let found: unknown;
    try {
      await withStore((s) => {
        const r = s.get([this.a.id, ...at]);
        r.onsuccess = () => {
          found = r.result;
        };
      }, SCREENS);
    } catch {
      return null;
    }
    return this.over ? null : readScreen(found);
  }

  // Which may stay is asked once the transaction has begun, of the new one too (as in keepNameKey), and
  // only the newest `most` do. Says when the oldest left was taken.
  async keepScreens(
    stays: (at: ScreenPlace, s: KeptScreen) => boolean,
    most: number,
    fresh?: { at: ScreenPlace; screen: KeptScreen },
  ): Promise<number | null> {
    let oldest: number | null = null;
    try {
      await withStore((s) => {
        const keys = s.getAllKeys();
        const values = s.getAll();
        values.onsuccess = () => {
          if (this.over) return;
          const all = new Map<string, KeptScreen | null>();
          keys.result.forEach((k, i) => all.set(JSON.stringify(k), readScreen(values.result[i])));
          if (fresh !== undefined) {
            const k = [this.a.id, ...fresh.at];
            if (stays(fresh.at, fresh.screen)) s.put(fresh.screen, k);
            all.set(JSON.stringify(k), fresh.screen);
          }
          let left = most;
          for (const [k, screen] of [...all].sort(([, x], [, y]) => (y?.at ?? 0) - (x?.at ?? 0))) {
            const key = JSON.parse(k) as [string, ...ScreenPlace];
            const [, machineId, terminalId] = key;
            if (screen !== null && stays([machineId, terminalId], screen) && left-- > 0) oldest = screen.at;
            else s.delete(key);
          }
        };
      }, SCREENS);
    } catch {
      // Not kept, or still there: it is shown only where it may be, and goes at the next load.
    }
    return oldest;
  }

  async dropScreen(at: ScreenPlace): Promise<void> {
    try {
      await withStore((s) => s.delete([this.a.id, ...at]), SCREENS);
    } catch {
      // As in keepScreens.
    }
  }

  end(): void {
    this.over = true;
  }

  // This account's records alone, for when the browser is another account's already.
  async forget(): Promise<void> {
    this.over = true;
    try {
      await withStore((s) => s.delete(this.a.id));
      for (const store of [...OF_ACCOUNT, SCREENS] as const)
        await withStore((s) => {
          const keys = s.getAllKeys();
          keys.onsuccess = () => {
            for (const k of keys.result) if (Array.isArray(k) && k[0] === this.a.id) s.delete(k);
          };
        }, store);
    } catch {
      // Nothing was kept, or the other account's page removes it as it loads.
    }
  }
}

// At sign-out, everything goes. Another tab's connection closes on versionchange; the wait is
// capped, so sign-out never hangs on it. False where it may still be there.
export async function forgetAccounts(waitMs = FORGET_WAIT_MS): Promise<boolean> {
  const gone = await Promise.all([NAMES_DB, SCREENS_DB].map((name) => forgetDatabase(name, waitMs)));
  return gone.every((g) => g);
}

function forgetDatabase(name: string, waitMs: number): Promise<boolean> {
  const idb = factory();
  if (idb === undefined) return Promise.resolve(true);
  return new Promise((resolve) => {
    const end = (gone: boolean) => {
      clearTimeout(timer);
      resolve(gone);
    };
    const timer = setTimeout(() => end(false), waitMs);
    try {
      const r = idb.deleteDatabase(name);
      r.onsuccess = () => end(true);
      r.onerror = () => end(false);
    } catch {
      end(false);
    }
  });
}
