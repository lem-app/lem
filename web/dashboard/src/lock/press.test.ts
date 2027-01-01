// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

/** What a press waits for before its passkey dialog. Safari opens none that comes late. */

import { AsyncLocalStorage } from 'node:async_hooks';
import { promiseHooks } from 'node:v8';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MachineSummary } from '@/api/types';
import {
  FakeAuthenticator,
  FakeControlPlane,
  LockedMachine,
  lockPage,
  memoryStorage,
  MemoryLockStore,
  MemoryNamesStore,
  WebLocks,
} from '@/test-lock';
import { holdStill, quiet } from '@/test-still';
import type { LockStop, Passkeys } from './keeper';
import { createdPasskey } from './passkey';

const ALL = ['mch_1', 'mch_2'].map(
  (machine_id) => ({ machine_id, online: true, status: 'active' }) as unknown as MachineSummary,
);
const clock = () => 1_800_000_000;

// What runs on from a press. Vitest has work of its own under way.
const press = new AsyncLocalStorage<true>();
let waits = 0;
let turns = 0;
// What happens to the page just before one of those turns.
let before: { turn: number; happens: () => void } | null = null;
promiseHooks.onBefore(() => {
  if (!press.getStore()) return;
  if (++turns === before?.turn) press.exit(before.happens);
});

const told = <T extends object>(what: T): T =>
  new Proxy(what, {
    get(t, name) {
      const f: unknown = Reflect.get(t, name);
      if (typeof f !== 'function') return f;
      return (...args: unknown[]) => {
        waits++;
        return Reflect.apply(f, t, args) as unknown;
      };
    },
  });

holdStill();
Object.defineProperty(crypto, 'subtle', { configurable: true, value: told(crypto.subtle) });

const start = () => {
  waits = turns = 0;
};
const pressed = <T>(fn: () => Promise<T>): Promise<T> => {
  start();
  return press.run(true, fn);
};

let phone: FakeAuthenticator;
// Of each dialog: how often the page went on after a wait since the press, and what it had called to wait for:
// crypto, the store or the control plane.
let dialogs: { turns: number; waits: number }[];
const shown = () => void dialogs.push({ turns, waits });
const keys: Passkeys = {
  create: (o) => {
    shown();
    return phone.create(o);
  },
  touch: (o) => {
    shown();
    return phone.touch(o);
  },
};

async function world() {
  const machines = await Promise.all(ALL.map((m) => LockedMachine.make(m.machine_id)));
  const cp = new FakeControlPlane(machines, clock);
  const store = new MemoryLockStore();
  const names = new MemoryNamesStore();
  const page = (o: { store?: MemoryLockStore } = {}) => {
    const d = { store, names, ...o };
    return lockPage({ ...cp, api: told(cp.api) } as FakeControlPlane, {
      clock,
      store: told(d.store),
      names: told(d.names),
    });
  };
  return { store, page, machines };
}

/** Lock turned on in one browser, and nothing left to do. */
async function locked() {
  const w = await world();
  const lock = w.page();
  expect(await lock.turnOn(phone, 'Lem', ALL, (again) => again())).toMatchObject({ notLocked: [] });
  lock.leaveNew();
  await quiet();
  return { ...w, lock };
}

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage());
  vi.stubGlobal('navigator', { locks: new WebLocks() });
  phone = new FakeAuthenticator();
  dialogs = [];
});

