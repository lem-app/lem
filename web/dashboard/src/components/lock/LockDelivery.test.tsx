// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MachineSummary } from '@/api/types';
import {
  FakeAuthenticator,
  FakeControlPlane,
  fakeLock,
  LockedMachine,
  lockPage,
  MemoryLockStore,
} from '@/test-lock';
import { machine, renderSignedIn } from '@/test-utils';
import { AWAIT_MS, LockDelivery } from './LockDelivery';

afterEach(() => void vi.useRealTimers());

it('tells the lock of each reading of the machine list, once', async () => {
  const lock = fakeLock();
  const told: (readonly MachineSummary[])[] = [];
  lock.answer('online', (list) => void told.push(list));
  const machines = [machine('m_1', 'alpha')];
  const { store } = renderSignedIn(<LockDelivery />, {
    api: { machines: async () => ({ machines }) },
    lem: { lock },
  });
  await waitFor(() => expect(told).toEqual([machines]));
  // What each machine reports about its terminals and apps comes after, and is no reading of the list.
  await act(() => store.reloadMachine('m_1').catch(() => null));
  expect(told).toHaveLength(1);
  await act(() => store.reload());
  expect(told).toHaveLength(2);
});

const fake = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe('while a machine is waited for', () => {
  function setup() {
    fake();
    const lock = fakeLock();
    const reads = { n: 0 };
    const machines = async () => ({ machines: (reads.n++, [machine('m_1', 'alpha')]) });
    renderSignedIn(<LockDelivery />, { api: { machines }, lem: { lock } });
    return { lock, reads };
  }

  it('the list is read again, only then and only by a page in front', async () => {
    const { lock, reads } = setup();
    await pass(3_600_000);
    expect(reads.n).toBe(1);
    act(() => lock.show({ awaits: true }));
    await pass(AWAIT_MS);
    expect(reads.n).toBe(2);
    const seen = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await pass(3 * AWAIT_MS);
    expect(reads.n).toBe(2);
    seen.mockRestore();
    act(() => lock.show({ awaits: false }));
    await pass(3_600_000);
    expect(reads.n).toBe(2);
  });

  it('it is read less and less often for one that never returns, until the person is there again', async () => {
    const { lock, reads } = setup();
    await pass(0);
    act(() => lock.show({ awaits: true }));
    reads.n = 0;
    await pass(5 * 60_000);
    expect(reads.n).toBe(15);
    await pass(55 * 60_000);
    expect(reads.n).toBeLessThanOrEqual(30);
    const hour = reads.n;
    await pass(3_600_000);
    expect(reads.n - hour).toBeLessThanOrEqual(12);
    // Pressing on and on does not put the next reading off.
    const was = reads.n;
    for (let i = 0; i < 12; i++) {
      window.dispatchEvent(new Event('pointerdown'));
      await pass(5_000);
    }
    expect(reads.n - was).toBe(3);
  });
});

it('has a machine asked that comes online, with no focus and no press', async () => {
  const [a, b] = [await LockedMachine.make('m_1'), await LockedMachine.make('m_2')];
  fake();
  const clock = () => Math.floor(Date.now() / 1000);
  const cp = new FakeControlPlane([a], clock);
  const lock = lockPage(cp, { store: new MemoryLockStore(), clock });
  const list = () => [
    { ...machine('m_1', 'alpha'), online: true },
    { ...machine('m_2', 'beta'), online: cp.machines.has('m_2') },
  ];
  expect(await lock.turnOn(new FakeAuthenticator(), 'Lem', list(), (again) => again())).toMatchObject({
    locked: ['m_1'],
  });
  renderSignedIn(<LockDelivery />, { api: { machines: async () => ({ machines: list() }) }, lem: { lock } });
  await pass(0);
  expect(lock.view.awaits).toBe(true);
  const asked = () => cp.requests.filter((q) => q.machine_id === 'm_2').length;
  expect(asked()).toBe(0);
  cp.machines.set('m_2', b);
  await pass(AWAIT_MS);
  vi.useRealTimers();
  await vi.waitFor(() => expect(lock.view.machines.get('m_2')?.stands).toBe('key'));
  expect(asked()).toBe(1);
  // It is for the person now to compare its code.
  expect(lock.view.awaits).toBe(false);
});
