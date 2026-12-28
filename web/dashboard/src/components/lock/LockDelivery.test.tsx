// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { MachineSummary } from '@/api/types';
import {
  FakeAuthenticator,
  FakeControlPlane,
  fakeLock,
  LockedMachine,
  lockPage,
  MemoryLockStore,
} from '@/test-lock';
import { AWAIT_MS, MachinesAwaited } from '@/components/shell/MachinesAwaited';
import { machine, renderSignedIn } from '@/test-utils';
import { LockDelivery } from './LockDelivery';

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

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

const fake = () =>
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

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
  renderSignedIn(
    <>
      <LockDelivery />
      <MachinesAwaited />
    </>,
    { api: { machines: async () => ({ machines: list() }) }, lem: { lock } },
  );
  await pass(0);
  expect(lock.view.awaits).toBe(true);
  const asked = () => cp.requests.filter((q) => q.machine_id === 'm_2').length;
  expect(asked()).toBe(0);
  cp.machines.set('m_2', b);
  await pass(AWAIT_MS);
  vi.useRealTimers();
  await vi.waitFor(() => expect(lock.view.machines.get('m_2')?.stands).toBe('unlocked'));
  expect(asked()).toBe(1);
  // Whether to lock it is for the person.
  expect(lock.view.awaits).toBe(false);
});

it('shows a machine locked again once it is back, where nothing else waits for it', async () => {
  const [a, b] = [await LockedMachine.make('m_1'), await LockedMachine.make('m_2')];
  fake();
  const clock = () => Math.floor(Date.now() / 1000);
  const cp = new FakeControlPlane([a, b], clock);
  const store = new MemoryLockStore();
  const list = () => [
    { ...machine('m_1', 'alpha'), online: true },
    { ...machine('m_2', 'beta'), online: cp.machines.has('m_2') },
  ];
  const before = lockPage(cp, { store, clock });
  expect(await before.turnOn(new FakeAuthenticator(), 'Lem', list(), (again) => again())).toEqual({
    locked: ['m_1', 'm_2'],
    notLocked: [],
  });
  cp.machines.delete('m_2');
  const lock = lockPage(cp, { store, clock });
  renderSignedIn(
    <>
      <LockDelivery />
      <MachinesAwaited />
    </>,
    { api: { machines: async () => ({ machines: list() }) }, lem: { lock } },
  );
  await pass(0);
  await vi.waitFor(() => expect(lock.view.machines.get('m_2')?.stands).toBe('offline'));
  expect(lock.view.awaits).toBe(false);
  cp.machines.set('m_2', b);
  await pass(AWAIT_MS);
  await vi.waitFor(() => expect(lock.view.machines.get('m_2')?.stands).toBe('locked'));
});