describe('between a press and its passkey dialog', () => {
  it('turning Lock on makes the ID of the lock, and at the second press seals the name of its passkey', async () => {
    const { page } = await world();
    const lock = page();
    await lock.look(ALL);
    await quiet();
    const on = pressed(() =>
      lock.turnOn(keys, 'Lem', ALL, (again) => {
        void press.exit(quiet).then(() => {
          start();
          again('Phone');
        });
      }),
    );
    expect(await on).toMatchObject({ notLocked: [] });
    expect(dialogs).toEqual([
      { turns: 32, waits: 3 },
      { turns: 40, waits: 4 },
    ]);
  });

  it('turning Lock on again looks at the machines, with the passkey there is', async () => {
    const { page } = await world();
    const lock = page();
    const refuse = (again: () => void) => {
      phone.refuse = true;
      again();
    };
    expect(await lock.turnOn(phone, 'Lem', ALL, refuse)).toBe('declined');
    await quiet();
    const on = pressed(() => lock.turnOn(keys, 'Lem', ALL, (again) => again()));
    expect(await on).toMatchObject({ notLocked: [] });
    expect(dialogs).toEqual([{ turns: 542, waits: 46 }]);
  });

  it('unlocking the lock kept here asks nobody', async () => {
    const { store, page } = await locked();
    await store.forgetMe();
    const lock = page();
    await quiet();
    lock.online(ALL);
    await quiet();
    expect(await pressed(() => lock.unlock(keys))).toBe('done');
    expect(dialogs).toEqual([{ turns: 14, waits: 1 }]);
  });

  it('unlocking a lock that a machine showed checks its history, and asks nobody', async () => {
    const { page } = await locked();
    vi.stubGlobal('localStorage', memoryStorage());
    const lock = page({ store: new MemoryLockStore() });
    await lock.look(ALL);
    await quiet();
    expect(await pressed(() => lock.unlock(keys))).toBe('done');
    expect(dialogs).toEqual([{ turns: 148, waits: 13 }]);
  });

  it('unlocking where nobody was heard yet asks the machines first', async () => {
    const { store, page } = await locked();
    await store.forgetMe();
    const lock = page();
    await quiet();
    expect(await pressed(() => lock.unlock(keys))).toBe('done');
    expect(dialogs).toEqual([{ turns: 709, waits: 66 }]);
  });

  it('a Change asks each machine for its newest state', async () => {
    const { lock } = await locked();
    expect(await pressed(() => lock.change({ signOut: true }, keys, ALL))).toBe('done');
    expect(dialogs).toEqual([{ turns: 1006, waits: 90 }]);
  });

  it('a Change that adds a passkey seals its name too', async () => {
    const { lock } = await locked();
    const other = new FakeAuthenticator();
    const add = createdPasskey(await other.create(lock.newPasskey('Lem')), clock());
    await lock.made(add.credentialId, false);
    await quiet();
    expect(await pressed(() => lock.change({ add, name: 'Key' }, keys, ALL))).toBe('done');
    expect(dialogs).toEqual([{ turns: 1036, waits: 92 }]);
  });

  it('a list of the machines in the network waits for no more than a Change does', async () => {
    const { lock, machines } = await locked();
    for (const m of machines) m.networks = true;
    expect(await pressed(() => lock.signNetwork(undefined, ['mch_1'], keys, ALL))).toBe('done');
    expect(dialogs).toEqual([{ turns: 991, waits: 89 }]);
  });
});

it('a page that closes on its way to the dialog looks for a lock at the third turn, and opens nothing', async () => {
  const { store, page } = await locked();
  const came: string[] = [];
  for (let turn = 1; turn <= 5; turn++) {
    await store.forgetMe();
    const lock = page();
    await quiet();
    lock.online(ALL);
    await quiet();
    before = { turn, happens: () => lock.close() };
    const out = await pressed(() => lock.unlock(keys)).catch((e: unknown) => (e as LockStop).what);
    before = null;
    await quiet();
    came.push(`${String(out)}, ${lock.view.kept}, ${dialogs.splice(0).length}`);
    expect(await store.me('u_1')).toBeNull();
  }
  expect(came).toEqual([
    'storage, loading, 0',
    // It asks the machines, and says so.
    'no-machine, known, 0',
    'no-machine, known, 0',
    'needs-unlock, loading, 1',
    'needs-unlock, loading, 1',
  ]);
});
