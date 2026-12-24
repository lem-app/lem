// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

/** What each phase of the lock is to whoever asks the page: a screen, a pane, a tab and a machine to be added. */

import { encodeBase64Url as b64 } from '@lem/runtime/lem-protocol.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MachineSummary } from '@/api/types';
import {
  FakeAuthenticator,
  FakeControlPlane,
  LockedMachine,
  lockPage,
  makeLock,
  memoryStorage,
  MemoryLockStore,
} from '@/test-lock';
import { holdStill, quiet } from '@/test-still';
import type { LockKeeper } from './core';
import { LockStop } from './keeper';
import { Machines } from './machines';
import { phaseOf } from './phase';
import { flagOf, setFlag } from './store';
import { newTabKey } from './tab';

const NOW = 1_800_000_000;
const clock = () => NOW;
const ALL = [{ machine_id: 'mch_1', online: true }] as unknown as MachineSummary[];

holdStill();

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage());
});

async function start() {
  const m = await LockedMachine.make('mch_1');
  const cp = new FakeControlPlane([m], clock);
  const store = new MemoryLockStore();
  return { m, cp, store, page: lockPage(cp, { store, clock }), phone: new FakeAuthenticator() };
}
type World = Awaited<ReturnType<typeof start>>;

const turnOn = (page: LockKeeper, phone: FakeAuthenticator) =>
  page.turnOn(phone, 'Lem', ALL, (again) => again());
const lockOf = (w: World) => turnOn(w.page, w.phone);
const off = (w: World) => w.page.change({ off: true }, w.phone, ALL);
async function another(m: LockedMachine): Promise<void> {
  const { lockId, history } = await makeLock({ now: NOW });
  await m.lock(lockId, history);
}
// Its database is gone, and its localStorage is not.
const lost = ({ cp }: World) => lockPage(cp, { store: new MemoryLockStore(), clock });

/** How a browser came to each. */
const PHASES = {
  none: async ({ page }: World) => page,
  gone: async (w: World) => {
    await lockOf(w);
    await off(w);
    return lost(w);
  },
  mislaid: async (w: World) => {
    await lockOf(w);
    return lost(w);
  },
  held: async (w: World) => {
    await lockOf(w);
    return w.page;
  },
  freed: async (w: World) => {
    await lockOf(w);
    await w.m.unlock();
    return w.page;
  },
  ended: async (w: World) => {
    await lockOf(w);
    await off(w);
    return w.page;
  },
  replaced: async (w: World) => {
    await lockOf(w);
    await off(w);
    await another(w.m);
    return w.page;
  },
};

const said = async <T>(ask: () => T | Promise<T>, as: (x: T) => string): Promise<string> => {
  try {
    return as(await ask());
  } catch (e) {
    if (e instanceof LockStop) return `stops: ${e.what}`;
    throw e;
  }
};

/** What is asked of the page, and what it answers. */
async function answers(page: LockKeeper) {
  const ask = {
    cid: 'cid_1',
    permit: 'permit',
    resource: 'trm_1',
    action: 'terminal.attach' as const,
    hostFingerprint: new Uint8Array(32),
    browserFingerprint: new Uint8Array(32),
  };
  const { pub } = await newTabKey();
  const look = await page.look(ALL);
  await quiet();
  const { state, kept, news } = page.view;
  return {
    look,
    state,
    kept,
    news: news === null ? null : `${news.what}${news.freed ? ' at the machines' : ''}`,
    'to be added': await said(
      () => page.forNew(),
      (l) => (l === null ? 'without' : 'with'),
    ),
    'a pane': await said(
      () => page.machine('mch_1', null),
      (m) => (m === null ? 'as without Lock' : 'by the pin'),
    ),
    'a machine is shown': await said(
      () => page.connection('mch_1', ask),
      (s) => (s === 'AA' ? 'that Lock is known' : 'a pass'),
    ),
    'a tab': await said(
      () => page.delegate({ machineId: 'mch_1', resource: 'trm_1' }, pub),
      (d) => (d === null || d === 'off' ? String(d) : 'handed over'),
    ),
    'a new lock': await said(
      () => turnOn(page, new FakeAuthenticator()),
      (x) => (typeof x === 'string' ? x : 'made'),
    ),
  };
}

