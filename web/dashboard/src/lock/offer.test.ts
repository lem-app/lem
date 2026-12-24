// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MachineSummary } from '@/api/types';
import {
  FakeAuthenticator,
  FakeControlPlane,
  LockedMachine,
  lockPage,
  memoryStorage,
  MemoryLockStore,
} from '@/test-lock';
import { holdStill, quiet } from '@/test-still';
import type { LockKeeper } from './core';
import { makesHere, MOST, type KeeperDeps } from './keeper';
import { createdPasskey } from './passkey';
import { forgetPasses } from './store';

const clock = () => 1_800_000_000;
const ALL = [{ machine_id: 'mch_1', online: true, status: 'active' }] as unknown as MachineSummary[];

let cp: FakeControlPlane;
let phone: FakeAuthenticator;
let first: LockKeeper;
let store: MemoryLockStore;

/** Lock on, by another browser, with a passkey on the phone; and this browser, which has yet to unlock. */
async function world({ syncable = true } = {}) {
  vi.stubGlobal('localStorage', memoryStorage());
  vi.stubGlobal('navigator', {});
  cp = new FakeControlPlane([await LockedMachine.make('mch_1')], clock);
  phone = new FakeAuthenticator();
  phone.syncable = syncable;
  first = lockPage(cp, { store: new MemoryLockStore(), clock });
  await first.turnOn(phone, 'Lem', ALL, (again) => again());
  phone.attachment = 'cross-platform';
  vi.stubGlobal('localStorage', memoryStorage());
  store = new MemoryLockStore();
}
const page = (o: Partial<KeeperDeps> = {}) =>
  lockPage(cp, { store, clock, makesHere: async () => true, ...o });

async function unlocked(o: Partial<KeeperDeps> = {}): Promise<LockKeeper> {
  const lock = page(o);
  await lock.look(ALL);
  expect(await lock.unlock(phone)).toBe('done');
  await quiet();
  return lock;
}

async function add(lock: LockKeeper, here: boolean) {
  const passkey = createdPasskey(await new FakeAuthenticator().create(lock.newPasskey('Lem', here)), clock());
  await lock.made(passkey.credentialId, here);
  expect(await lock.change({ add: passkey, name: '' }, phone, ALL)).toBe('done');
  lock.leave(passkey.credentialId);
}

holdStill();

beforeEach(() => world());

