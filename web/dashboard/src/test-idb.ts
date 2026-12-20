// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Just enough of IndexedDB for the labels key store: open with an upgrade, one object store per
// transaction, get/put/delete, deleteDatabase. Values are kept as given (a CryptoKey stays one).

interface Req {
  result: unknown;
  error: null;
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
}

function request(result: unknown): Req {
  const r: Req = { result, error: null, onsuccess: null, onerror: null };
  setTimeout(() => r.onsuccess?.(), 0);
  return r;
}

type Stores = Map<string, Map<unknown, unknown>>;

export class FakeIdb {
  readonly dbs = new Map<string, Stores>();

  open(name: string) {
    const fresh = !this.dbs.has(name);
    const stores: Stores = this.dbs.get(name) ?? new Map();
    this.dbs.set(name, stores);
    const db = {
      onversionchange: null as (() => void) | null,
      createObjectStore: (s: string) => stores.set(s, new Map()),
      close: () => {},
      transaction: (s: string) => {
        const data = stores.get(s);
        if (data === undefined) throw new Error(`no store ${s}`);
        const tx = {
          oncomplete: null as (() => void) | null,
          onerror: null as (() => void) | null,
          onabort: null as (() => void) | null,
          error: null,
          objectStore: () => ({
            get: (k: unknown) => request(data.get(k)),
            put: (v: unknown, k: unknown) => {
              data.set(k, v);
              return request(k);
            },
            delete: (k: unknown) => {
              data.delete(k);
              return request(undefined);
            },
          }),
        };
        setTimeout(() => tx.oncomplete?.(), 0);
        return tx;
      },
    };
    const r = {
      result: db,
      error: null,
      onsuccess: null as (() => void) | null,
      onerror: null as (() => void) | null,
      onblocked: null as (() => void) | null,
      onupgradeneeded: null as (() => void) | null,
    };
    setTimeout(() => {
      if (fresh) r.onupgradeneeded?.();
      r.onsuccess?.();
    }, 0);
    return r;
  }

  deleteDatabase(name: string): Req {
    this.dbs.delete(name);
    return request(undefined);
  }

  value(db: string, store: string, key: unknown): unknown {
    return this.dbs.get(db)?.get(store)?.get(key);
  }

  asFactory(): IDBFactory {
    return this as unknown as IDBFactory;
  }
}
