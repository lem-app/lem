// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

/** Passkeys made here that no lock took. A password manager that is told of one may delete it for good, on
 * all of the person's devices, so most of these are about when it must not be told. */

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
  WebLocks,
} from '@/test-lock';
import { ASK_MS } from './ask';
import type { LockKeeper } from './core';
import type { Outcome } from './keeper';
import { allMade, noteMade } from './made';
import { createdPasskey } from './passkey';
import type { Passkey } from './statements';

const NOW = 1_800_000_000;
const clock = () => NOW;
const listed = (...ids: string[]) =>
  ids.map((machine_id) => ({ machine_id, online: true, status: 'active' }) as unknown as MachineSummary);
const ALL = listed('mch_1', 'mch_2');
const handed = (q: { request: string }) => q.request.length > 92;
const b64 = encodeBase64Url;

let gone: string[];
let storage: Storage;
let store: MemoryLockStore;
let cp: FakeControlPlane;
let phone: FakeAuthenticator;

beforeEach(async () => {
  gone = [];
  storage = memoryStorage();
  store = new MemoryLockStore();
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('navigator', { locks: new WebLocks() });
  cp = new FakeControlPlane([await LockedMachine.make('mch_1'), await LockedMachine.make('mch_2')], clock);
  phone = new FakeAuthenticator();
});

// A machine whose answer is held back is given up soon.
const timers = {
  set: (fn: () => void, ms: number) => (ms === ASK_MS ? setTimeout(fn, 200) : null),
  clear: (t: unknown) => clearTimeout(t as ReturnType<typeof setTimeout>),
} as never;
const page = (own = store): LockKeeper =>
  lockPage(cp, { store: own, clock, timers, gone: (id) => void gone.push(b64(id)) });

// Everything a page does by itself once a machine has answered.
const settled = () => new Promise((r) => setTimeout(r, 30));
async function visit(machines = ALL): Promise<LockKeeper> {
  const lock = page();
  lock.online(ALL);
  await lock.look(machines);
  await settled();
  return lock;
}

const go = (again: () => void) => again();

/** What this browser has on its disk now, for a computer that loses power later: gives it back. */
async function disk(): Promise<() => Promise<void>> {
  const [chain, machines] = [await store.chain('u_1'), await store.machines('u_1')];
  const flags = Object.keys(storage).map((k) => [k, storage.getItem(k) ?? ''] as const);
  return async () => {
    store = new MemoryLockStore();
    if (chain !== null) await store.keepChain(chain);
    for (const m of machines) await store.keepMachine(m);
    for (const k of Object.keys(storage)) storage.removeItem(k);
    for (const [k, v] of flags) storage.setItem(k, v);
  };
}

async function lockOn(): Promise<void> {
  const first = page();
  expect(await first.turnOn(phone, 'Lem', ALL, go)).toHaveProperty('locked');
  first.leaveNew();
  first.close();
}

/** Another browser of the person's, with a Change of its own. */
async function elsewhere(machines: readonly MachineSummary[]): Promise<Outcome> {
  vi.stubGlobal('localStorage', memoryStorage());
  const lock = page(new MemoryLockStore());
  await lock.look(machines);
  expect(await lock.unlock(phone)).toBe('done');
  const out = await lock.change({ signOut: true }, phone, machines);
  lock.close();
  vi.stubGlobal('localStorage', storage);
  return out;
}

