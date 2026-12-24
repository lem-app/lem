// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

/** What the phase and the read of the store say where nothing else looks. */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MachineSummary } from '@/api/types';
import {
  dismissed,
  FakeAuthenticator,
  FakeControlPlane,
  LockedMachine,
  lockPage,
  makeLock,
  memoryStorage,
  MemoryLockStore,
  MemoryNamesStore,
  WebLocks,
} from '@/test-lock';
import { holdStill, quiet } from '@/test-still';
import { LockError } from './codec';
import type { LockKeeper } from './core';
import { LockStop, type KeeperDeps } from './keeper';
import { createdPasskey } from './passkey';
import { setFlag } from './store';

let now = 0;
const clock = () => now;

holdStill();

beforeEach(() => {
  now = 1_800_000_000;
});

const there = <T>(x: T | null | undefined): T => {
  if (x == null) throw new Error('missing');
  return x;
};
const listed = (...ids: string[]) =>
  ids.map((machine_id) => ({ machine_id, online: true, status: 'active' }) as unknown as MachineSummary);
const go = (again: () => void) => again();
const stop = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'none';
  } catch (e) {
    if (e instanceof LockStop) return e.what;
    throw e;
  }
};
// A look ends at the first machine with a lock; this waits for what each of them says.
const hear = async (lock: LockKeeper, machines: readonly MachineSummary[]) => {
  await lock.look(machines);
  await vi.waitFor(() => expect(lock.view.asking).toBe(false));
};

class Browser {
  readonly storage = memoryStorage();
  private readonly navigator = { locks: new WebLocks() };
  readonly store = new MemoryLockStore();
  readonly names = new MemoryNamesStore();
  lock: LockKeeper;

  constructor(
    readonly cp: FakeControlPlane,
    o: Partial<KeeperDeps> = {},
  ) {
    this.here();
    this.lock = this.page(o);
  }

  here(): this {
    vi.stubGlobal('localStorage', this.storage);
    vi.stubGlobal('navigator', this.navigator);
    return this;
  }

  page(o: Partial<KeeperDeps> = {}): LockKeeper {
    return lockPage(this.cp, { store: this.store, names: this.names, clock, ...o });
  }
}

/** Machines in a world where any can be silent. */
async function world(...ids: string[]) {
  const machines = await Promise.all(ids.map((id) => LockedMachine.make(id)));
  const cp = new FakeControlPlane(machines, clock);
  const silent = new Set<string>();
  cp.drop = (q) => silent.has(q.machine_id);
  const asked = (id: string) => cp.requests.filter((q) => q.machine_id === id).length;
  const at = (id: string) => there(cp.machines.get(id));
  return { cp, all: listed(...ids), silent, asked, at };
}

/** Lock turned on in one browser, on every machine. */
async function locked(...ids: string[]) {
  const w = await world(...ids);
  const b = new Browser(w.cp);
  const phone = new FakeAuthenticator();
  expect(await b.lock.turnOn(phone, 'Lem', w.all, go)).toEqual({ locked: ids, notLocked: [] });
  b.lock.leaveNew();
  return { ...w, b, phone };
}

describe('a browser that lost what it kept of a lock', () => {
  it('goes by the lock a machine showed it, though that one is silent now and another signs that it is off', async () => {
    const w = await world('mch_1', 'mch_2');
    const b = new Browser(w.cp);
    expect(await b.lock.turnOn(new FakeAuthenticator(), 'Lem', listed('mch_1'), go)).toHaveProperty(
      'locked',
      ['mch_1'],
    );
    const page = b.page({ store: new MemoryLockStore() });
    await hear(page, w.all);
    w.silent.add('mch_1');
    await hear(page, w.all);
    expect(page.view).toMatchObject({ kept: 'known', state: 'locked', mayRetire: true });
    expect(() => page.forNew()).toThrow(LockStop);
  });
});

it('a browser that lost what it kept opens no machine as off while another shows a lock', async () => {
  const { b, cp } = await locked('mch_1');
  cp.machines.set('mch_2', await LockedMachine.make('mch_2'));
  const page = b.page({ store: new MemoryLockStore() });
  await hear(page, listed('mch_1'));
  expect(await stop(page.machine('mch_2', null))).toBe('unlock');
});

