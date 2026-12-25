// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

/** Passkeys made here that no lock took. A password manager that is told of one may delete it for good, on
 * all of the person's devices, so most of these are about when it must not be told. */

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Timers } from '@/api/operations';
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
import { givingUp, holdStill, quiet } from '@/test-still';
import { ASK_MS } from './ask';
import { LockError } from './codec';
import type { LockKeeper } from './core';
import type { Outcome } from './keeper';
import { allMade, madeFor, nameOf, noteMade } from './made';
import { createdPasskey } from './passkey';
import type { Passkey } from './statements';
import { LockStop } from './stop';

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

holdStill();

beforeEach(async () => {
  gone = [];
  storage = memoryStorage();
  store = new MemoryLockStore();
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('navigator', { locks: new WebLocks() });
  cp = new FakeControlPlane([await LockedMachine.make('mch_1'), await LockedMachine.make('mch_2')], clock);
  phone = new FakeAuthenticator();
});

const timers: Timers = givingUp(ASK_MS);
const page = (own = store, waits = timers): LockKeeper =>
  lockPage(cp, { store: own, clock, timers: waits, gone: (id) => void gone.push(b64(id)) });

async function visit(machines = ALL, list = ALL): Promise<LockKeeper> {
  const lock = page();
  lock.online(list);
  await lock.look(machines);
  await quiet();
  return lock;
}

const go = (again: () => void) => again();

/** A note as a page made it, planted again. */
const note = (id: string, lockId: string, machines = ['mch_1', 'mch_2']) =>
  noteMade('u_1', id, { lockId, machines });
const NOTE = (id: string) => `lem.lock-made.v1:u_1 ${id}`;

/** Another browser of the person's turns Lock on, with a passkey of its own. */
async function onElsewhere(d = new FakeAuthenticator()): Promise<FakeAuthenticator> {
  vi.stubGlobal('localStorage', memoryStorage());
  const lock = page(new MemoryLockStore());
  expect(await lock.turnOn(d, 'Lem', ALL, go)).toHaveProperty('locked');
  lock.close();
  vi.stubGlobal('localStorage', storage);
  return d;
}

/** This browser had a lock, and turned it off. */
async function onAndOff(d = new FakeAuthenticator()): Promise<FakeAuthenticator> {
  const lock = page();
  expect(await lock.turnOn(d, 'Lem', ALL, go)).toHaveProperty('locked');
  lock.leaveNew();
  expect(await lock.change({ off: true }, d, ALL)).toBe('done');
  lock.close();
  return d;
}

