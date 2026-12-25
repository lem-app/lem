// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

/** What this browser asks of all of its machines, and what the silence of one, another key in its place or an
 * empty list does to the answer. A title with "known accident" pins what no one chose: change it on purpose. */

import { encodeBase64Url as b64, humanFingerprint } from '@lem/runtime/lem-protocol.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LockCreateRequest, LockReport, MachineSummary } from '@/api/types';
import {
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
import type { LockKeeper } from './core';
import { LockStop, type KeeperDeps } from './keeper';
import { allMade, madeFor } from './made';
import { createdPasskey } from './passkey';
import type { Passkey } from './statements';
import { forgetPasses } from './store';

const DAY = 24 * 60 * 60;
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
const handed = (q: LockCreateRequest) => q.request.length > 92;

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

/** Machines in a world where any can be silent, and any can have another key answer for it. */
async function world(...ids: string[]) {
  const machines = await Promise.all(ids.map((id) => LockedMachine.make(id)));
  const cp = new FakeControlPlane(machines, clock);
  const silent = new Set<string>();
  cp.drop = (q) => silent.has(q.machine_id);
  const asked = (id: string) => cp.requests.filter((q) => q.machine_id === id).length;
  const at = (id: string) => there(cp.machines.get(id));
  const planted = async (id: string) => {
    const liar = await LockedMachine.make(id);
    cp.machines.set(id, liar);
    return liar;
  };
  return { cp, all: listed(...ids), silent, asked, at, planted };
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

/** A lock from before its passkeys had names, and a browser that is in. */
async function nameless(...ids: string[]) {
  const w = await world(...ids);
  const made = await makeLock({ now });
  for (const id of ids) await w.at(id).lock(made.lockId, made.history);
  const b = new Browser(w.cp);
  await hear(b.lock, w.all);
  expect(await b.lock.unlock(made.phone)).toBe('done');
  return { ...w, b, phone: made.phone };
}

async function another(lock: LockKeeper): Promise<Passkey> {
  return createdPasskey(await new FakeAuthenticator().create(lock.newPasskey('Lem')), now);
}

const has = (lock: LockKeeper, p: Passkey) =>
  lock.view.passkeys.find((q) => b64(q.credentialId) === b64(p.credentialId));
const row = (lock: LockKeeper, id: string) => lock.view.machines.get(id);

/** Another browser turns the lock off by hand at these machines, and another on there. */
async function anotherLock(cp: FakeControlPlane, ...ids: string[]) {
  for (const id of ids) await cp.machines.get(id)?.unlock();
  const c = new Browser(cp);
  const phone = new FakeAuthenticator();
  expect(await c.lock.turnOn(phone, 'Lem', listed(...ids), go)).toHaveProperty('locked', ids);
  return { phone, id: there(c.lock.forNew()).id };
}

describe('a lock that was turned off is called old', () => {
  // Off at every machine that answered, and the page was given no list yet.
  async function off(...silently: string[]) {
    const w = await locked('mch_1', 'mch_2');
    const old = vi.fn();
    const lock = w.b.page({ old });
    for (const id of silently) w.silent.add(id);
    expect(await lock.change({ off: true }, w.phone, w.all)).toBe('done');
    await quiet();
    expect(lock.view.state).toBe('off');
    expect(old).not.toHaveBeenCalled();
    return { ...w, old, lock };
  }

  it('by no empty list, nor before there is one', async () => {
    const { b, all, old, lock } = await off();
    await lock.forget('mch_1');
    await lock.forget('mch_2');
    b.store.wrote();
    await quiet();
    lock.online([]);
    b.store.wrote();
    await quiet();
    expect(old).not.toHaveBeenCalled();
    lock.online(all);
    await hear(lock, all);
    await vi.waitFor(() => expect(old).toHaveBeenCalledOnce());
  });

  it('not while a machine that only this browser knows is silent', async () => {
    const { all, silent, old, lock } = await off('mch_2');
    lock.online(listed('mch_1'));
    await hear(lock, listed('mch_1'));
    await quiet();
    expect(row(lock, 'mch_1')?.stands).toBe('unlocked');
    expect(old).not.toHaveBeenCalled();
    silent.clear();
    lock.online(all);
    await hear(lock, all);
    await vi.waitFor(() => expect(old).toHaveBeenCalledOnce());
  });

  it('by no "off" under another key than the machine has', async () => {
    const { b, cp, all, at, planted, old, lock } = await off();
    const own = at('mch_2');
    await planted('mch_2');
    await hear(lock, all);
    lock.online(all);
    await hear(lock, all);
    b.store.wrote();
    await quiet();
    expect(row(lock, 'mch_2')?.stands).toBe('changed');
    expect(old).not.toHaveBeenCalled();
    cp.machines.set('mch_2', own);
    await hear(lock, all);
    await vi.waitFor(() => expect(old).toHaveBeenCalledOnce());
  });

  it('though the list still has a machine that was removed from the account', async () => {
    const { all, old, lock } = await off();
    const removed = { machine_id: 'mch_9', online: false, status: 'revoked' } as unknown as MachineSummary;
    lock.online([...all, removed]);
    await hear(lock, all);
    await vi.waitFor(() => expect(old).toHaveBeenCalledOnce());
  });

  it('only while every machine still answers', async () => {
    const { b, all, silent, old, lock } = await off();
    await hear(lock, all);
    silent.add('mch_2');
    await hear(lock, all);
    lock.online(all);
    b.store.wrote();
    await quiet();
    expect(row(lock, 'mch_1')?.stands).toBe('unlocked');
    expect(old).not.toHaveBeenCalled();
    silent.clear();
    await hear(lock, all);
    await vi.waitFor(() => expect(old).toHaveBeenCalledOnce());
  });
});

describe('a lock is over', () => {
  it('though a machine that this browser knows never had it', async () => {
    const { b, cp, at } = await locked('mch_1');
    cp.machines.set('mch_2', await LockedMachine.make('mch_2'));
    const both = listed('mch_1', 'mch_2');
    await hear(b.lock, both);
    expect(b.lock.view.state).toBe('open');
    await at('mch_1').unlock();
    await hear(b.lock, both);
    expect(b.lock.view.state).toBe('off');
    expect(b.lock.forNew()).toBeNull();
  });

  it('and nobody hides that a machine has a newer one by answering for it under another key', async () => {
    const { b, cp, all, phone, planted } = await locked('mch_1');
    expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
    await new Browser(cp).lock.turnOn(new FakeAuthenticator(), 'Lem', all, go);
    b.here();
    expect(await b.lock.look(all)).toBe('locked');
    const liar = await planted('mch_1');
    await hear(b.lock, all);
    expect(row(b.lock, 'mch_1')?.stands).toBe('changed');
    expect(liar.state).toBe('off');
    expect(b.lock.view.state).toBe('locked');
    // Else a machine is added without the lock, for the host to open.
    expect(() => b.lock.forNew()).toThrow(LockStop);
  });

  it('though a machine on the list was never heard', async () => {
    const { b, all, silent, at } = await locked('mch_1');
    silent.add('mch_2');
    b.lock.online([...all, ...listed('mch_2')]);
    await at('mch_1').unlock();
    await hear(b.lock, all);
    expect(b.lock.view.state).toBe('off');
    expect(b.lock.forNew()).toBeNull();
  });
});

describe('a lock is still in force', () => {
  it('while a machine that was added with it was never heard, though the others signed that they are off', async () => {
    const { b, cp, silent, at } = await locked('mch_1');
    const added = await LockedMachine.make('mch_2');
    cp.machines.set('mch_2', added);
    await b.lock.added('mch_2', added.machineKey, 1);
    silent.add('mch_2');
    await at('mch_1').unlock();
    await hear(b.lock, listed('mch_1', 'mch_2'));
    expect(row(b.lock, 'mch_1')?.stands).toBe('unlocked');
    expect(b.lock.view.state).toBe('open');
    silent.clear();
    await hear(b.lock, listed('mch_1', 'mch_2'));
    expect(b.lock.view.state).toBe('off');
  });
});

describe('signing out while the passkey dialog is up', () => {
  const during = (b: Browser, phone: FakeAuthenticator) => ({
    create: phone.create,
    touch: async (o: PublicKeyCredentialRequestOptions) => {
      await forgetPasses(b.store);
      return phone.touch(o);
    },
  });

  it('leaves no lock in a browser that was about to open it for the first time', async () => {
    const { cp, all, phone } = await locked('mch_1');
    const c = new Browser(cp);
    await hear(c.lock, all);
    expect(await stop(c.lock.unlock(during(c, phone)))).toBe('storage');
    expect(await c.store.chain('u_1')).toBeNull();
    expect(c.page().view).toMatchObject({ state: 'off', kept: 'none' });
  });

  it('turns no Lock on', async () => {
    const { cp, all, at } = await world('mch_1');
    const b = new Browser(cp);
    expect(await stop(b.lock.turnOn(during(b, new FakeAuthenticator()), 'Lem', all, go))).toBe('storage');
    await quiet();
    expect(at('mch_1').state).toBe('off');
    expect(b.page().view).toMatchObject({ state: 'off', kept: 'none' });
  });

  it('leaves no Change, and no machine is given one', async () => {
    const { b, all, phone, at } = await locked('mch_1');
    expect(await stop(b.lock.change({ signOut: true }, during(b, phone), all))).toBe('storage');
    expect(await b.store.pending('u_1')).toBeNull();
    const next = b.page();
    next.online(all);
    await hear(next, all);
    await quiet();
    expect(at('mch_1').chain?.changes).toEqual([]);
  });

  it('leaves the key of a machine as it was, also where its code was just typed in', async () => {
    const { b, cp, at, planted } = await locked('mch_1');
    const own = at('mch_1').machineKey;
    const { machineKey } = await planted('mch_1');
    const { relay } = cp;
    cp.relay = async (m, q) => {
      await forgetPasses(b.store);
      return relay(m, q);
    };
    expect(await stop(b.lock.trust('mch_1', await humanFingerprint(machineKey)))).toBe('storage');
    expect((await b.store.machine('u_1', 'mch_1'))?.machineKey).toEqual(own);
  });
});

describe('a lock that is written into this browser', () => {
  it('is never there for another page to read as none', async () => {
    const { cp, all, phone } = await locked('mch_1');
    const c = new Browser(cp);
    await hear(c.lock, all);
    const { replaceChain } = c.store;
    let seen: unknown;
    c.store.replaceChain = async (...a) => {
      const kept = await replaceChain(...a);
      const other = c.page();
      await other.look([]);
      seen = other.view.state;
      return kept;
    };
    expect(await c.lock.unlock(phone)).toBe('done');
    expect(seen).toBe('locked');
  });

  it('and could not be leaves it as one that knows none', async () => {
    const { cp, all, phone } = await locked('mch_1');
    const c = new Browser(cp);
    await hear(c.lock, all);
    c.store.replaceChain = () => Promise.reject(new DOMException('full', 'QuotaExceededError'));
    expect(await stop(c.lock.unlock(phone))).toBe('unsaved');
    expect(c.page().view).toMatchObject({ state: 'off', kept: 'none' });
  });

  it('takes along no Change that was on its way to the one before', async () => {
    const { b, cp, all, phone } = await locked('mch_1');
    cp.drop = handed;
    expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
    expect(b.lock.view.pending).toBe('signOut');
    cp.drop = () => false;
    const next = await anotherLock(cp, 'mch_1');
    b.here();
    await hear(b.lock, all);
    expect(await b.lock.unlock(next.phone, 'mch_1')).toBe('done');
    expect(b.lock.view.pending).toBeNull();
    expect(await b.lock.change({ signOut: true }, next.phone, all)).toBe('done');
    expect(b.lock.view.pending).toBeNull();
  });
});

describe('turning Lock on again', () => {
  it('known accident A6: asks a machine that was silent a moment ago once more while a lock is still on here', async () => {
    const { b, all, at, silent, asked } = await locked('mch_1', 'mch_2');
    await at('mch_1').unlock();
    silent.add('mch_2');
    await hear(b.lock, all);
    expect(b.lock.view).toMatchObject({ mayRetire: true });
    const before = asked('mch_2');
    let during = 0;
    await b.lock.turnOn(new FakeAuthenticator(), 'Lem', all, (again) => {
      during = asked('mch_2') - before;
      again();
    });
    expect(during).toBe(1);
  });

  it('and with none on here waits for no machine that was silent a moment ago', async () => {
    const { cp, all, silent, asked } = await world('mch_1', 'mch_2');
    const { lock } = new Browser(cp);
    silent.add('mch_2');
    await hear(lock, all);
    const before = asked('mch_2');
    let during = -1;
    await lock.turnOn(new FakeAuthenticator(), 'Lem', all, (again) => {
      during = asked('mch_2') - before;
      again();
    });
    expect(during).toBe(0);
  });

  it('is stopped as too old where the one machine that answers is, whatever another key says for a second', async () => {
    const { b, all, phone, at, planted } = await locked('mch_1', 'mch_2');
    expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
    at('mch_1').old = true;
    await planted('mch_2');
    await hear(b.lock, all);
    expect(row(b.lock, 'mch_2')?.stands).toBe('changed');
    const next = new FakeAuthenticator();
    expect(await stop(b.lock.turnOn(next, 'Lem', all, go))).toBe('old');
    expect(next.created).toBeNull();
  });

  it('is stopped as unheard, and not as too old, where only another key answers and that engine is', async () => {
    const { b, all, phone, planted } = await locked('mch_1');
    expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
    (await planted('mch_1')).old = true;
    await hear(b.lock, all);
    expect(row(b.lock, 'mch_1')?.stands).toBe('changed');
    const next = new FakeAuthenticator();
    expect(await b.lock.turnOn(next, 'Lem', all, go)).toBe('no-machine');
    // The look alone stands between this and a lock that is on at no machine.
    expect(next.touches).toBe(0);
    expect(b.lock.view.state).toBe('off');
  });

  it.each(['is not there any more', 'is called too old since'])(
    'is stopped as too old where the one new engine %s',
    async (what) => {
      const { cp, all, at } = await world('mch_1', 'mch_2');
      at('mch_1').old = true;
      const { lock } = new Browser(cp);
      await hear(lock, all);
      const gone = what === 'is not there any more';
      if (!gone) cp.refuse = (q) => (q.machine_id === 'mch_2' ? 'engine_outdated' : null);
      const now = gone ? all.map((m) => ({ ...m, online: m.machine_id === 'mch_1' })) : all;
      await hear(lock, now);
      const phone = new FakeAuthenticator();
      expect(await stop(lock.turnOn(phone, 'Lem', now, go))).toBe('old');
      expect(phone.created).toBeNull();
    },
  );

  it('asks for no touch where only another key answers for the one machine, which has another lock since', async () => {
    const { b, cp, all, phone, at, planted } = await locked('mch_1');
    expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
    await anotherLock(cp, 'mch_1');
    expect(at('mch_1').state).toBe('on');
    b.here();
    await planted('mch_1');
    const next = new FakeAuthenticator();
    expect(await b.lock.turnOn(next, 'Lem', all, go)).toBe('no-machine');
    expect(next.touches).toBe(0);
    expect(b.lock.view.state).toBe('off');
  });

  it('tells of a machine by what it signed last, and not where it fell silent since', async () => {
    const { cp, all, silent } = await world('mch_1', 'mch_2');
    const { lock } = new Browser(cp);
    const off = lock.subscribe(() => {
      if (silent.has('mch_2') || row(lock, 'mch_2')?.stands !== 'locked') return;
      silent.add('mch_2');
      void lock.look(all);
    });
    const { relay } = cp;
    // The other is slow, so that the one that locked has the time to go.
    cp.relay = async (m, q) => {
      if (m.machine_id === 'mch_1' && cp.machines.get('mch_1')?.state === 'on') await quiet();
      return relay(m, q);
    };
    const done = await lock.turnOn(new FakeAuthenticator(), 'Lem', all, go);
    off();
    expect(done).toEqual({ locked: ['mch_1'], notLocked: ['mch_2'] });
  });
});

describe('looking', () => {
  it('takes an "off" under another key for silence, also where a machine is to be added', async () => {
    const { b, all, phone, planted } = await locked('mch_1');
    expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
    await planted('mch_1');
    expect(await b.lock.look(all)).toBe('silent');
    expect(row(b.lock, 'mch_1')?.stands).toBe('changed');
    expect(await b.lock.look(all, true)).toBe('silent');
  });

  it.each([
    ['mch_1', 'mch_2'],
    ['mch_2', 'mch_1'],
  ])(
    'goes by the word of %s where another key answers for %s, unless a machine is to be added',
    async (own, other) => {
      const { b, all, phone, planted } = await locked('mch_1', 'mch_2');
      expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
      await planted(other);
      expect(await b.lock.look(all)).toBe('none');
      expect(row(b.lock, own)?.stands).toBe('unlocked');
      expect(row(b.lock, other)?.stands).toBe('changed');
      expect(await b.lock.look(all, true)).toBe('silent');
    },
  );

  it('stops for no silent machine, unless one is to be added: that one may have a lock', async () => {
    const { cp, all, at, silent } = await world('mch_1', 'mch_2');
    const made = await makeLock({ now });
    await at('mch_2').lock(made.lockId, made.history);
    silent.add('mch_2');
    const { lock } = new Browser(cp);
    expect(await lock.look(all)).toBe('none');
    expect(await lock.look(all, true)).toBe('silent');
    silent.clear();
    expect(await lock.look(all, true)).toBe('locked');
  });

  it.each<[string, (lock: LockKeeper, silent: Set<string>) => unknown]>([
    [
      'is called offline',
      (lock) =>
        lock.online([
          { machine_id: 'mch_1', online: false, status: 'active' } as unknown as MachineSummary,
          ...listed('mch_2'),
        ]),
    ],
    ['falls silent', (lock, silent) => (silent.add('mch_1'), lock.look(listed('mch_1')))],
    ['is forgotten', (lock) => lock.forget('mch_1')],
  ])(
    'known accident A9: goes by what a machine said to it, though that one %s before the last has answered',
    async (_, then) => {
      const { cp, all, silent } = await world('mch_1', 'mch_2');
      const { lock } = new Browser(cp);
      const { relay } = cp;
      let answer = () => {};
      const slow = new Promise<void>((r) => (answer = r));
      cp.relay = async (m, q) => {
        if (m.machine_id === 'mch_2') await slow;
        return relay(m, q);
      };
      const look = lock.look(all, true);
      await vi.waitFor(() => expect(row(lock, 'mch_1')?.stands).toBe('unlocked'));
      await then(lock, silent);
      await vi.waitFor(() => expect(row(lock, 'mch_1')?.stands).not.toBe('unlocked'));
      answer();
      expect(await look).toBe('none');
    },
  );

  it('no lock is left of a machine that is forgotten, unless another showed it too', async () => {
    const { cp, all } = await locked('mch_1', 'mch_2');
    const c = new Browser(cp);
    await hear(c.lock, all);
    await c.lock.forget('mch_1');
    expect(c.lock.view).toMatchObject({ state: 'locked', kept: 'known' });
    await c.lock.forget('mch_2');
    expect(c.lock.view).toMatchObject({ state: 'off', kept: 'none' });
    expect(c.page().view).toMatchObject({ state: 'off', kept: 'none' });
  });

  it('a browser that is in keeps the lock, though its last machine is forgotten', async () => {
    const { b, all } = await locked('mch_1');
    await hear(b.lock, all);
    await b.lock.forget('mch_1');
    expect(b.lock.view).toMatchObject({ state: 'open', kept: 'known' });
    expect(b.lock.forNew()).not.toBeNull();
    expect(there(await b.store.chain('u_1')).changes).toEqual([]);
  });

  it('a browser that lost the lock it knew still asks for it, though its last machine is forgotten', async () => {
    const { b, all } = await locked('mch_1');
    const lost = b.page({ store: new MemoryLockStore() });
    await hear(lost, all);
    await lost.forget('mch_1');
    for (const lock of [lost, b.page({ store: new MemoryLockStore() })]) {
      await quiet();
      expect(lock.view).toMatchObject({ state: 'locked', kept: 'known' });
      expect(() => lock.forNew()).toThrow(LockStop);
    }
  });
});

describe('a passkey that was made here and left', () => {
  it('known accident A4: is settled by an empty list where nothing was given out', async () => {
    const { cp, all } = await world('mch_1');
    const b = new Browser(cp);
    const phone = new FakeAuthenticator();
    phone.touch = () => Promise.reject(new DOMException('not allowed', 'NotAllowedError'));
    expect(await b.lock.turnOn(phone, 'Lem', all, go)).toBe('declined');
    b.lock.close();
    await quiet();
    const gone = vi.fn();
    const next = b.page({ gone });
    await hear(next, all);
    await quiet();
    expect(allMade('u_1')).toHaveLength(1);
    expect(gone).not.toHaveBeenCalled();
    next.online([]);
    await hear(next, all);
    await vi.waitFor(() => expect(gone).toHaveBeenCalledExactlyOnceWith(phone.credentialId));
  });

  it('is not settled by a page that has yet to hear of a Change with it, also where no news can be noted', async () => {
    const { b, cp, all, phone } = await locked('mch_1', 'mch_2');
    const gone = vi.fn();
    const behind = b.page({ gone });
    behind.online(all);
    await hear(behind, all);
    const passkey = await another(b.lock);
    await b.lock.made(passkey.credentialId, true);
    const write = b.storage.setItem.bind(b.storage);
    b.storage.setItem = (k: string, v: string) => {
      if (k.startsWith('lem.lock-seen')) throw new DOMException('full', 'QuotaExceededError');
      write(k, v);
    };
    cp.drop = handed;
    expect(await b.lock.change({ add: passkey, name: '' }, phone, all)).toBe('done');
    b.lock.leave(passkey.credentialId);
    expect(behind.view.pending).toBeNull();
    await hear(behind, all);
    await quiet();
    expect(gone).not.toHaveBeenCalled();
  });
});

describe('the first name of a lock', () => {
  it('waits for no machine that signed that it is off, whoever answers for it since', async () => {
    const { b, all, at, planted } = await nameless('mch_1', 'mch_2');
    at('mch_2').old = true;
    await hear(b.lock, all);
    expect(b.lock.view.names.waitsFor).toEqual(['mch_2']);
    await at('mch_2').unlock();
    await hear(b.lock, all);
    expect(b.lock.view.names.waitsFor).toEqual([]);
    await planted('mch_2');
    await hear(b.lock, all);
    expect(row(b.lock, 'mch_2')?.stands).toBe('changed');
    expect(b.lock.view.names.waitsFor).toEqual([]);
  });

  it('brings their key to a machine that was under the lock then, though another key answered for it', async () => {
    const { b, cp, all, phone, at, planted } = await nameless('mch_1', 'mch_2');
    const own = at('mch_2');
    await planted('mch_2');
    await hear(b.lock, all);
    expect(row(b.lock, 'mch_2')?.stands).toBe('changed');
    expect(await b.lock.change({ add: await another(b.lock), name: 'Mac' }, phone, all)).toBe('done');
    cp.machines.set('mch_2', own);
    await hear(b.lock, all);
    await quiet();
    expect(own.namesKey).toEqual(at('mch_1').namesKey);
    expect(own.namesKey).not.toBeNull();
  });

  it('waits for a machine that this browser knows and that reads none, also before there is a list', async () => {
    const { b, all, phone, at } = await nameless('mch_1', 'mch_2');
    at('mch_2').old = true;
    await hear(b.lock, all);
    await vi.waitFor(() => expect(b.lock.view.names.waitsFor).toEqual(['mch_2']));
    // Begun now, it would leave that machine out of the lock for good.
    expect(await b.lock.change({ add: await another(b.lock), name: 'Mac' }, phone, all)).toBe('done');
    expect(at('mch_2').chain?.changes).toHaveLength(1);
    expect(at('mch_1').chain?.state.namesKeyId).toBeUndefined();
  });

  it('does not wait for a machine that was never heard and is called too old', async () => {
    const { b, cp, all } = await nameless('mch_1');
    cp.refuse = (q) => (q.machine_id === 'mch_9' ? 'engine_outdated' : null);
    b.lock.online([...all, ...listed('mch_9')]);
    await vi.waitFor(() => expect(row(b.lock, 'mch_9')?.stands).toBe('unlocked'));
    expect(b.lock.view.names.waitsFor).toEqual([]);
  });

  it('and with such a machine on the list the names are called lost all the same', async () => {
    const { cp, all, phone, at } = await locked('mch_1');
    await vi.waitFor(() => expect(at('mch_1').namesKey).not.toBeNull());
    at('mch_1').namesKey = null;
    const c = new Browser(cp);
    await hear(c.lock, all);
    expect(await c.lock.unlock(phone)).toBe('done');
    c.lock.online(all);
    await vi.waitFor(() => expect(c.lock.view.names.away).toBe('none'));
    cp.refuse = (q) => (q.machine_id === 'mch_9' ? 'engine_outdated' : null);
    const both = [...all, ...listed('mch_9')];
    c.lock.online(both);
    await hear(c.lock, both);
    expect(row(c.lock, 'mch_9')?.stands).toBe('unlocked');
    expect(c.lock.view.names.away).toBe('none');
  });
});

describe('the key to the names', () => {
  it('is not called lost before there is a list of the machines', async () => {
    const { cp, all, phone, at } = await locked('mch_1');
    await vi.waitFor(() => expect(at('mch_1').namesKey).not.toBeNull());
    at('mch_1').namesKey = null;
    const c = new Browser(cp);
    await hear(c.lock, all);
    expect(await c.lock.unlock(phone)).toBe('done');
    await hear(c.lock, all);
    expect(c.lock.view.names.away).toBe('offline');
    c.lock.online(all);
    await vi.waitFor(() => expect(c.lock.view.names.away).toBe('none'));
  });

  it('is not called lost by the word of another key than the machine has', async () => {
    const { cp, all, phone, at, planted } = await locked('mch_1');
    await vi.waitFor(() => expect(at('mch_1').namesKey).not.toBeNull());
    at('mch_1').namesKey = null;
    const c = new Browser(cp);
    await hear(c.lock, all);
    expect(await c.lock.unlock(phone)).toBe('done');
    c.lock.online(all);
    await quiet();
    expect(c.lock.view.names.away).toBe('none');
    await planted('mch_1');
    await hear(c.lock, all);
    expect(row(c.lock, 'mch_1')?.stands).toBe('changed');
    expect(c.lock.view.names.away).toBe('offline');
  });

  it('goes to no machine that lacks a Change and does not take it', async () => {
    const { b, all, phone, silent, at } = await locked('mch_1', 'mch_2');
    await quiet();
    const two = at('mch_2');
    two.namesKey = null;
    silent.add('mch_2');
    expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
    silent.clear();
    const given: unknown[] = [];
    const take = two.take.bind(two);
    two.take = async (t) => {
      given.push(t.names_key);
      return t.changes.length > 0 ? 'refused' : take(t);
    };
    await hear(b.lock, all);
    await quiet();
    expect(row(b.lock, 'mch_2')?.behind).toBe(true);
    expect(given.length).toBeGreaterThan(0);
    expect(given.filter((k) => k !== undefined)).toEqual([]);
  });

  it('never goes with the lock to a machine that is still off', async () => {
    const { b, cp, all, phone } = await locked('mch_1');
    expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
    const next = await LockedMachine.make('mch_2');
    cp.machines.set('mch_2', next);
    const given: string[] = [];
    const take = next.take.bind(next);
    next.take = (t) => {
      given.push(`${next.state}, ${t.names_key === undefined ? 'without' : 'with'} it`);
      return take(t);
    };
    await b.lock.lockMachine('mch_2');
    await quiet();
    expect(given).toEqual(['off, without it', 'on, with it']);
    expect(next.namesKey).not.toBeNull();
  });

  it('goes to no machine for a press during which another key answered', async () => {
    const { b, cp, all, at, planted } = await locked('mch_1');
    // The host's machine, met before its key was checked by anyone.
    const met = await LockedMachine.make('mch_2');
    cp.machines.set('mch_2', met);
    const both = [...all, ...listed('mch_2')];
    await hear(b.lock, both);
    const { chain } = at('mch_1');
    await met.lock(there(chain).state.lockId, there(chain));
    await planted('mch_2');
    expect(await stop(b.lock.lockMachine('mch_2'))).toBe('identity');
    cp.machines.set('mch_2', met);
    await hear(b.lock, both);
    await quiet();
    expect(row(b.lock, 'mch_2')?.stands).toBe('locked');
    expect(met.namesKey).toBeNull();
    // What the person reads off the machine itself settles it.
    expect(await b.lock.trust('mch_2', await humanFingerprint(met.machineKey))).toBe(true);
    await vi.waitFor(() => expect(met.namesKey).not.toBeNull());
  });

  it('is not asked of a machine that another key answers for', async () => {
    const { cp, all, phone, at, planted } = await locked('mch_1');
    await vi.waitFor(() => expect(at('mch_1').namesKey).not.toBeNull());
    const { chain, namesKey } = at('mch_1');
    at('mch_1').namesKey = null;
    const secret = vi.fn(() => Promise.reject(new Error('refused')));
    const c = new Browser(cp, { secret });
    await hear(c.lock, all);
    expect(await c.lock.unlock(phone)).toBe('done');
    Object.assign(await planted('mch_1'), { state: 'on', chain, namesKey });
    await hear(c.lock, all);
    await quiet();
    expect(row(c.lock, 'mch_1')?.stands).toBe('changed');
    expect(secret).not.toHaveBeenCalled();
  });

  it('is called lost though another key answers for a machine that is off', async () => {
    const { cp, all, phone, at, planted } = await locked('mch_1', 'mch_2');
    await vi.waitFor(() => expect(at('mch_1').namesKey).not.toBeNull());
    at('mch_1').namesKey = null;
    await at('mch_2').unlock();
    const c = new Browser(cp);
    await hear(c.lock, all);
    expect(await c.lock.unlock(phone)).toBe('done');
    c.lock.online(all);
    await hear(c.lock, all);
    await vi.waitFor(() => expect(c.lock.view.names.away).toBe('none'));
    await planted('mch_2');
    await hear(c.lock, all);
    expect(row(c.lock, 'mch_2')?.stands).toBe('changed');
    expect(c.lock.view.names.away).toBe('none');
  });

  it('is called lost by the machines on the list, and not before there is one, whatever else this browser knows', async () => {
    const { cp, all, phone, silent, at } = await locked('mch_1', 'mch_2');
    await vi.waitFor(() => expect(at('mch_1').namesKey).not.toBeNull());
    at('mch_1').namesKey = null;
    silent.add('mch_2');
    const c = new Browser(cp);
    await hear(c.lock, all);
    expect(await c.lock.unlock(phone)).toBe('done');
    await c.lock.added('mch_2', at('mch_2').machineKey, 1);
    await quiet();
    expect(c.lock.view.names.away).toBe('offline');
    c.lock.online(listed('mch_1'));
    await vi.waitFor(() => expect(c.lock.view.names.away).toBe('none'));
  });
});

describe('a press on Unlock', () => {
  it('goes on where a machine has answered on this visit and is silent since', async () => {
    const { b, all, phone, silent } = await locked('mch_1');
    now += 31 * DAY;
    const lock = b.page();
    await hear(lock, all);
    silent.add('mch_1');
    await hear(lock, all);
    expect(row(lock, 'mch_1')?.stands).toBe('offline');
    expect(lock.view).toMatchObject({ state: 'locked', checked: true });
    expect(await lock.unlock(phone)).toBe('done');
  });

  it('asks the machines of the list where this browser knows none yet', async () => {
    const { cp, all, phone } = await locked('mch_1');
    const c = new Browser(cp);
    c.lock.online(all);
    await quiet();
    expect(await c.lock.unlock(phone)).toBe('done');
  });

  it('is for the lock kept here while a machine last signed for it, though that one is silent and another has a newer', async () => {
    const { b, cp, all, phone, silent } = await locked('mch_1', 'mch_2');
    const { id } = there(b.lock.forNew());
    await anotherLock(cp, 'mch_2');
    b.here();
    now += 31 * DAY;
    const lock = b.page();
    await hear(lock, all);
    silent.add('mch_1');
    await hear(lock, all);
    expect(row(lock, 'mch_2')?.other).toBe(true);
    expect(await lock.unlock(phone)).toBe('done');
    expect(there(lock.forNew()).id).toEqual(id);
  });

  it('is for the lock of the machine met first, where each has another', async () => {
    const { b, cp, all } = await locked('mch_1', 'mch_2');
    const one = await anotherLock(cp, 'mch_1');
    const two = await anotherLock(cp, 'mch_2');
    b.here();
    const lock = b.page();
    await hear(lock, all);
    expect(await lock.unlock(two.phone)).toBe('other-passkey');
    expect(await lock.unlock(one.phone)).toBe('done');
    expect(there(lock.forNew()).id).toEqual(one.id);
  });

  it('that could not be written says so, and is no dialog that was closed', async () => {
    const { cp, all, phone } = await locked('mch_1');
    const c = new Browser(cp);
    await hear(c.lock, all);
    c.store.replaceChain = () => Promise.reject(new DOMException('aborted', 'NotAllowedError'));
    expect(await stop(c.lock.unlock(phone))).toBe('unsaved');
    expect(c.lock.view.state).toBe('locked');
  });

  it('goes over to a newer lock though another key answers for one that has it', async () => {
    const { b, cp, all, planted } = await locked('mch_1', 'mch_2');
    const next = await anotherLock(cp, 'mch_1', 'mch_2');
    b.here();
    const lock = b.page();
    await hear(lock, all);
    await planted('mch_1');
    await hear(lock, all);
    expect(row(lock, 'mch_1')?.stands).toBe('changed');
    expect(await lock.unlock(next.phone)).toBe('done');
    expect(there(lock.forNew()).id).toEqual(next.id);
  });
});

describe('whoever waits for a machine to have the lock', () => {
  it('waits while it is silent, also where no lock is known', async () => {
    const { cp, all, silent } = await world('mch_1');
    const { lock } = new Browser(cp);
    silent.add('mch_1');
    const done = vi.fn();
    const taken = lock.taken('mch_1').then(done);
    await quiet();
    expect(done).not.toHaveBeenCalled();
    silent.clear();
    await hear(lock, all);
    await taken;
    expect(done).toHaveBeenCalledOnce();
  });

  it('waits while it is silent, whatever it had before', async () => {
    const { b, all, silent } = await locked('mch_1');
    silent.add('mch_1');
    const done = vi.fn();
    const taken = b.lock.taken('mch_1').then(done);
    await quiet();
    expect(done).not.toHaveBeenCalled();
    silent.clear();
    await hear(b.lock, all);
    await taken;
    expect(done).toHaveBeenCalledOnce();
  });
});

describe('a page lists', () => {
  it('each machine that answered, with a list or not, and none for being on the list', async () => {
    const { cp, all } = await world('mch_1');
    const { lock } = new Browser(cp);
    lock.online(all);
    await quiet();
    expect([...lock.view.machines.keys()]).toEqual([]);
    const other = new Browser(cp).lock;
    await hear(other, all);
    expect(row(other, 'mch_1')?.stands).toBe('unlocked');
  });

  it('two machines on one other branch as one side of the split', async () => {
    const { b, cp, all, phone, silent } = await locked('mch_1', 'mch_2', 'mch_3');
    const c = new Browser(cp);
    await hear(c.lock, all);
    expect(await c.lock.unlock(phone)).toBe('done');
    expect(await c.lock.change({ signOut: true }, phone, listed('mch_2', 'mch_3'))).toBe('done');
    b.here();
    silent.add('mch_2').add('mch_3');
    expect(await b.lock.change({ signOut: true }, phone, listed('mch_1'))).toBe('done');
    silent.clear();
    await hear(b.lock, all);
    await vi.waitFor(() => expect(row(b.lock, 'mch_3')?.split).toBe(true));
    const [one, two, three] = ['mch_1', 'mch_2', 'mch_3'].map((id) => row(b.lock, id)?.branch?.id);
    expect(one).toBeUndefined();
    expect(two).toBeDefined();
    expect(three).toBe(two);
  });
});

describe('by itself a page', () => {
  it('goes to no machine with what it lacks while another key answers for it', async () => {
    const { b, all, phone, silent, planted } = await locked('mch_1', 'mch_2');
    silent.add('mch_2');
    expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
    b.lock.online(all);
    await quiet();
    expect(b.lock.view.awaits).toBe(true);
    await planted('mch_2');
    silent.clear();
    await hear(b.lock, all);
    expect(row(b.lock, 'mch_2')).toMatchObject({ stands: 'changed', behind: true });
    expect(b.lock.view.awaits).toBe(false);
  });

  it('asks a machine at once that is back while a person may press Unlock and none has answered', async () => {
    const { b, all, silent } = await locked('mch_1');
    now += 31 * DAY;
    silent.add('mch_1');
    const lock = b.page();
    lock.online(all);
    await quiet();
    expect(lock.view).toMatchObject({ state: 'locked', checked: false });
    lock.online([]);
    silent.clear();
    lock.online(all);
    await vi.waitFor(() => expect(lock.view.checked).toBe(true));
  });

  it('asks again for a gap in what a machine was handed, and is stuck by any other word', async () => {
    const { b, all, phone, silent, at } = await locked('mch_1', 'mch_2');
    silent.add('mch_2');
    expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
    silent.clear();
    at('mch_2').take = async () => 'gap';
    await hear(b.lock, all);
    await quiet();
    expect(row(b.lock, 'mch_2')).toMatchObject({ behind: true, stuck: false });
    at('mch_2').take = async () => 'refused';
    await hear(b.lock, all);
    await quiet();
    expect(row(b.lock, 'mch_2')).toMatchObject({ behind: true, stuck: true });
  });

  it('asks a machine again that only another key answered for', async () => {
    const { b, all, asked, planted } = await locked('mch_1');
    await planted('mch_1');
    await hear(b.lock, all);
    expect(row(b.lock, 'mch_1')?.stands).toBe('changed');
    b.lock.online(all);
    await quiet();
    const before = asked('mch_1');
    now += 31;
    b.lock.online(all);
    await quiet();
    expect(asked('mch_1')).toBe(before + 1);
  });

  it('asks none for news that took other Changes: none of its own can be taken here', async () => {
    const { b, cp, all, phone, silent, asked } = await locked('mch_1', 'mch_2');
    const c = new Browser(cp);
    await hear(c.lock, all);
    expect(await c.lock.unlock(phone)).toBe('done');
    expect(await c.lock.change({ signOut: true }, phone, listed('mch_2'))).toBe('done');
    b.here();
    silent.add('mch_2');
    expect(await b.lock.change({ signOut: true }, phone, listed('mch_1'))).toBe('done');
    silent.clear();
    await hear(b.lock, all);
    await vi.waitFor(() => expect(row(b.lock, 'mch_2')?.split).toBe(true));
    b.lock.online(all);
    await quiet();
    now += 2 * 60 * 60;
    const before = [asked('mch_1'), asked('mch_2')];
    b.lock.online(all);
    await quiet();
    expect([asked('mch_1'), asked('mch_2')]).toEqual([there(before[0]) + 1, before[1]]);
  });

  it('brings the lock to a machine added with it whose hand-over failed, once that is there', async () => {
    const { b, cp, all, asked } = await locked('mch_1');
    const added = await LockedMachine.make('mch_2');
    const at = there(b.lock.forNew());
    await added.join(at.id, at.head);
    cp.machines.set('mch_2', added);
    const both = [...all, ...listed('mch_2')];
    await b.lock.added('mch_2', added.machineKey, 1);
    cp.drop = handed;
    b.lock.online(both);
    await vi.waitFor(() => expect(row(b.lock, 'mch_2')?.behind).toBe(true));
    await quiet();
    expect(added.state).toBe('joining');
    expect(b.lock.view.awaits).toBe(true);
    // Not at once: it was asked a moment ago.
    const before = asked('mch_2');
    b.lock.online(both);
    await quiet();
    expect(asked('mch_2')).toBe(before);
    cp.drop = () => false;
    now += 31;
    b.lock.online(both);
    await quiet();
    expect(added.state).toBe('on');
    expect(row(b.lock, 'mch_2')).toMatchObject({ stands: 'locked', behind: false });
    expect(b.lock.view.awaits).toBe(false);
  });

  it('and lets it go where Lock was turned off meanwhile', async () => {
    const { b, cp, all, phone } = await locked('mch_1');
    const added = await LockedMachine.make('mch_2');
    const at = there(b.lock.forNew());
    await added.join(at.id, at.head);
    cp.machines.set('mch_2', added);
    const both = [...all, ...listed('mch_2')];
    await b.lock.added('mch_2', added.machineKey, 1);
    cp.drop = handed;
    b.lock.online(both);
    await vi.waitFor(() => expect(row(b.lock, 'mch_2')?.behind).toBe(true));
    await quiet();
    cp.drop = () => false;
    b.lock.online(all);
    expect(await b.lock.change({ off: true }, phone, all)).toBe('done');
    expect(added.state).toBe('joining');
    now += 31;
    b.lock.online(both);
    await quiet();
    // Until then it lets nobody in.
    expect(added.state).toBe('off');
    expect(row(b.lock, 'mch_2')?.stands).toBe('unlocked');
  });

  it.each(['unreadable', 'unwritable', 'another lock'] as const)(
    'waits for none that can take nothing from here: %s',
    async (state) => {
      const { b, cp, all, at, asked } = await locked('mch_1', 'mch_2');
      if (state === 'another lock') await anotherLock(cp, 'mch_2');
      else at('mch_2').state = state;
      b.here();
      await hear(b.lock, all);
      b.lock.online(all);
      await quiet();
      expect(b.lock.view.awaits).toBe(false);
      const before = asked('mch_2');
      now += 31;
      b.lock.online(all);
      await quiet();
      expect(asked('mch_2')).toBe(before);
    },
  );

  it('hands a machine nothing more once another key answers in its place', async () => {
    const { b, cp, all, phone, silent, at } = await locked('mch_1', 'mch_2');
    silent.add('mch_2');
    expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
    silent.clear();
    const own = at('mch_2');
    const liar = await LockedMachine.make('mch_2');
    let given = 0;
    const says = (n: number): LockReport => ({
      ...own.report(0),
      key: b64(liar.lockKey),
      // Each time another state, for as long as it is asked.
      head: b64(new Uint8Array(32).fill(n)),
    });
    liar.answer = (request) => {
      if (request.length > 69) given++;
      return liar.seal(request, given > 5 ? { ...says(0), refused: 'refused' } : says(given));
    };
    const { relay } = cp;
    cp.relay = (m, q) => {
      if (q.machine_id === 'mch_2') cp.machines.set('mch_2', liar);
      return relay(m, q);
    };
    await hear(b.lock, all);
    await quiet();
    expect(row(b.lock, 'mch_2')?.stands).toBe('changed');
    expect(given).toBeLessThanOrEqual(1);
  });

  it('waits for no machine that it does not know and that is too old, while a person may press Unlock', async () => {
    const { b, cp } = await locked('mch_1');
    now += 31 * DAY;
    cp.refuse = (q) => (q.machine_id === 'mch_9' ? 'engine_outdated' : null);
    const lock = b.page();
    lock.online(listed('mch_9'));
    await quiet();
    expect(row(lock, 'mch_9')?.stands).toBe('unlocked');
    expect(lock.view).toMatchObject({ state: 'locked', checked: false, awaits: false });
  });

  it('asks a machine for news no second time at once, where only another key answered', async () => {
    const { b, all, asked, planted } = await locked('mch_1');
    await planted('mch_1');
    await hear(b.lock, all);
    b.lock.online(all);
    await quiet();
    now += 2 * 60 * 60;
    const before = asked('mch_1');
    b.lock.online(all);
    await quiet();
    expect(asked('mch_1')).toBe(before + 1);
    b.lock.online(all);
    await quiet();
    expect(asked('mch_1')).toBe(before + 1);
  });
});

describe('a machine that is handed what it lacks in several parts', () => {
  /** One that lacks all of them, or is only behind. during: what goes on as it takes the first part. */
  async function handing(is: 'off' | 'behind', during: (x: Handing) => unknown) {
    const w = await locked('mch_1', 'mch_2');
    const { b, cp, all, phone, silent } = w;
    // As large as one may be, so that a few fill a part.
    phone.more = 'x'.repeat(3500);
    silent.add('mch_2');
    for (let i = 0; i < 11; i++) {
      now += 60;
      expect(await b.lock.change({ signOut: true }, phone, all)).toBe('done');
    }
    now += 60;
    silent.clear();
    if (is === 'off') await b.lock.forget('mch_2');
    const m = is === 'off' ? await LockedMachine.make('mch_2') : w.at('mch_2');
    cp.machines.set('mch_2', m);
    const [parts, starts] = [vi.spyOn(m, 'take'), vi.spyOn(m, 'start')];
    const x = { ...w, m, parts, starts };
    const take = m.take.bind(m);
    m.take = async (t) => {
      m.take = take;
      const refused = await take(t);
      await during(x);
      return refused;
    };
    return { ...x, end: await stop(b.lock.lockMachine('mch_2')) };
  }
  interface Handing extends Awaited<ReturnType<typeof locked>> {
    m: LockedMachine;
  }
  const both = ['off', 'behind'] as const;

  it.each(both)(
    'has them all, and Lock is on (%s)',
    async (is) => {
      const { b, m, parts, end } = await handing(is, () => {});
      expect(end).toBe('none');
      expect(parts.mock.calls.length).toBeGreaterThan(2);
      expect(m.report(0).head).toBe(b64(there(b.lock.forNew()).head));
    },
    60_000,
  );

  it.each(both)(
    'is given no more once it is revoked, and the control plane asks it nothing (%s)',
    async (is) => {
      const { m, parts, starts, end } = await handing(is, ({ silent }) => silent.add('mch_2'));
      expect(end).toBe('silent');
      expect(parts).toHaveBeenCalledTimes(1);
      expect(starts).not.toHaveBeenCalled();
      expect(m.state).toBe(is === 'off' ? 'off' : 'on');
    },
    60_000,
  );

  it.each(both)(
    'is given no more by a page that was closed, as at a sign-out (%s)',
    async (is) => {
      const { cp, parts, starts, end } = await handing(is, ({ b }) => b.lock.close());
      const asked = cp.requests.length;
      await quiet();
      expect(end).not.toBe('none');
      expect(parts).toHaveBeenCalledTimes(1);
      expect(starts).not.toHaveBeenCalled();
      expect(cp.requests).toHaveLength(asked);
    },
    60_000,
  );

  describe.each([
    ['it left the list', ({ b }: Handing) => b.lock.online(listed('mch_1'))],
    ['it was forgotten', ({ b }: Handing) => b.lock.forget('mch_2')],
    ['the person signed out in another tab', ({ b }: Handing) => forgetPasses(b.store)],
  ])('known accident A10: though %s meanwhile', (_, during) => {
    it.each(both)(
      'is given all of it (%s)',
      async (is) => {
        const { b, m, end } = await handing(is, during);
        expect([end, m.state, m.report(0).head === b64(there(b.lock.forNew()).head)]).toEqual([
          'none',
          'on',
          true,
        ]);
        expect(row(b.lock, 'mch_2')).toBeDefined();
      },
      60_000,
    );
  });
});

describe('a Change', () => {
  it('that adds a passkey is noted for a machine before that is given the first byte of it', async () => {
    const { b, cp, all, phone } = await locked('mch_1');
    const passkey = await another(b.lock);
    await b.lock.made(passkey.credentialId, true);
    expect(await b.lock.change({ add: passkey, name: '' }, phone, all)).toBe('done');
    const added = await LockedMachine.make('mch_2');
    const at = there(b.lock.forNew());
    await added.join(at.id, at.head);
    cp.machines.set('mch_2', added);
    await b.lock.added('mch_2', added.machineKey, 1);
    const noted: unknown[] = [];
    const take = added.take.bind(added);
    added.take = (t) => {
      noted.push(madeFor('u_1', b64(passkey.credentialId))?.machines);
      return take(t);
    };
    expect(await stop(b.lock.heed('mch_2', 'pass_required'))).toBe('none');
    expect(added.state).toBe('on');
    expect(noted[0]).toContainEqual(expect.stringContaining('mch_2'));
  });

  it('is not held up before the touch by a machine that was silent a moment ago', async () => {
    const { b, all, phone, silent, asked } = await locked('mch_1', 'mch_2');
    silent.add('mch_2');
    await hear(b.lock, all);
    const before = [asked('mch_1'), asked('mch_2')];
    let during: number[] = [];
    const touch: FakeAuthenticator['touch'] = (o) => {
      during = [asked('mch_1'), asked('mch_2')];
      return phone.touch(o);
    };
    expect(await b.lock.change({ signOut: true }, { touch }, all)).toBe('done');
    expect(during).toEqual([there(before[0]) + 1, before[1]]);
  });

  it('that removes a passkey names a machine whose other history cannot be read: it may still take it', async () => {
    const { b, all, phone, at, planted } = await locked('mch_1', 'mch_2');
    const passkey = await another(b.lock);
    expect(await b.lock.change({ add: passkey, name: '' }, phone, all)).toBe('done');
    expect(await b.lock.change({ remove: passkey.credentialId }, phone, all)).toBe('done');
    await vi.waitFor(() => expect(has(b.lock, passkey)).toBeUndefined());
    const two = at('mch_2');
    const whole = two.report.bind(two);
    two.report = (from) => {
      const { genesis, ...r } = whole(from);
      expect(genesis === undefined).toBe(from > 0);
      return { ...r, changes: [], head: b64(new Uint8Array(32).fill(9)) };
    };
    await hear(b.lock, all);
    expect(row(b.lock, 'mch_2')).toMatchObject({ split: false, unread: true });
    expect(has(b.lock, passkey)).toMatchObject({ state: 'removed', acceptedBy: ['mch_2'] });
    // Nor is that hidden by another key that answers in its place.
    await planted('mch_2');
    await hear(b.lock, all);
    expect(row(b.lock, 'mch_2')?.stands).toBe('changed');
    expect(has(b.lock, passkey)).toMatchObject({ state: 'removed', acceptedBy: ['mch_2'] });
  });

  it('is not shown as taken by a machine that another key answers for', async () => {
    const { b, all, phone, planted } = await locked('mch_1', 'mch_2');
    const passkey = await another(b.lock);
    expect(await b.lock.change({ add: passkey, name: '' }, phone, all)).toBe('done');
    await hear(b.lock, all);
    expect(has(b.lock, passkey)?.acceptedBy).toHaveLength(2);
    await planted('mch_2');
    await hear(b.lock, all);
    expect(has(b.lock, passkey)?.acceptedBy).toEqual(['mch_1']);
  });

  it('that removes a passkey names no machine that was off before another tab made the lock', async () => {
    const { cp, all, silent } = await world('mch_1', 'mch_2');
    const b = new Browser(cp);
    b.lock.online(all);
    await hear(b.lock, all);
    silent.add('mch_2');
    const tab = b.page();
    const phone = new FakeAuthenticator();
    const one = listed('mch_1');
    expect(await tab.turnOn(phone, 'Lem', one, go)).toHaveProperty('locked', ['mch_1']);
    const passkey = await another(tab);
    expect(await tab.change({ add: passkey, name: '' }, phone, one)).toBe('done');
    expect(await tab.change({ remove: passkey.credentialId }, phone, one)).toBe('done');
    await quiet();
    b.store.wrote();
    await quiet();
    expect(b.lock.view.state).toBe('open');
    expect(has(b.lock, passkey)).toBeUndefined();
  });

  it('that removes a passkey names a machine that was added since and that only another key answered for', async () => {
    const { b, all, phone, planted } = await locked('mch_1');
    const passkey = await another(b.lock);
    expect(await b.lock.change({ add: passkey, name: '' }, phone, all)).toBe('done');
    expect(await b.lock.change({ remove: passkey.credentialId }, phone, all)).toBe('done');
    await vi.waitFor(() => expect(has(b.lock, passkey)).toBeUndefined());
    await b.lock.added('mch_2', (await LockedMachine.make('mch_2')).machineKey, 1);
    expect(has(b.lock, passkey)?.acceptedBy).toEqual(['mch_2']);
    await planted('mch_2');
    await hear(b.lock, listed('mch_1', 'mch_2'));
    expect(row(b.lock, 'mch_2')?.stands).toBe('changed');
    expect(has(b.lock, passkey)?.acceptedBy).toEqual(['mch_2']);
  });

  it('that adds a passkey is noted for a machine of the list that was never heard, before anything is signed', async () => {
    const { b, all, silent } = await locked('mch_1');
    silent.add('mch_2');
    b.lock.online([...all, ...listed('mch_2')]);
    await quiet();
    const passkey = await another(b.lock);
    await b.lock.made(passkey.credentialId, true);
    expect(madeFor('u_1', b64(passkey.credentialId))?.machines).toEqual(['mch_1', 'mch_2']);
  });
});