it('a browser whose lock ended takes a machine under a new key that is off for off', async () => {
  const { b, cp, all, phone } = await locked('mch_1');
  expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
  b.store.loseChain('u_1');
  const page = b.page();
  await vi.waitFor(() => expect(page.view.kept).toBe('known'));
  cp.machines.set('mch_1', await LockedMachine.make('mch_1'));
  expect(await stop(page.taken('mch_1'))).toBe('none');
});

describe('a store', () => {
  it('that could not be read, and then can, is gone by again', async () => {
    const { b, all } = await locked('mch_1');
    const read = b.store.chain;
    b.store.chain = () => Promise.reject(new Error('blocked'));
    const page = b.page();
    await vi.waitFor(() => expect(page.view.kept).toBe('unreadable'));
    b.store.chain = read;
    b.store.wrote();
    await vi.waitFor(() => expect(page.view).toMatchObject({ kept: 'known', state: 'open' }));
    expect(await page.look(all)).toBe('locked');
    expect(await page.machine('mch_1', null)).not.toBeNull();
  });

  it('that could be read, and then cannot, stops the page: another tab may have ended what it holds', async () => {
    const { b, all } = await locked('mch_1');
    b.store.chain = () => Promise.reject(new Error('blocked'));
    b.store.wrote();
    await vi.waitFor(() => expect(b.lock.view).toMatchObject({ kept: 'unreadable', state: 'off' }));
    expect(await stop(b.lock.look(all))).toBe('storage');
    expect(await stop(b.lock.machine('mch_1', null))).toBe('storage');
  });
});

describe('a lock that was turned off, while a machine took another Change', () => {
  it('shows as off, and no passkey is made for a new one before that machine is out of it', async () => {
    const { b, cp, all, silent, phone } = await locked('mch_1', 'mch_2');
    const c = new Browser(cp);
    await hear(c.lock, all);
    expect(await c.lock.unlock(phone)).toBe('done');
    b.here();
    silent.add('mch_2');
    expect(await b.lock.change({ off: true }, phone, listed('mch_1'))).toBe('done');
    c.here();
    silent.delete('mch_2');
    silent.add('mch_1');
    const more = createdPasskey(await new FakeAuthenticator().create(c.lock.newPasskey('Lem')), now);
    expect(await c.lock.change({ add: more, name: '' }, phone, listed('mch_2'))).toBe('done');
    b.here();
    silent.clear();
    await hear(b.lock, all);
    expect(b.lock.view).toMatchObject({ kept: 'known', state: 'off' });
    expect(b.lock.forNew()).toBeNull();
    const other = new FakeAuthenticator();
    expect(await b.lock.turnOn(other, 'Lem', all, go)).toBe('locked');
    expect(other.created).toBeNull();
  });
});

describe('a store that could not be read', () => {
  it('is no store without a lock, though another tab takes the flag away', async () => {
    const { b } = await locked('mch_1');
    b.store.chain = () => Promise.reject(new Error('blocked'));
    const page = b.page();
    await vi.waitFor(() => expect(page.view.kept).toBe('unreadable'));
    setFlag('u_1', null);
    b.store.wrote();
    await quiet();
    expect(await stop(page.look([]))).toBe('storage');
    expect(page.view.kept).toBe('unreadable');
    expect(() => page.forNew()).toThrow(LockStop);
  });
});

describe('a page that is closed', () => {
  it('asks for no touch, and says why its store could not be read', async () => {
    const { b, phone } = await locked('mch_1');
    const touches = phone.touches;
    const read = b.page();
    await vi.waitFor(() => expect(read.view.kept).toBe('known'));
    read.close();
    expect(await stop(read.unlock(phone))).toBe('storage');
    b.store.chain = () => Promise.reject(new LockError('newer'));
    const page = b.page();
    await vi.waitFor(() => expect(page.view).toMatchObject({ kept: 'unreadable', unread: 'newer' }));
    page.close();
    expect(await stop(page.unlock(phone))).toBe('newer');
    expect(phone.touches).toBe(touches);
  });

  it('has a machine added without Lock only where it never had one', async () => {
    const { cp } = await world('mch_1');
    const { lock } = new Browser(cp);
    lock.close();
    expect(lock.forNew()).toBeNull();
    const { b } = await locked('mch_1');
    const page = b.page();
    page.close();
    expect(() => page.forNew()).toThrow(LockStop);
  });
});