describe('made to be added', () => {
  beforeEach(lockOn);

  /** A page that has heard the machines, and made a passkey. */
  async function made(): Promise<{ lock: LockKeeper; passkey: Passkey; id: string }> {
    const lock = page();
    expect(await lock.look(ALL)).toBe('locked');
    const passkey = createdPasskey(await new FakeAuthenticator().create(lock.newPasskey('Lem', true)), NOW);
    await lock.made(passkey.credentialId, true);
    return { lock, passkey, id: b64(passkey.credentialId) };
  }

  describe('and nothing was signed for it', () => {
    it('is called unknown as soon as the person leaves it, once', async () => {
      const { lock, passkey, id } = await made();
      expect(lock.leave(passkey.credentialId)).toBe(true);
      expect(gone).toEqual([id]);
      expect(allMade('u_1')).toEqual([]);
      await visit();
      expect(gone).toEqual([id]);
    });

    it('is called unknown on the next visit where the page ended first, once the machines have answered', async () => {
      const { lock, id } = await made();
      lock.close();
      const next = page();
      await vi.waitFor(() => expect(next.view.kept).toBe('known'));
      await settled();
      expect(gone).toEqual([]);
      next.online(ALL);
      await next.look(ALL);
      await vi.waitFor(() => expect(gone).toEqual([id]));
    });

    it('is called unknown where a machine answers before the browser let go of what the page looked at last', async () => {
      const { lock, id } = await made();
      lock.close();
      const { locks } = navigator;
      let [held, answered] = [() => {}, () => {}];
      const looked = new Promise<void>((r) => (held = r));
      const second = new Promise<void>((r) => (answered = r));
      vi.stubGlobal('navigator', {
        locks: {
          request: (name: string, o: LockOptions, run: (l: Lock | null) => Promise<unknown>) =>
            locks.request(name, o, async (l) => {
              await run(l);
              held();
              await second;
              await settled();
            }),
        },
      });
      cp.relay = async (m, q) => {
        if (q.machine_id === 'mch_2') await looked;
        return [m];
      };
      const next = page();
      next.online(ALL);
      await next.look(ALL);
      await vi.waitFor(() => expect(next.view.machines.get('mch_2')?.stands).toBe('locked'));
      expect(gone).toEqual([]);
      answered();
      await vi.waitFor(() => expect(gone).toEqual([id]));
    });

    it('is so again after a touch that was closed', async () => {
      const { lock, passkey, id } = await made();
      phone.refuse = true;
      expect(await lock.change({ add: passkey }, phone, ALL)).toBe('declined');
      expect(lock.leave(passkey.credentialId)).toBe(true);
      expect(gone).toEqual([id]);
    });

    it('is left alone while another page has it on its way, which can then add it', async () => {
      const { lock, passkey } = await made();
      await visit();
      expect(gone).toEqual([]);
      expect(await lock.change({ add: passkey }, phone, ALL)).toBe('done');
      lock.leave(passkey.credentialId);
      await visit();
      expect(gone).toEqual([]);
      expect(allMade('u_1')).toEqual([]);
    });

    it('is left alone where the browser cannot tell whether another page has it', async () => {
      vi.stubGlobal('navigator', {});
      const { lock } = await made();
      lock.close();
      await visit();
      expect(gone).toEqual([]);
    });

    it('is not signed for once another page has called it unknown', async () => {
      const { lock, passkey, id } = await made();
      storage.removeItem(`lem.lock-made.v1:u_1 ${id}`);
      const before = phone.touches;
      expect(await lock.change({ add: passkey }, phone, ALL)).toBe('lost');
      expect(phone.touches).toBe(before);
    });
  });

  describe('and is in the lock', () => {
    it('is never called unknown, whatever is noted of it', async () => {
      const { lock, passkey, id } = await made();
      const lockId = lock.forNew()?.id ?? new Uint8Array();
      expect(await lock.change({ add: passkey }, phone, ALL)).toBe('done');
      expect(lock.leave(passkey.credentialId)).toBe(false);
      lock.close();
      noteMade('u_1', id, b64(lockId));
      await visit();
      expect(gone).toEqual([]);
      expect(allMade('u_1')).toEqual([]);
    });

    it('nor where a device gave it out for a new one', async () => {
      const lock = page();
      await lock.look(ALL);
      await lock.made(phone.credentialId, true);
      lock.leave(phone.credentialId);
      expect(gone).toEqual([]);
    });
  });

  describe('and was signed for', () => {
    it('is not called unknown while the Change is on its way', async () => {
      const { lock, passkey } = await made();
      cp.drop = handed;
      expect(await lock.change({ add: passkey }, phone, ALL)).toBe('done');
      expect(lock.view.pending).toBe('add');
      expect(lock.leave(passkey.credentialId)).toBe(false);
      await settled();
      lock.close();
      await visit();
      expect(gone).toEqual([]);
    });

    it('nor by a page that has yet to hear of that Change', async () => {
      const behind = await visit();
      const { lock, passkey } = await made();
      cp.drop = handed;
      expect(await lock.change({ add: passkey }, phone, ALL)).toBe('done');
      lock.leave(passkey.credentialId);
      expect(behind.view.pending).toBeNull();
      await behind.look(ALL);
      await settled();
      expect(gone).toEqual([]);
    });

    it('nor once another Change won, while one machine may have taken this one', async () => {
      const { lock, passkey } = await made();
      // Machine 2 takes it, and its answer is held back.
      cp.relay = (m, q) => (handed(q) ? [] : [m]);
      cp.drop = (q) => handed(q) && q.machine_id === 'mch_1';
      expect(await lock.change({ add: passkey }, phone, listed('mch_2'))).toBe('done');
      cp.relay = (m) => [m];
      expect(cp.machines.get('mch_2')?.chain?.state.passkeys).toHaveLength(2);
      cp.drop = () => false;
      expect(await elsewhere(listed('mch_1'))).toBe('done');
      await lock.look(listed('mch_1'));
      await vi.waitFor(() => expect(lock.view.lost).toBe('add'));
      lock.leave(passkey.credentialId);
      await settled();
      await lock.look(listed('mch_1'));
      await settled();
      expect(gone).toEqual([]);
      await lock.look(ALL);
      await settled();
      expect(gone).toEqual([]);
    });

    it('is, once another Change won and every machine has signed for that', async () => {
      const { lock, passkey, id } = await made();
      cp.drop = handed;
      expect(await lock.change({ add: passkey }, phone, ALL)).toBe('done');
      lock.leave(passkey.credentialId);
      lock.close();
      cp.drop = () => false;
      expect(await elsewhere(ALL)).toBe('done');
      expect(gone).toEqual([]);
      cp.drop = (q) => q.machine_id === 'mch_2';
      await visit();
      expect(gone).toEqual([]);
      cp.drop = () => false;
      await visit();
      expect(gone).toEqual([id]);
      expect(allMade('u_1')).toEqual([]);
    });
  });

  it('is never called unknown where a computer that lost power forgot that it signed, while a machine that is silent may have it', async () => {
    const before = await disk();
    const { lock, passkey, id } = await made();
    const lockId = lock.forNew()?.id ?? new Uint8Array();
    cp.drop = (q) => handed(q) && q.machine_id === 'mch_2';
    expect(await lock.change({ add: passkey }, phone, listed('mch_1'))).toBe('done');
    lock.close();
    cp.drop = (q) => q.machine_id === 'mch_1';
    await before();
    noteMade('u_1', id, b64(lockId));
    await visit();
    expect(gone).toEqual([]);
  });

  it('is left alone while another account has a lock: some systems delete that one’s passkey', async () => {
    const { lock, passkey } = await made();
    storage.setItem('lem.lock.v1:u_2', 'on');
    expect(lock.leave(passkey.credentialId)).toBe(true);
    lock.close();
    await visit();
    expect(gone).toEqual([]);
  });
});