type Answers = Awaited<ReturnType<typeof answers>>;
const NO_LOCK: Answers = {
  look: 'none',
  state: 'off',
  kept: 'known',
  news: null,
  'to be added': 'without',
  'a pane': 'as without Lock',
  'a machine is shown': 'that Lock is known',
  'a tab': 'null',
  'a new lock': 'made',
};
const TABLE: Record<keyof typeof PHASES, Answers> = {
  none: { ...NO_LOCK, kept: 'none' },
  gone: NO_LOCK,
  mislaid: {
    ...NO_LOCK,
    look: 'locked',
    state: 'locked',
    'to be added': 'stops: unlock',
    'a pane': 'stops: unlock',
    'a tab': 'stops: unlock',
    'a new lock': 'locked',
  },
  held: {
    ...NO_LOCK,
    look: 'locked',
    state: 'open',
    'to be added': 'with',
    'a pane': 'by the pin',
    'a machine is shown': 'a pass',
    'a tab': 'handed over',
    'a new lock': 'locked',
  },
  freed: { ...NO_LOCK, news: 'off at the machines', 'a tab': 'off' },
  ended: { ...NO_LOCK, 'a tab': 'off' },
  replaced: {
    ...NO_LOCK,
    look: 'locked',
    state: 'locked',
    'to be added': 'stops: unlock',
    'a tab': 'stops: unlock',
    'a new lock': 'locked',
  },
};

describe('a lock that is', () => {
  it.each(Object.keys(PHASES) as (keyof typeof PHASES)[])('%s', async (phase) => {
    expect(await answers(await PHASES[phase](await start()))).toEqual(TABLE[phase]);
  });
});

describe('without a history the phase is by the flag', () => {
  it.each([
    ['none', null],
    ['none', 'accepted'],
    ['gone', 'over'],
    ['mislaid', 'on'],
  ] as const)('%s for %s', (phase, flag) => {
    setFlag('u_1', flag);
    expect(phaseOf('u_1', null, new Machines(() => ({ chain: null, ended: [] })))).toBe(phase);
  });
});

describe('without another word from anybody', () => {
  it('a page goes by the flag as another tab has it now', async () => {
    const { page } = await start();
    expect(page.forNew()).toBeNull();
    setFlag('u_1', 'on');
    expect(() => page.forNew()).toThrow(LockStop);
    setFlag('u_1', 'over');
    expect(page.forNew()).toBeNull();
  });

  it('a page that holds a lock goes by that, and not by a flag that is gone', async () => {
    const w = await start();
    await lockOf(w);
    setFlag('u_1', null);
    expect(flagOf('u_1')).toBeNull();
    expect(w.page.forNew()).not.toBeNull();
    await w.page.look(ALL);
    expect(w.page.view).toMatchObject({ kept: 'none', state: 'open' });
  });
});

it('a lock that was taken off at its machine is in force again once a machine signs that it is', async () => {
  const w = await start();
  await lockOf(w);
  const { chain } = w.m;
  if (chain === null) throw new Error('it has none');
  const lock = b64(chain.state.lockId);
  await w.m.unlock();
  await w.page.look(ALL);
  expect(w.page.view.state).toBe('off');
  await w.m.lock(chain.state.lockId, chain);
  await w.page.look(ALL);
  expect(w.page.view.state).toBe('open');
  expect(b64(w.page.forNew()?.id ?? new Uint8Array())).toBe(lock);
});

it('a store that cannot be read is not touched for: the lock in it may be another than a machine shows', async () => {
  const w = await start();
  await lockOf(w);
  const store = new MemoryLockStore();
  store.chain = () => Promise.reject(new Error('blocked'));
  const page = lockPage(w.cp, { store, clock });
  const touches = w.phone.touches;
  await expect(page.unlock(w.phone)).rejects.toMatchObject({ what: 'storage' });
  expect(w.phone.touches).toBe(touches);
});