it('a lock that was taken off at its machines, or turned off, is not touched for', async () => {
  const { b, at, all, phone } = await locked('mch_1');
  await at('mch_1').unlock();
  await hear(b.lock, all);
  const touches = phone.touches;
  expect(await b.lock.unlock(phone)).toBe('no-machine');
  const w = await locked('mch_1');
  expect(await w.b.lock.change({ off: true }, w.phone, w.all)).toBe('done');
  const before = w.phone.touches;
  expect(await w.b.lock.unlock(w.phone)).toBe('no-machine');
  expect([phone.touches, w.phone.touches]).toEqual([touches, before]);
});

it('a browser whose lock ended, and that lost what it kept, holds no machine to a key by itself', async () => {
  const { b, cp, all, phone } = await locked('mch_1');
  expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
  const store = new MemoryLockStore();
  const page = b.page({ store });
  await hear(page, all);
  expect(await store.machines('u_1')).toEqual([]);
  cp.machines.set('mch_1', await LockedMachine.make('mch_1'));
  await hear(page, all);
  expect(page.view.machines.get('mch_1')?.stands).toBe('unlocked');
});

describe('a lock that was taken off at its machines', () => {
  it('is given to no machine and asked nothing of, though this browser still has a pass for it', async () => {
    const { cp, all, at } = await world('mch_1');
    const b = new Browser(cp);
    const phone = new FakeAuthenticator();
    phone.syncable = false;
    expect(await b.lock.turnOn(phone, 'Lem', all, go)).toHaveProperty('locked', ['mch_1']);
    b.lock.leaveNew();
    expect(b.lock.view.offer).toBe('second');
    await at('mch_1').unlock();
    await hear(b.lock, all);
    expect(b.lock.view).toMatchObject({ state: 'off', until: null, passkeys: [], offer: null });
    expect(await stop(b.lock.lockMachine('mch_1'))).toBe('unlock');
    expect(at('mch_1').state).toBe('off');
    expect(() => b.lock.newPasskey('Lem')).toThrow(LockStop);
    expect(await stop(b.lock.made(new Uint8Array(16), true))).toBe('unlock');
    await b.lock.added('mch_9', new Uint8Array(65), 1);
    expect((await b.store.machines('u_1')).map((m) => m.machineId)).toEqual(['mch_1']);
  });

  it('has no removed passkey that a machine never heard may still take', async () => {
    const { b, at, all, phone } = await locked('mch_1');
    const second = new FakeAuthenticator();
    const more = createdPasskey(await second.create(b.lock.newPasskey('Lem')), now);
    expect(await b.lock.change({ add: more, name: '' }, phone, all)).toBe('done');
    expect(await b.lock.change({ remove: more.credentialId }, phone, all)).toBe('done');
    b.lock.online(listed('mch_1', 'mch_2'));
    await quiet();
    expect(b.lock.view.passkeys.map((p) => p.state)).toEqual(['in', 'removed']);
    await at('mch_1').unlock();
    await hear(b.lock, all);
    expect(b.lock.view).toMatchObject({ state: 'off', passkeys: [] });
  });

  it('has no names to wait for, nor any that are away', async () => {
    const { b, at, all } = await locked('mch_1');
    const page = b.page({ names: new MemoryNamesStore() });
    await vi.waitFor(() => expect(page.view.kept).toBe('known'));
    expect(page.view.names.away).toBe('offline');
    await at('mch_1').unlock();
    await hear(page, all);
    expect(page.view).toMatchObject({ state: 'off', names: { waitsFor: [], away: null } });

    const w = await world('mch_1');
    const made = await makeLock({ now });
    await w.at('mch_1').lock(made.lockId, made.history);
    const old = new Browser(w.cp).lock;
    await hear(old, w.all);
    expect(await old.unlock(made.phone)).toBe('done');
    old.online(listed('mch_1', 'mch_2'));
    await quiet();
    expect(old.view.names.waitsFor).toContain('mch_2');
    await w.at('mch_1').unlock();
    await hear(old, w.all);
    expect(old.view).toMatchObject({ state: 'off', names: { waitsFor: [], away: null } });
  });

  it('is no other lock to a passkey made for the next one, which is called unknown once it is given up', async () => {
    const { b, at, all } = await locked('mch_1');
    const gone = vi.fn();
    const page = b.page({ gone });
    await vi.waitFor(() => expect(page.view.kept).toBe('known'));
    await at('mch_1').unlock();
    await hear(page, all);
    const phone = new FakeAuthenticator();
    phone.touch = () => Promise.reject(dismissed());
    expect(await page.turnOn(phone, 'Lem', all, go)).toBe('declined');
    page.leaveNew();
    expect(gone).toHaveBeenCalledOnce();
  });

  it('as another tab heard is over here too, whatever the machine said here before', async () => {
    const { b, at, all } = await locked('mch_1');
    await hear(b.lock, all);
    const tab = b.page();
    await at('mch_1').unlock();
    await hear(tab, all);
    b.store.wrote();
    await vi.waitFor(() => expect(b.lock.view.state).toBe('off'));
    expect(await b.lock.turnOn(new FakeAuthenticator(), 'Lem', all, go)).toHaveProperty('locked', ['mch_1']);
  });

  it('makes room for no other while a machine last told this page of one', async () => {
    const { b, cp, at } = await locked('mch_1');
    const made = await makeLock({ now });
    const m = await LockedMachine.make('mch_2');
    await m.lock(made.lockId, made.history);
    cp.machines.set('mch_2', m);
    const both = listed('mch_1', 'mch_2');
    await hear(b.lock, both);
    const tab = b.page();
    await at('mch_1').unlock();
    await m.unlock();
    await hear(tab, both);
    b.store.wrote();
    await vi.waitFor(() => expect(b.lock.view.state).toBe('off'));
    const phone = new FakeAuthenticator();
    expect(await b.lock.turnOn(phone, 'Lem', both, go)).toBe('locked');
    expect(phone.created).toBeNull();
  });
});