/** Lock turned on as far as the first touch, and the second closed. */
async function begun(device = phone): Promise<LockKeeper> {
  const lock = page();
  lock.online(ALL);
  await lock.look(ALL);
  const out = await lock.turnOn(device, 'Lem', ALL, (again) => {
    device.refuse = true;
    again();
  });
  expect(out).toBe('declined');
  return lock;
}

describe('made to turn Lock on', () => {
  const id = () => b64(phone.credentialId);

  it('is kept for another try, and called unknown when the person leaves it', async () => {
    const lock = await begun();
    expect(gone).toEqual([]);
    const { created } = phone;
    phone.refuse = true;
    expect(await lock.turnOn(phone, 'Lem', ALL, go)).toBe('declined');
    expect(phone.created).toBe(created);
    lock.leaveNew();
    expect(gone).toEqual([id()]);
    expect(allMade('u_1')).toEqual([]);
  });

  it('is called unknown on a later visit where the page ended first, once every machine has said that it is off', async () => {
    (await begun()).close();
    cp.drop = (q) => q.machine_id === 'mch_2';
    await visit();
    expect(gone).toEqual([]);
    cp.drop = () => false;
    await visit();
    expect(gone).toEqual([id()]);
  });

  it('is never called unknown once Lock is on with it', async () => {
    const lock = page();
    expect(await lock.turnOn(phone, 'Lem', ALL, go)).toHaveProperty('locked');
    lock.leaveNew();
    lock.close();
    await visit();
    expect(gone).toEqual([]);
    expect(allMade('u_1')).toEqual([]);
  });

  // A computer that lost power: the machines have the lock, and this browser forgot that it signed.
  it('nor where the browser forgot the lock and a machine has it', async () => {
    const lock = page();
    expect(await lock.turnOn(phone, 'Lem', listed('mch_1'), go)).toHaveProperty('locked');
    const note = b64(lock.forNew()?.id ?? new Uint8Array());
    lock.close();
    for (const k of Object.keys(storage)) storage.removeItem(k);
    store = new MemoryLockStore();
    noteMade('u_1', id(), note);
    await visit();
    expect(gone).toEqual([]);
    cp.drop = (q) => q.machine_id === 'mch_1';
    await visit();
    expect(gone).toEqual([]);
  });

  it('nor where it forgot this lock, remembers that an earlier one was turned off, and the machine that has it is silent', async () => {
    const old = new FakeAuthenticator();
    const earlier = page();
    expect(await earlier.turnOn(old, 'Lem', ALL, go)).toHaveProperty('locked');
    earlier.leaveNew();
    expect(await earlier.change({ off: true }, old, ALL)).toBe('done');
    earlier.close();
    const before = await disk();
    const lock = page();
    expect(await lock.turnOn(phone, 'Lem', listed('mch_1'), go)).toHaveProperty('locked');
    const note = b64(lock.forNew()?.id ?? new Uint8Array());
    lock.close();
    cp.drop = (q) => q.machine_id === 'mch_1';
    await before();
    noteMade('u_1', id(), note);
    await visit();
    expect(gone).toEqual([]);
  });

  it('is left alone where another page turned Lock on: some systems delete that lock’s passkey', async () => {
    const lock = page();
    const good = new FakeAuthenticator();
    const out = await lock.turnOn(phone, 'Lem', ALL, (again) => {
      void page()
        .turnOn(good, 'Lem', ALL, go)
        .then(() => again());
    });
    expect(out).toBe('locked');
    lock.leaveNew();
    lock.close();
    await visit();
    expect(gone).toEqual([]);
  });

  it('is not signed for once another page has called it unknown', async () => {
    const lock = await begun();
    storage.removeItem(`lem.lock-made.v1:u_1 ${id()}`);
    const { touches } = phone;
    expect(await lock.turnOn(phone, 'Lem', ALL, go)).toBe('lost');
    expect(phone.touches).toBe(touches);
  });
});

