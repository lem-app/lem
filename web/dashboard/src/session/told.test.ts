// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { expect, it, vi } from 'vitest';
import { ToldTrust } from './told';

const END = 1_800_000_000_500;

it('goes by the sign-in and the answer that the control plane last gave', () => {
  const told = new ToldTrust({ session_id: 'sd_1' }, 1);
  expect(told.now()).toEqual({ is: 'trusted', session: 'sd_1', asked: 1 });
  const heard = vi.fn();
  const off = told.watch(heard);
  told.tell({ session_id: 'sd_1', short_session: { ends_at: END } }, 2);
  expect(told.now()).toEqual({ is: 'short', session: 'sd_1', asked: 2, endsAt: 1_800_000_000 });
  told.tell({ session_id: 'sd_1', short_session: { ends_at: END } }, 3);
  expect(heard).toHaveBeenCalledTimes(1);
  told.tell({ session_id: 'sd_2' }, 4);
  expect(told.now()).toEqual({ is: 'trusted', session: 'sd_2', asked: 4 });
  expect(heard).toHaveBeenCalledTimes(2);
  off();
  told.tell({ session_id: 'sd_3' }, 5);
  expect(heard).toHaveBeenCalledTimes(2);
});

it('takes a sign-in without a name for no other', () => {
  const told = new ToldTrust({}, 1);
  const { session } = told.now();
  told.tell({ short_session: { ends_at: END } }, 6);
  expect(told.now().session).toBe(session);
  expect(new ToldTrust({}, 1).now().session).not.toBe(session);
});