describe('once a lock was turned off', () => {
  it('nothing is on its way to a machine that was never heard, nor on a page opened since', async () => {
    const { b, all, phone, silent, asked } = await locked('mch_1');
    b.lock.online(all);
    expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
    silent.add('mch_1');
    const [mac] = all;
    b.lock.online([there(mac), { ...there(mac), machine_id: 'mch_2', online: false }]);
    await quiet();
    expect(b.lock.view).toMatchObject({ state: 'off', awaits: false });
    const page = b.page();
    const before = asked('mch_1');
    page.online(all);
    await quiet();
    expect(page.view).toMatchObject({ kept: 'known', state: 'off', awaits: false });
    expect(asked('mch_1')).toBe(before);
  });

  it('a pane that waited for its machine since before goes on as that one says that it is off', async () => {
    const { b, all, phone, silent } = await locked('mch_1', 'mch_2');
    silent.add('mch_2');
    const pane = stop(b.lock.taken('mch_2'));
    await quiet();
    expect(await b.lock.change({ off: true }, phone, listed('mch_1'))).toBe('done');
    silent.clear();
    await hear(b.lock, all);
    expect(await pane).toBe('none');
  });

  it('a machine that has yet to leave it is no lock in force, though another has a new one', async () => {
    const { b, at, all, phone, silent } = await locked('mch_1', 'mch_2');
    silent.add('mch_2');
    expect(await b.lock.change({ off: true }, phone, listed('mch_1'))).toBe('done');
    const made = await makeLock({ now });
    await at('mch_1').lock(made.lockId, made.history);
    await hear(b.lock, all);
    expect(b.lock.view.state).toBe('locked');
    silent.clear();
    silent.add('mch_1');
    at('mch_2').take = () => Promise.resolve('gap');
    await hear(b.lock, all);
    expect(await b.lock.look(all)).not.toBe('locked');
  });
});

it('a page that has a lock and no pass makes its key before the press', async () => {
  const { b } = await locked('mch_1');
  await b.store.forgetMe();
  const make = vi.spyOn(crypto.subtle, 'generateKey');
  const page = b.page();
  await vi.waitFor(() => expect(page.view).toMatchObject({ kept: 'known', state: 'locked' }));
  expect(make).toHaveBeenCalledOnce();
  make.mockRestore();
});

it('a press before the store was read waits for that, and says why it could not be', async () => {
  const { b, phone } = await locked('mch_1');
  const touches = phone.touches;
  b.store.chain = () => Promise.reject(new LockError('newer'));
  expect(await stop(b.page().unlock(phone))).toBe('newer');
  expect(phone.touches).toBe(touches);
});