/** The database is lost, with the flags beside it or without; a note is left. */
function lostDatabase(id: string, { flags = false } = {}): void {
  const kept = storage.getItem(NOTE(id));
  store = new MemoryLockStore();
  if (flags) for (const k of Object.keys(storage)) storage.removeItem(k);
  if (kept !== null) storage.setItem(NOTE(id), kept);
}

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
    lock.online(ALL);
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
      await quiet();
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
              await quiet();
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
      expect(await lock.change({ add: passkey, name: '' }, phone, ALL)).toBe('declined');
      expect(lock.leave(passkey.credentialId)).toBe(true);
      expect(gone).toEqual([id]);
    });

    it('is left alone while another page has it on its way, which can then add it', async () => {
      const { lock, passkey } = await made();
      await visit();
      expect(gone).toEqual([]);
      expect(await lock.change({ add: passkey, name: '' }, phone, ALL)).toBe('done');
      lock.leave(passkey.credentialId);
      await visit();
      expect(gone).toEqual([]);
      await vi.waitFor(() => expect(allMade('u_1')).toEqual([]));
    });

    it('is left alone where the browser cannot tell whether another page has it', async () => {
      vi.stubGlobal('navigator', {});
      const { lock } = await made();
      lock.close();
      await visit();
      expect(gone).toEqual([]);
    });

    it('is not noted by a page that ended as it was made, which holds up no other', async () => {
      const { lock, id } = await made();
      lock.close();
      const next = page();
      expect(await next.look(ALL)).toBe('locked');
      const late = createdPasskey(await new FakeAuthenticator().create(next.newPasskey('Lem', true)), NOW);
      const making = next.made(late.credentialId, true);
      next.close();
      await expect(making).rejects.toMatchObject({ what: 'storage' });
      await quiet();
      expect(allMade('u_1')).toEqual([id]);
      await visit();
      expect(gone).toEqual([id]);
    });

    it('is not signed for once another page has called it unknown', async () => {
      const { lock, passkey, id } = await made();
      storage.removeItem(NOTE(id));
      const before = phone.touches;
      expect(await lock.change({ add: passkey, name: '' }, phone, ALL)).toBe('lost');
      expect(phone.touches).toBe(before);
    });
  });

  describe('and is in the lock', () => {
    it('is never called unknown, whatever is noted of it', async () => {
      const { lock, passkey, id } = await made();
      const lockId = lock.forNew()?.id ?? new Uint8Array();
      expect(await lock.change({ add: passkey, name: '' }, phone, ALL)).toBe('done');
      expect(lock.leave(passkey.credentialId)).toBe(false);
      lock.close();
      note(id, b64(lockId));
      await visit();
      expect(gone).toEqual([]);
      await vi.waitFor(() => expect(allMade('u_1')).toEqual([]));
    });

    it('nor where a device gave it out for a new one', async () => {
      const lock = page();
      await lock.look(ALL);
      await lock.made(phone.credentialId, true);
      lock.leave(phone.credentialId);
      expect(gone).toEqual([]);
    });

    it('nor where that one is in a Change on its way', async () => {
      const { lock, passkey } = await made();
      cp.drop = handed;
      expect(await lock.change({ add: passkey, name: '' }, phone, ALL)).toBe('done');
      lock.close();
      const next = await visit();
      expect(next.view.pending).toBe('add');
      await next.made(passkey.credentialId, true);
      next.leave(passkey.credentialId);
      expect(gone).toEqual([]);
    });
  });

  describe('and was signed for', () => {
    it('is not called unknown while the Change is on its way', async () => {
      const { lock, passkey } = await made();
      cp.drop = handed;
      expect(await lock.change({ add: passkey, name: '' }, phone, ALL)).toBe('done');
      expect(lock.view.pending).toBe('add');
      expect(lock.leave(passkey.credentialId)).toBe(false);
      await quiet();
      lock.close();
      await visit();
      expect(gone).toEqual([]);
    });

    it('nor where the Change was kept, and what came after it went wrong', async () => {
      const { lock, passkey } = await made();
      await store.forgetMe();
      store.wrote();
      await quiet();
      cp.drop = handed;
      store.keepMe = () => Promise.reject(new LockError('names-key'));
      expect(await lock.change({ add: passkey, name: '' }, phone, ALL)).toBe('no-names');
      expect(await store.pending('u_1')).not.toBeNull();
      expect(lock.leave(passkey.credentialId)).toBe(false);
    });

    it('nor by a page that has yet to hear of that Change', async () => {
      const behind = await visit();
      const { lock, passkey } = await made();
      cp.drop = handed;
      expect(await lock.change({ add: passkey, name: '' }, phone, ALL)).toBe('done');
      lock.leave(passkey.credentialId);
      expect(behind.view.pending).toBeNull();
      await behind.look(ALL);
      await quiet();
      expect(gone).toEqual([]);
    });

    it('nor once another Change won, while one machine may have taken this one', async () => {
      const { lock, passkey } = await made();
      // Machine 2 takes it, and its answer is held back.
      cp.relay = (m, q) => (handed(q) ? [] : [m]);
      cp.drop = (q) => handed(q) && q.machine_id === 'mch_1';
      expect(await lock.change({ add: passkey, name: '' }, phone, listed('mch_2'))).toBe('done');
      cp.relay = (m) => [m];
      expect(cp.machines.get('mch_2')?.chain?.state.passkeys).toHaveLength(2);
      cp.drop = () => false;
      expect(await elsewhere(listed('mch_1'))).toBe('done');
      await lock.look(listed('mch_1'));
      await vi.waitFor(() => expect(lock.view.lost).toBe('add'));
      lock.leave(passkey.credentialId);
      await quiet();
      await lock.look(listed('mch_1'));
      await quiet();
      expect(gone).toEqual([]);
      await lock.look(ALL);
      await quiet();
      expect(gone).toEqual([]);
    });

    it('nor after one more press that was closed: the first Change may have been taken', async () => {
      const { lock, passkey } = await made();
      cp.relay = (m, q) => (handed(q) ? [] : [m]);
      cp.drop = (q) => handed(q) && q.machine_id === 'mch_1';
      expect(await lock.change({ add: passkey, name: '' }, phone, listed('mch_2'))).toBe('done');
      cp.relay = (m) => [m];
      cp.drop = () => false;
      expect(cp.machines.get('mch_2')?.chain?.state.passkeys).toHaveLength(2);
      expect(await elsewhere(listed('mch_1'))).toBe('done');
      await lock.look(listed('mch_1'));
      await vi.waitFor(() => expect(lock.view.lost).toBe('add'));
      phone.refuse = true;
      expect(await lock.change({ add: passkey, name: '' }, phone, listed('mch_1'))).toBe('declined');
      expect(lock.leave(passkey.credentialId)).toBe(false);
      await quiet();
      expect(gone).toEqual([]);
    });

    it('nor by a page that heard every machine just before the Change', async () => {
      const behind = page(store, { set: () => null, clear: () => {} });
      behind.online(ALL);
      await vi.waitFor(() => expect(behind.view.kept).toBe('known'));
      let pass = () => {};
      const held = new Promise<void>((r) => (pass = r));
      cp.relay = async (m, q) => {
        if (q.machine_id === 'mch_1') await held;
        return [m];
      };
      const looked = behind.look(ALL);
      await quiet();
      cp.relay = (m) => [m];
      const { lock, passkey } = await made();
      expect(await lock.change({ add: passkey, name: '' }, phone, ALL)).toBe('done');
      lock.close();
      pass();
      await looked;
      await quiet();
      expect(gone).toEqual([]);
    });

    it('nor by a page that was closed as it read the disk, and the browser’s data cleared', async () => {
      const { lock, passkey, id } = await made();
      const lockId = b64(lock.forNew()?.id ?? new Uint8Array());
      expect(await lock.change({ add: passkey, name: '' }, phone, ALL)).toBe('done');
      lock.close();
      note(id, lockId, []);
      const next = page();
      next.online([]);
      await vi.waitFor(() => expect(next.view.kept).toBe('known'));
      const { chain } = store;
      store.chain = async (a) => {
        next.close();
        storage.removeItem('lem.lock.v1:u_1');
        return chain(a);
      };
      await next.look(ALL);
      await quiet();
      expect(gone).toEqual([]);
    });

    it('nor while a page that was closed is still writing the Change', async () => {
      const { lock, passkey } = await made();
      const { keepPending } = store;
      let write = () => {};
      const writing = new Promise<void>((begun) => {
        store.keepPending = async (...a) => {
          begun();
          await new Promise<void>((r) => (write = r));
          return keepPending(...a);
        };
      });
      const change = lock.change({ add: passkey, name: '' }, phone, ALL);
      await writing;
      lock.close();
      await visit();
      expect(gone).toEqual([]);
      write();
      await change.catch(() => {});
      await visit();
      expect(gone).toEqual([]);
    });

    /** Machine 1 alone took it, and this browser lost its database but not its note. */
    async function forgotten(machines?: string[]): Promise<void> {
      const { lock, passkey, id } = await made();
      expect(await lock.change({ add: passkey, name: '' }, phone, listed('mch_1'))).toBe('done');
      const lockId = b64(lock.forNew()?.id ?? new Uint8Array());
      lock.close();
      if (machines !== undefined) note(id, lockId, machines);
      expect(storage.getItem(NOTE(id))).not.toBeNull();
      expect(cp.machines.get('mch_1')?.chain?.state.passkeys).toHaveLength(2);
      expect(cp.machines.get('mch_2')?.chain?.state.passkeys).toHaveLength(1);
      lostDatabase(id);
    }

    async function unlocked(list: readonly MachineSummary[] | null): Promise<void> {
      const lock = page();
      if (list !== null) lock.online(list);
      await lock.look(listed('mch_2'));
      expect(await lock.unlock(phone)).toBe('done');
      await lock.look(listed('mch_2'));
      await quiet();
    }

    it('nor where the database was lost and the list leaves out the machine that took it', async () => {
      await forgotten();
      await unlocked(listed('mch_2'));
      expect(gone).toEqual([]);
    });

    it('nor where what was noted at the press was lost with the power', async () => {
      const { lock, passkey, id } = await made();
      const first = storage.getItem(NOTE(id)) ?? '';
      expect(await lock.change({ add: passkey, name: '' }, phone, listed('mch_1'))).toBe('done');
      lock.close();
      storage.setItem(NOTE(id), first);
      lostDatabase(id);
      await unlocked(listed('mch_2'));
      expect(gone).toEqual([]);
    });

    it('nor where another machine was given it after the one that took it', async () => {
      const { lock, passkey, id } = await made();
      expect(await lock.change({ add: passkey, name: '' }, phone, listed('mch_1'))).toBe('done');
      cp.drop = handed;
      await lock.look(listed('mch_2'));
      await vi.waitFor(() => expect(storage.getItem(NOTE(id))).toContain('mch_2:'));
      await quiet();
      lock.close();
      cp.drop = () => false;
      expect(cp.machines.get('mch_2')?.chain?.state.passkeys).toHaveLength(1);
      lostDatabase(id);
      await unlocked(listed('mch_2'));
      expect(gone).toEqual([]);
    });

    it('nor before a list of the machines was read, for one may have joined since the note', async () => {
      await forgotten(['mch_2']);
      await unlocked(null);
      expect(gone).toEqual([]);
    });

    it('nor where the list has a machine that joined since, and it is silent', async () => {
      await forgotten(['mch_2']);
      cp.drop = (q) => q.machine_id === 'mch_1';
      await unlocked(ALL);
      expect(gone).toEqual([]);
    });

    it('nor where only what is stored of a machine tells of it', async () => {
      const { lock, passkey, id } = await made();
      const lockId = b64(lock.forNew()?.id ?? new Uint8Array());
      lock.close();
      note(id, lockId, ['mch_2']);
      cp.drop = (q) => q.machine_id === 'mch_1';
      await visit(listed('mch_2'), listed('mch_2'));
      expect(gone).toEqual([]);
      expect(b64(passkey.credentialId)).toBe(id);
    });

    it('nor where another answers for the machine that took it, and says that it is off', async () => {
      await forgotten();
      cp.machines.set('mch_1', await LockedMachine.make('mch_1'));
      await unlocked(ALL);
      await visit();
      expect(gone).toEqual([]);
    });

    it('has the machines noted that joined since it was made, before the touch', async () => {
      const { lock, passkey, id } = await made();
      lock.online(listed('mch_1', 'mch_2', 'mch_3'));
      let noted: string[] = [];
      const touch = (o: Parameters<FakeAuthenticator['touch']>[0]) => {
        noted = (madeFor('u_1', id)?.machines ?? []).map((m) => nameOf(m).machineId);
        return phone.touch(o);
      };
      expect(await lock.change({ add: passkey, name: '' }, { touch }, ALL)).toBe('done');
      expect(noted).toContain('mch_3');
    });

    it('is left out by no older note where the storage is full by then', async () => {
      const { lock, passkey, id } = await made();
      lock.online(listed('mch_1', 'mch_2', 'mch_3'));
      const { setItem } = storage;
      storage.setItem = (k, v) => {
        if (k === NOTE(id)) throw new DOMException('full', 'QuotaExceededError');
        setItem(k, v);
      };
      expect(await lock.change({ add: passkey, name: '' }, phone, ALL)).toBe('done');
      expect(madeFor('u_1', id)).toBeNull();
    });

    describe('and a machine that joined after the touch took it', () => {
      /** Machine 3 alone has it, and this browser lost its database. */
      async function joined(): Promise<void> {
        const three = await LockedMachine.make('mch_3');
        const { lock, passkey, id } = await made();
        cp.drop = handed;
        expect(await lock.change({ add: passkey, name: '' }, phone, ALL)).toBe('done');
        expect(lock.view.pending).toBe('add');
        cp.machines.set('mch_3', three);
        cp.drop = (q) => handed(q) && q.machine_id !== 'mch_3';
        lock.online(listed('mch_1', 'mch_2', 'mch_3'));
        await lock.lockMachine('mch_3');
        await vi.waitFor(() => expect(three.chain?.state.passkeys).toHaveLength(2));
        expect(cp.machines.get('mch_2')?.chain?.state.passkeys).toHaveLength(1);
        lock.close();
        await quiet();
        lostDatabase(id);
      }

      it('is not called unknown where the list leaves that one out', async () => {
        await joined();
        cp.drop = (q) => handed(q) || q.machine_id === 'mch_3';
        await unlocked(ALL);
        await visit();
        expect(gone).toEqual([]);
      });

      it('nor where another answers for it', async () => {
        await joined();
        cp.machines.set('mch_3', await LockedMachine.make('mch_3'));
        const all = listed('mch_1', 'mch_2', 'mch_3');
        await unlocked(all);
        await visit(all, all);
        expect(gone).toEqual([]);
      });
    });

    it('is, once another Change won and every machine has signed for that', async () => {
      const { lock, passkey, id } = await made();
      cp.drop = handed;
      expect(await lock.change({ add: passkey, name: '' }, phone, ALL)).toBe('done');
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
      await vi.waitFor(() => expect(gone).toEqual([id]));
      await vi.waitFor(() => expect(allMade('u_1')).toEqual([]));
    });
  });

  it('is never called unknown where a computer that lost power forgot that it signed, while a machine that is silent may have it', async () => {
    const before = await disk();
    const { lock, passkey, id } = await made();
    const lockId = lock.forNew()?.id ?? new Uint8Array();
    cp.drop = (q) => handed(q) && q.machine_id === 'mch_2';
    expect(await lock.change({ add: passkey, name: '' }, phone, listed('mch_1'))).toBe('done');
    lock.close();
    cp.drop = (q) => q.machine_id === 'mch_1';
    await before();
    note(id, b64(lockId));
    await visit();
    expect(gone).toEqual([]);
  });

  it('is left alone where its lock is not the one that is on', async () => {
    note(b64(new Uint8Array(20).fill(7)), b64(new Uint8Array(32).fill(9)));
    await visit();
    expect(gone).toEqual([]);
    await vi.waitFor(() => expect(allMade('u_1')).toHaveLength(1));
  });

  it('is not added once the person gave it up, before the touch or during it', async () => {
    for (const when of ['before', 'during']) {
      const { lock, passkey } = await made();
      const { touches } = phone;
      let left = false;
      const leave = () => {
        left = true;
        lock.leave(passkey.credentialId);
      };
      cp.relay = (m) => {
        if (when === 'before' && !left) leave();
        return [m];
      };
      const touch = async (o: Parameters<FakeAuthenticator['touch']>[0]) => {
        leave();
        await quiet();
        return phone.touch(o);
      };
      const out = await lock.change({ add: passkey, name: '' }, { touch }, ALL).catch((e: unknown) => e);
      expect(out).not.toBe('done');
      expect(phone.touches - touches).toBe(when === 'before' ? 0 : 1);
      await quiet();
      await vi.waitFor(() => expect(gone).toContain(b64(passkey.credentialId)));
      expect(await store.pending('u_1')).toBeNull();
      for (const m of cp.machines.values()) expect(m.chain?.state.passkeys).toHaveLength(1);
      lock.close();
    }
  });

  it('is left alone while another account is turning Lock on here', async () => {
    noteMade('u_2', b64(new Uint8Array(20).fill(3)), {
      lockId: b64(new Uint8Array(32).fill(4)),
      machines: [],
    });
    const { lock, passkey } = await made();
    lock.leave(passkey.credentialId);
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

describe('made to turn Lock on', () => {
  /** Lock turned on as far as the first touch, and the second closed. */
  async function begun(): Promise<LockKeeper> {
    const lock = page();
    lock.online(ALL);
    const out = await lock.turnOn(phone, 'Lem', ALL, (again) => {
      phone.refuse = true;
      again();
    });
    expect(out).toBe('declined');
    return lock;
  }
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
    await vi.waitFor(() => expect(gone).toEqual([id()]));
  });

  it('turns nothing on once the person gave it up during the touch', async () => {
    const lock = page();
    const touch = async (o: Parameters<FakeAuthenticator['touch']>[0]) => {
      lock.leaveNew();
      await quiet();
      return phone.touch(o);
    };
    const create = phone.create.bind(phone);
    const out = await lock.turnOn({ create, touch }, 'Lem', ALL, go).catch((e: unknown) => e);
    expect(out).toBeInstanceOf(LockStop);
    expect(await store.chain('u_1')).toBeNull();
    for (const m of cp.machines.values()) expect(m.chain).toBeNull();
  });

  it('is never called unknown once Lock is on with it', async () => {
    const lock = page();
    expect(await lock.turnOn(phone, 'Lem', ALL, go)).toHaveProperty('locked');
    lock.leaveNew();
    await vi.waitFor(() => expect(allMade('u_1')).toEqual([]));
    lock.close();
    await visit();
    expect(gone).toEqual([]);
    await vi.waitFor(() => expect(allMade('u_1')).toEqual([]));
  });

  // A computer that lost power: the machines have the lock, and this browser forgot that it signed.
  it('nor where the browser forgot the lock and a machine has it', async () => {
    const lock = page();
    expect(await lock.turnOn(phone, 'Lem', listed('mch_1'), go)).toHaveProperty('locked');
    const lockId = b64(lock.forNew()?.id ?? new Uint8Array());
    lock.close();
    for (const k of Object.keys(storage)) storage.removeItem(k);
    store = new MemoryLockStore();
    note(id(), lockId);
    await visit();
    expect(gone).toEqual([]);
    cp.drop = (q) => q.machine_id === 'mch_1';
    await visit();
    expect(gone).toEqual([]);
  });

  it('nor where it forgot this lock, remembers that an earlier one was turned off, and the machine that has it is silent', async () => {
    await onAndOff();
    const before = await disk();
    const lock = page();
    expect(await lock.turnOn(phone, 'Lem', listed('mch_1'), go)).toHaveProperty('locked');
    const lockId = b64(lock.forNew()?.id ?? new Uint8Array());
    lock.close();
    cp.drop = (q) => q.machine_id === 'mch_1';
    await before();
    note(id(), lockId);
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

  it('is left alone where another browser turned Lock on meanwhile', async () => {
    const lock = await begun();
    await onElsewhere();
    await lock.look(ALL);
    lock.leaveNew();
    expect(gone).toEqual([]);
  });

  it('nor is it where this browser had a lock before, which is off', async () => {
    await onAndOff();
    const lock = await begun();
    await onElsewhere();
    await lock.look(ALL);
    lock.leaveNew();
    expect(gone).toEqual([]);
  });

  it('is left alone where an earlier lock was taken off at the machines only: no Change says that it is off', async () => {
    await lockOn();
    for (const m of cp.machines.values()) await m.unlock();
    await visit();
    await onAndOff();
    phone = new FakeAuthenticator();
    (await begun()).leaveNew();
    expect(gone).toEqual([]);
  });

  it('is left alone where it was in a lock that is over, and another took its place', async () => {
    const lock = page();
    expect(await lock.turnOn(phone, 'Lem', ALL, go)).toHaveProperty('locked');
    const lockId = b64(lock.forNew()?.id ?? new Uint8Array());
    lock.leaveNew();
    expect(await lock.change({ off: true }, phone, ALL)).toBe('done');
    lock.close();
    await onAndOff();
    note(id(), lockId);
    gone = [];
    await visit();
    expect(gone).not.toContain(id());
  });

  it('nor by a page that heard the machine when it was off, and does not now', async () => {
    const before = await visit();
    const lock = page(new MemoryLockStore());
    expect(await lock.turnOn(phone, 'Lem', listed('mch_1'), go)).toHaveProperty('locked');
    lock.close();
    lostDatabase(id(), { flags: true });
    cp.drop = (q) => q.machine_id === 'mch_1';
    await before.look(ALL);
    await quiet();
    expect(gone).toEqual([]);
  });

  it('nor where the list leaves out the machine that has it', async () => {
    const lock = page();
    expect(await lock.turnOn(phone, 'Lem', listed('mch_1'), go)).toHaveProperty('locked');
    lock.close();
    lostDatabase(id(), { flags: true });
    await visit(listed('mch_2'), listed('mch_2'));
    expect(gone).toEqual([]);
  });

  it('nor where the flag was lost, and the history was not', async () => {
    const lock = page();
    expect(await lock.turnOn(phone, 'Lem', listed('mch_1'), go)).toHaveProperty('locked');
    const lockId = b64(lock.forNew()?.id ?? new Uint8Array());
    lock.close();
    for (const k of Object.keys(storage)) storage.removeItem(k);
    note(id(), lockId, ['mch_2']);
    await visit(listed('mch_2'), listed('mch_2'));
    expect(gone).toEqual([]);
  });

  it('is not signed for once another page has called it unknown', async () => {
    const lock = await begun();
    storage.removeItem(NOTE(id()));
    const { touches } = phone;
    expect(await lock.turnOn(phone, 'Lem', ALL, go)).toBe('lost');
    expect(phone.touches).toBe(touches);
    // The next press makes another.
    expect(await lock.turnOn(new FakeAuthenticator(), 'Lem', ALL, go)).toHaveProperty('locked');
  });
});
