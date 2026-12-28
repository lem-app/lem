// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Just enough of IndexedDB for names-store.ts: open with an upgrade, get, getAllKeys, put and
// delete, deleteDatabase. A transaction completes once no request of it is left; a delete of the
// database waits, as a browser's does, until every connection to it is closed. Values are kept as
// given, so a CryptoKey stays one.

type Handler = (() => void) | null;

export class FakeIdb {
  readonly dbs = new Map<string, Map<string, Map<unknown, unknown>>>();
  private readonly versions = new Map<string, number>();
  // Transactions that never complete, so their connection stays open.
  stuck = false;
  private readonly connections = new Map<string, Set<{ onversionchange: Handler }>>();
  private readonly waiting: (() => void)[] = [];
  private readonly keyPaths = new WeakMap<Map<unknown, unknown>, string>();

  private request(result: unknown, after?: () => void) {
    const r = { result, error: null, onsuccess: null as Handler, onerror: null as Handler };
    queueMicrotask(() => {
      r.onsuccess?.();
      after?.();
    });
    return r;
  }

  open(name: string, version = 1) {
    let stores = new Map<string, Map<unknown, unknown>>();
    const conns = this.connections.get(name) ?? new Set<{ onversionchange: Handler }>();
    this.connections.set(name, conns);
    const db = {
      onversionchange: null as Handler,
      createObjectStore: (s: string, o?: { keyPath: string }) => {
        const data = new Map<unknown, unknown>();
        stores.set(s, data);
        if (o !== undefined) this.keyPaths.set(data, o.keyPath);
      },
      close: () => {
        conns.delete(db);
        for (const f of this.waiting.splice(0)) f();
      },
      transaction: (names: string | string[]) => {
        const [first] = [names].flat();
        const dataOf = (s: string | undefined) => {
          const data = stores.get(s ?? '');
          if (data === undefined) throw new Error(`no store ${s}`);
          return data;
        };
        [names].flat().forEach(dataOf);
        let left = 0;
        let asked = 0;
        const tx = {
          error: null,
          oncomplete: null as Handler,
          onerror: null as Handler,
          onabort: null as Handler,
          objectStore: (s = first) => {
            const data = dataOf(s);
            // A key made of several is the same key whichever array holds it.
            const at = (k: unknown) =>
              Array.isArray(k)
                ? ([...data.keys()].find((x) => JSON.stringify(x) === JSON.stringify(k)) ?? k)
                : k;
            return {
              get: (k: unknown) => ask(data.get(at(k))),
              getAll: () => ask([...data.values()]),
              getAllKeys: () => ask([...data.keys()]),
              put: (v: unknown, given?: unknown) => {
                const path = this.keyPaths.get(data);
                const k = path === undefined ? given : (v as Record<string, unknown>)[path];
                data.set(at(k), v);
                return ask(k);
              },
              delete: (k: unknown) => {
                data.delete(at(k));
                return ask(undefined);
              },
              clear: () => {
                data.clear();
                return ask(undefined);
              },
            };
          },
        };
        const ask = (result: unknown) => {
          left++;
          asked++;
          return this.request(result, () => {
            if (--left === 0 && !this.stuck) tx.oncomplete?.();
          });
        };
        // One that asks nothing completes too.
        queueMicrotask(() => {
          if (asked === 0 && !this.stuck) tx.oncomplete?.();
        });
        return tx;
      },
    };
    const r = {
      result: db,
      error: null,
      onsuccess: null as Handler,
      onerror: null as Handler,
      onblocked: null as Handler,
      onupgradeneeded: null as ((e: { oldVersion: number }) => void) | null,
    };
    queueMicrotask(() => {
      conns.add(db);
      // Opened in its turn: a delete asked for before it has gone through.
      const was = this.dbs.get(name);
      stores = was ?? stores;
      this.dbs.set(name, stores);
      // Stores a test put there itself are of the first version.
      const oldVersion = was === undefined ? 0 : (this.versions.get(name) ?? 1);
      if (oldVersion < version) r.onupgradeneeded?.({ oldVersion });
      this.versions.set(name, version);
      r.onsuccess?.();
    });
    return r;
  }

  deleteDatabase(name: string) {
    const r = { error: null, onsuccess: null as Handler, onerror: null as Handler };
    const conns = this.connections.get(name) ?? new Set();
    const go = () => {
      if (conns.size > 0) {
        this.waiting.push(go);
        return;
      }
      this.dbs.delete(name);
      this.versions.delete(name);
      r.onsuccess?.();
    };
    queueMicrotask(() => {
      for (const c of [...conns]) c.onversionchange?.();
      go();
    });
    return r;
  }

  value(db: string, store: string, key: unknown): unknown {
    return this.dbs.get(db)?.get(store)?.get(key);
  }

  asFactory(): IDBFactory {
    return this as unknown as IDBFactory;
  }
}
