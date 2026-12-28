// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { afterEach, expect, it, vi } from 'vitest';
import { FakeIdb } from '@/test-idb';
import { DB_NAME, IdbTabStore, MAX_PENDING, type Held, type PendingOpen } from './store';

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

it('with the clock set back between opens, the newest is still the last kept, and the cap drops the first', async () => {
  const idb = new FakeIdb();
  vi.stubGlobal('indexedDB', idb.asFactory());
  const store = new IdbTabStore();
  for (let i = 0; i <= MAX_PENDING; i++) {
    await store.putPending({ i: String(i), path: `/${i}`, time: 9000 - i } as PendingOpen, 9000 - i);
  }
  expect(await store.newestPath(1000)).toBe(`/${MAX_PENDING}`);
  expect(await store.takePending('0', 1000)).toBeNull();
  expect((await store.takePending('1', 1000))?.path).toBe('/1');
});
