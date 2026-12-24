// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { beforeEach, expect, it, vi } from 'vitest';
import type { MachineSummary } from '@/api/types';
import { MAX_LIFE } from '@/lock/state';
import {
  FakeAuthenticator,
  FakeControlPlane,
  LockedMachine,
  lockPage,
  memoryStorage,
  MemoryLockStore,
} from '@/test-lock';
import { DAY, reminderText } from './Reminder';

let now = 0;
beforeEach(() => {
  now = 1_800_000_000;
  vi.stubGlobal('localStorage', memoryStorage());
});

it('the end is the one this browser’s own pass names, whatever the control plane says or withholds', async () => {
  const m = await LockedMachine.make('mch_1');
  let ahead = 0;
  const cp = new FakeControlPlane([m], () => now + ahead);
  const lock = lockPage(cp, { store: new MemoryLockStore(), clock: () => now });
  const all = [{ machine_id: 'mch_1', online: true } as unknown as MachineSummary];
  expect(await lock.turnOn(new FakeAuthenticator(), 'Lem', all, (again) => again())).toMatchObject({
    locked: ['mch_1'],
  });
  // The machine's clock, a year ahead: what a lie about the time would look like.
  ahead = 365 * 86400;
  const until = lock.view.until;
  if (until === null) throw new Error('no pass');
  expect(until - now).toBeGreaterThan(MAX_LIFE - 3600);

  now = until - 2 * 86400;
  const says = () => reminderText(lock.view.until, now * 1000);
  const honest = says();
  expect(honest).not.toBeNull();
  await lock.heed('mch_1', 'pass_ended').catch(() => {});
  expect(says()).toBe(honest);
  // A machine of its own in the place of the owner's, saying that there is no lock; then no answer.
  cp.machines.set('mch_1', await LockedMachine.make('mch_1'));
  await lock.look(all);
  expect(says()).toBe(honest);
  cp.machines.clear();
  await lock.look(all);
  await lock.heed('mch_1', 'pass_required').catch(() => {});
  expect(says()).toBe(honest);
  expect(reminderText(lock.view.until, until * 1000 - 4 * DAY)).toBeNull();
});

it('its Unlock spends no touch where no machine of the owner’s has answered on this visit', async () => {
  const m = await LockedMachine.make('mch_1');
  const cp = new FakeControlPlane([m], () => now);
  const store = new MemoryLockStore();
  const phone = new FakeAuthenticator();
  const all = [{ machine_id: 'mch_1', online: true } as unknown as MachineSummary];
  const first = lockPage(cp, { store, clock: () => now });
  expect(await first.turnOn(phone, 'Lem', all, (again) => again())).toMatchObject({
    locked: ['mch_1'],
  });
  const touches = phone.touches;
  now += MAX_LIFE - 86400;
  cp.machines.clear();
  const later = lockPage(cp, { store, clock: () => now });
  await later.look(all);
  expect(later.view.state).toBe('open');
  expect(await later.unlock(phone)).toBe('no-machine');
  expect(phone.touches).toBe(touches);
  cp.machines.set('mch_1', m);
  expect(await later.unlock(phone)).toBe('done');
  expect(phone.touches).toBe(touches + 1);
});
