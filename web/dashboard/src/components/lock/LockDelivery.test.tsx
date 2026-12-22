// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { act, waitFor } from '@testing-library/react';
import { expect, it } from 'vitest';
import type { MachineSummary } from '@/api/types';
import { fakeLock } from '@/test-lock';
import { machine, renderSignedIn } from '@/test-utils';
import { LockDelivery } from './LockDelivery';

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