describe('a passkey on this device', () => {
  it('is offered after a phone opened the lock', async () => {
    expect((await unlocked()).view.offer).toBe('here');
  });

  it('not before', async () => {
    const lock = page();
    await lock.look(ALL);
    expect(lock.view.offer).toBeNull();
  });

  it.each(['platform', null])('not where the browser reports %s', async (attachment) => {
    phone.attachment = attachment as never;
    expect((await unlocked()).view.offer).toBeNull();
  });

  it('not after a security key, whose passkey cannot sync', async () => {
    await world({ syncable: false });
    expect((await unlocked()).view.offer).not.toBe('here');
  });

  it('not where this device can make none, or does not say', async () => {
    expect((await unlocked({ makesHere: async () => false })).view.offer).toBeNull();
    expect((await unlocked({ makesHere: undefined })).view.offer).toBeNull();
  });

  it('not where there is no room', async () => {
    for (let n = 1; n < MOST; n++) await add(first, false);
    expect((await unlocked()).view.offer).toBeNull();
  });

  it('not while an earlier Change is on its way', async () => {
    const lock = await unlocked();
    cp.drop = (q) => q.request.length > 92;
    expect(await lock.change({ signOut: true }, phone, ALL)).toBe('done');
    expect(lock.view).toMatchObject({ pending: 'signOut', offer: null });
  });

  it('goes with a "Not now", through a reload and a sign-out, until there is another lock', async () => {
    const lock = await unlocked();
    lock.answered('here');
    expect(lock.view.offer).toBeNull();
    expect((await unlocked()).view.offer).toBeNull();
    await forgetPasses(store);
    const again = await unlocked();
    expect(again.view.offer).toBeNull();
    expect(await again.change({ off: true }, phone, ALL)).toBe('done');
    const anew = new FakeAuthenticator();
    expect(await again.turnOn(anew, 'Lem', ALL, (go) => go())).toHaveProperty('locked');
    anew.attachment = 'cross-platform';
    expect(await again.unlock(anew)).toBe('done');
    await quiet();
    expect(again.view.offer).toBe('here');
  });

  it('not in a new lock for what opened the one before', async () => {
    const lock = await unlocked();
    expect(lock.view.offer).toBe('here');
    expect(await lock.change({ off: true }, phone, ALL)).toBe('done');
    expect(await lock.turnOn(new FakeAuthenticator(), 'Lem', ALL, (go) => go())).toHaveProperty('locked');
    await quiet();
    expect(lock.view).toMatchObject({ state: 'open', offer: null });
  });

  it('not in a page that was closed before this device said whether it can make one', async () => {
    let say: (is: boolean) => void = () => {};
    const lock = await unlocked({ makesHere: () => new Promise((r) => (say = r)) });
    lock.close();
    const { view } = lock;
    say(true);
    await quiet();
    expect(lock.view).toBe(view);
  });

  it('goes with a "Not now" where the storage is full too', async () => {
    const lock = await unlocked();
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    lock.answered('here');
    expect(lock.view.offer).toBeNull();
  });

  it('goes once one is added on this device, and not for one added elsewhere', async () => {
    const lock = await unlocked();
    await add(lock, false);
    expect(lock.view.offer).toBe('here');
    await add(lock, true);
    expect(lock.view.offer).toBeNull();
    expect((await unlocked()).view.offer).toBeNull();
  });

  it('is confirmed by a passkey the lock has: the new one is not asked for, and cannot sign for itself', async () => {
    const lock = await unlocked();
    const here = new FakeAuthenticator();
    const passkey = createdPasskey(await here.create(lock.newPasskey('Lem', true)), clock());
    await lock.made(passkey.credentialId, true);
    await lock.change({ add: passkey, name: '' }, here, ALL).catch(() => {});
    expect(cp.machines.get('mch_1')?.chain?.state.passkeys).toHaveLength(1);
    expect(await lock.change({ add: passkey, name: '' }, phone, ALL)).toBe('done');
    const had = [encodeBase64Url(phone.credentialId)];
    expect([here.asked.at(-1), phone.asked.at(-1)]).toEqual([had, had]);
    expect(cp.machines.get('mch_1')?.chain?.state.passkeys).toHaveLength(2);
  });

  it('adds nothing by itself', async () => {
    const { touches } = phone;
    await unlocked();
    expect(phone.touches - touches).toBe(1);
    expect(cp.machines.get('mch_1')?.chain?.changes).toHaveLength(0);
  });
});

it('whether this device can make one goes by the capability that means this device, not a phone it can reach', async () => {
  const says = (all: object) =>
    vi.stubGlobal('PublicKeyCredential', { getClientCapabilities: async () => all });
  says({ passkeyPlatformAuthenticator: true, userVerifyingPlatformAuthenticator: false });
  expect(await makesHere()).toBe(false);
  says({ passkeyPlatformAuthenticator: true });
  expect(await makesHere()).toBe(false);
  says({ userVerifyingPlatformAuthenticator: true });
  expect(await makesHere()).toBe(true);
  vi.stubGlobal('PublicKeyCredential', {});
  expect(await makesHere()).toBe(false);
});

describe('a second passkey', () => {
  beforeEach(async () => {
    await world({ syncable: false });
    phone.attachment = 'platform';
  });

  it('is offered where the only one cannot sync, until there are two', async () => {
    const lock = await unlocked();
    expect(lock.view.offer).toBe('second');
    await add(lock, false);
    expect(lock.view.offer).toBeNull();
  });

  it('not where it can', async () => {
    await world();
    phone.attachment = 'platform';
    expect((await unlocked()).view.offer).toBeNull();
  });

  it('not before a machine has said that there is no other by now', async () => {
    (await unlocked()).close();
    const lock = page();
    await vi.waitFor(() => expect(lock.view.state).toBe('open'));
    expect(lock.view).toMatchObject({ checked: false, offer: null });
  });

  it('not where the lock is closed again', async () => {
    (await unlocked()).close();
    await forgetPasses(store);
    const lock = page();
    await lock.look(ALL);
    expect(lock.view).toMatchObject({ state: 'locked', checked: true, offer: null });
  });

  it('is refused apart from the other', async () => {
    const lock = await unlocked();
    lock.answered('here');
    expect(lock.view.offer).toBe('second');
    lock.answered('second');
    expect(lock.view.offer).toBeNull();
    expect((await unlocked()).view.offer).toBeNull();
  });
});
