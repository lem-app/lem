// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MachineSummary } from '@/api/types';
import {
  FakeAuthenticator,
  FakeControlPlane,
  FakeTrust,
  LockedMachine,
  lockPage,
  memoryStorage,
  MemoryLockStore,
} from '@/test-lock';
import { loadChain } from './chain';
import { mayKeep, mayUse, passFor, type SignIn } from './pass';
import type { State } from './state';
import { SHORT_LIFE } from './statements';
import type { Me } from './store';
import type { BrowserTrust } from './trust';

const START = 1_800_000_000;
const BACK = 300;
const END = START - BACK + SHORT_LIFE;
const ALL = [{ machine_id: 'mch_1', online: true, status: 'active' }] as unknown as MachineSummary[];

const short = (endsAt = END, session = 'sd_1'): BrowserTrust => ({ is: 'short', session, asked: 0, endsAt });
const trusted = (session = 'sd_1'): BrowserTrust => ({ is: 'trusted', session, asked: 0 });
const at = (browser: BrowserTrust, outs = '0'): SignIn => ({ browser, outs });

// A pass of half a day, and the state it is good on.
let me: Me;
let on: State;

beforeEach(async () => {
  vi.stubGlobal('localStorage', memoryStorage());
  vi.stubGlobal('navigator', {});
  const clock = () => START;
  const store = new MemoryLockStore();
  const cp = new FakeControlPlane([await LockedMachine.make('mch_1')], clock);
  const lock = lockPage(cp, { store, clock, trust: new FakeTrust(short(START + 2 * SHORT_LIFE)) });
  await lock.turnOn(new FakeAuthenticator(), 'Lem', ALL, (again) => again());
  const [kept, chain] = [await store.me('u_1'), await store.chain('u_1')];
  if (kept === null || chain === null) throw new Error('not turned on');
  me = kept;
  on = (await loadChain(chain.lockId, chain)).state;
});

describe('a pass', () => {
  it.each([short(), trusted()])('counts for nothing after a sign-out, in the same sign-in too: $is', (t) => {
    expect(mayUse(me, at(t))).toBe(true);
    expect(mayUse(me, at(t, '1'))).toBe(false);
  });

  it('is not for a page that is closed', () => {
    expect(mayUse(me, null)).toBe(false);
  });

  it('ends no later than the sign-in, to the second', () => {
    expect(mayUse(me, at(short(END)))).toBe(true);
    expect(mayUse(me, at(short(END - 1)))).toBe(false);
  });

  it('that is short is bound to its sign-in, though the person trusts the browser by now', () => {
    expect(passFor(me, me.pass, at(trusted()))?.session).toBe('sd_1');
  });
});

describe('a pass to keep', () => {
  it('is over at its end, though the sign-in goes on', async () => {
    const now = () => at(short());
    expect(await mayKeep(me, on, END - 1, now)).toBe(true);
    expect(await mayKeep(me, on, END, now)).toBe(false);
  });

  it.each([
    ['signs out', at(short(), '1')],
    ['closes the page', null],
    ['signs in anew', at(short(END, 'sd_2'))],
  ])('is not kept where the person %s while it is checked', async (_, then) => {
    let now: SignIn | null = at(short());
    const kept = mayKeep(me, on, START, () => now);
    now = then;
    expect(await kept).toBe(false);
  });

  it('is not called over where it could not be checked', async () => {
    const broken = vi.spyOn(crypto.subtle, 'verify').mockRejectedValue(new Error('no crypto'));
    await expect(mayKeep(me, on, START, () => at(short()))).rejects.toThrow('no crypto');
    broken.mockRestore();
  });
});