describe('while another lock may be on', () => {
  async function lockOnElsewhere(): Promise<void> {
    vi.stubGlobal('localStorage', memoryStorage());
    const lock = page(new MemoryLockStore());
    expect(await lock.turnOn(new FakeAuthenticator(), 'Lem', ALL, go)).toHaveProperty('locked');
    lock.close();
    vi.stubGlobal('localStorage', storage);
  }

  it('one that was made for an earlier lock is left alone', async () => {
    await lockOn();
    noteMade('u_1', b64(new Uint8Array(20).fill(7)), b64(new Uint8Array(32).fill(9)));
    await visit();
    expect(gone).toEqual([]);
  });

  it('one is left alone where a machine shows the lock of another browser', async () => {
    const lock = await begun(new FakeAuthenticator());
    await lockOnElsewhere();
    await lock.look(ALL);
    lock.leaveNew();
    expect(gone).toEqual([]);
  });

  it('and where the lock that was kept here is over', async () => {
    const first = page();
    await first.turnOn(phone, 'Lem', ALL, go);
    first.leaveNew();
    expect(await first.change({ off: true }, phone, ALL)).toBe('done');
    first.close();
    const device = new FakeAuthenticator();
    const lock = await begun(device);
    await lockOnElsewhere();
    await lock.look(ALL);
    lock.leaveNew();
    expect(gone).not.toContain(b64(device.credentialId));
  });

  it('and where one was given up while it was on, which a machine out of reach may have', async () => {
    await lockOn();
    const kept = await store.chain('u_1');
    if (kept === null) throw new Error('no chain');
    store.ended = async () => [kept];
    store.chain = async () => null;
    storage.setItem('lem.lock.v1:u_1', 'over');
    for (const m of cp.machines.values()) m.unlock();
    const lock = await begun(new FakeAuthenticator());
    lock.leaveNew();
    expect(gone).toEqual([]);
  });

  it('and one that a Change on its way puts in, though this page signed nothing for it', async () => {
    await lockOn();
    const lock = await visit();
    const passkey = createdPasskey(await new FakeAuthenticator().create(lock.newPasskey('Lem')), NOW);
    cp.drop = handed;
    expect(await lock.change({ add: passkey }, phone, ALL)).toBe('done');
    lock.close();
    const next = await visit();
    expect(next.view.pending).toBe('add');
    await next.made(passkey.credentialId, true);
    next.leave(passkey.credentialId);
    expect(gone).toEqual([]);
  });
});
