// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Just enough of IndexedDB for names-store.ts: open with an upgrade, get, getAllKeys, put and
// delete, deleteDatabase. A transaction completes once no request of it is left. Values are kept
// as given, so a CryptoKey stays one.

type Handler = (() => void) | null;

export class FakeIdb {
  readonly dbs = new Map<string, Map<string, Map<unknown, unknown>>>();

  private request(result: unknown, after?: () => void) {
    const r = { result, error: null, onsuccess: null as Handler, onerror: null as Handler };
    queueMicrotask(() => {
      r.onsuccess?.();
      after?.();
    });
    return r;
  }

  open(name: string) {
    const fresh = !this.dbs.has(name);
    const stores = this.dbs.get(name) ?? new Map<string, Map<unknown, unknown>>();
    this.dbs.set(name, stores);
    const db = {
      onversionchange: null as Handler,
      createObjectStore: (s: string) => stores.set(s, new Map()),
      close: () => {},
      transaction: (s: string) => {
        const data = stores.get(s);
        if (data === undefined) throw new Error(`no store ${s}`);
        let left = 0;
        const tx = {
          error: null,
          oncomplete: null as Handler,
          onerror: null as Handler,
          onabort: null as Handler,
          objectStore: () => ({
            get: (k: unknown) => ask(data.get(k)),
            getAllKeys: () => ask([...data.keys()]),
            put: (v: unknown, k: unknown) => {
              data.set(k, v);
              return ask(k);
            },
            delete: (k: unknown) => {
              data.delete(k);
              return ask(undefined);
            },
          }),
        };
        const ask = (result: unknown) => {
          left++;
          return this.request(result, () => {
            if (--left === 0) tx.oncomplete?.();
          });
        };
        return tx;
      },
    };
    const r = {
      result: db,
      error: null,
      onsuccess: null as Handler,
      onerror: null as Handler,
      onblocked: null as Handler,
      onupgradeneeded: null as Handler,
    };
    queueMicrotask(() => {
      if (fresh) r.onupgradeneeded?.();
      r.onsuccess?.();
    });
    return r;
  }

  deleteDatabase(name: string) {
    this.dbs.delete(name);
    return this.request(undefined);
  }

  value(db: string, store: string, key: unknown): unknown {
    return this.dbs.get(db)?.get(store)?.get(key);
  }

  asFactory(): IDBFactory {
    return this as unknown as IDBFactory;
  }
}
