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
  // The machine's clock, a year ahead: what a lie about the time would look like.
  const cp = new FakeControlPlane([m], () => now + 365 * 86400);
  const lock = lockPage(cp, { store: new MemoryLockStore(), clock: () => now });
  const all = [{ machine_id: 'mch_1', online: true } as unknown as MachineSummary];
  expect(await lock.turnOn(new FakeAuthenticator(), 'Lem', all, (again) => again())).toBe('done');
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
