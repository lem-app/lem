// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What this browser keeps of the signed-in account (HeldAccount), until sign-out: keys nothing can
// export, and the newest versions seen. Only a convenience: whatever fails here reads as nothing
// kept, and a machine gives the account's names again.

import type { Account, DocKind, HeldAccount, Seen } from './names';

export const NAMES_DB = 'lem-names';
const ACCOUNTS = 'accounts';
const FORGET_WAIT_MS = 3_000;

const factory = (): IDBFactory | undefined => globalThis.indexedDB;

function connect(idb: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = idb.open(NAMES_DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(ACCOUNTS);
    r.onsuccess = () => {
      r.result.onversionchange = () => r.result.close();
      resolve(r.result);
    };
    r.onerror = () => reject(r.error ?? new Error('lem-names did not open'));
    r.onblocked = () => reject(new Error('lem-names is blocked'));
  });
}

// One connection per use, so sign-out's deleteDatabase never waits for this tab.
async function withStore(run: (s: IDBObjectStore) => void): Promise<void> {
  const idb = factory();
  if (idb === undefined) throw new Error('no IndexedDB');
  const db = await connect(idb);
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(ACCOUNTS, 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('lem-names failed'));
      tx.onabort = () => reject(tx.error ?? new Error('lem-names aborted'));
      run(tx.objectStore(ACCOUNTS));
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

// What is kept for this account; every other account's goes, as one browser is one person's at a
// time.
export async function loadAccount(a: Account): Promise<HeldAccount | null> {
  let found: unknown;
  try {
    await withStore((s) => {
      const keys = s.getAllKeys();
      keys.onsuccess = () => {
        for (const k of keys.result) if (k !== a.id) s.delete(k);
      };
      const mine = s.get(a.id);
      mine.onsuccess = () => {
        found = mine.result;
      };
    });
  } catch {
    return null;
  }
  return readHeld(found, a);
}

const newer = (x: Seen | null, y: Seen | null) =>
  x === null || (y !== null && y.version > x.version) ? y : x;

// Tabs share the record: one that is behind takes back neither a newer key nor a version seen.
export async function keepAccount(h: HeldAccount): Promise<void> {
  try {
    await withStore((s) => {
      const r = s.get(h.account.id);
      r.onsuccess = () => {
        const was = readHeld(r.result, h.account);
        if (was !== null && was.generation > h.generation) return;
        const same = was !== null && was.generation === h.generation;
        const seen = (d: DocKind) => (same ? newer(was.seen[d], h.seen[d]) : h.seen[d]);
        s.put({ ...h, seen: { names: seen('names'), workspace: seen('workspace') } }, h.account.id);
      };
    });
  } catch {
    // Not kept: the next page asks a machine.
  }
}

// At sign-out, everything goes. Another tab's connection closes on versionchange; the wait is
// capped, so sign-out never hangs on it.
export function forgetAccounts(waitMs = FORGET_WAIT_MS): Promise<void> {
  const idb = factory();
  if (idb === undefined) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, waitMs);
    const end = () => {
      clearTimeout(timer);
      resolve();
    };
    try {
      const r = idb.deleteDatabase(NAMES_DB);
      r.onsuccess = end;
      r.onerror = end;
    } catch {
      end();
    }
  });
}
