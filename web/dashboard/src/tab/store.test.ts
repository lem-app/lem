// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { afterEach, expect, it, vi } from 'vitest';
import { FakeIdb } from '@/test-idb';
import { DB_NAME, IdbTabStore, type Held, type PendingOpen } from './store';

afterEach(() => vi.unstubAllGlobals());

it('a tab that lets go keeps neither its name nor its key in the browser, only which machine it is', async () => {
  const idb = new FakeIdb();
  vi.stubGlobal('indexedDB', idb.asFactory());
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const key = pair.privateKey;
  const lock: Held = { handover: { machineKey: new Uint8Array(32) } as unknown as Held['handover'], key };
  const store = new IdbTabStore();
  await store.setCurrent({ key, jkt: 'jkt', since: 1 }, lock, 'the build');
  await store.setCurrent({ key, jkt: 'jkt', since: 2 });
  expect(await new IdbTabStore().name(), 'opened again without one').toBe('the build');
  await store.letGo();
  expect(idb.value(DB_NAME, 'current', 'name')).toBeUndefined();
  expect(await new IdbTabStore().name()).toBeNull();
  expect((await store.held())?.key).toBeNull();
});

it('an open is given its time in the transaction that writes it, once it has read the others', async () => {
  const idb = new FakeIdb();
  const factory = idb.asFactory();
  const steps: string[] = [];
  vi.stubGlobal('indexedDB', {
    open: (name: string, version: number) => {
      const r = factory.open(name, version);
      const begin = r.result.transaction.bind(r.result);
      r.result.transaction = (...a) => {
        const tx = begin(...a);
        const storeOf = tx.objectStore.bind(tx);
        tx.objectStore = (n) => {
          const s = storeOf(n);
          const all = s.getAll.bind(s);
          s.getAll = () => {
            steps.push('read');
            return all();
          };
          return s;
        };
        return tx;
      };
      return r;
    },
  });
  await new IdbTabStore().putPending({ i: 'i' } as PendingOpen, () => {
    steps.push('time');
    return 7;
  });
  expect(steps).toEqual(['read', 'time']);
  expect([...(idb.dbs.get(DB_NAME)?.get('pending')?.values() ?? [])]).toEqual([{ i: 'i', time: 7 }]);
});
