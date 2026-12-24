// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { expect, it, vi } from 'vitest';
import { ToldTrust } from './told';

const END = 1_800_000_000_500;

it('goes by the sign-in and the answer that the control plane last gave', () => {
  const told = new ToldTrust({ session_id: 'sd_1' });
  expect(told.now()).toEqual({ is: 'trusted', session: 'sd_1' });
  const heard = vi.fn();
  const off = told.watch(heard);
  told.tell({ session_id: 'sd_1', short_session: { ends_at: END } });
  expect(told.now()).toEqual({ is: 'short', session: 'sd_1', endsAt: 1_800_000_000 });
  expect(told.trust).toEqual({ trusted: false, endsAt: END });
  told.tell({ session_id: 'sd_1', short_session: { ends_at: END } });
  expect(heard).toHaveBeenCalledTimes(1);
  told.tell({ session_id: 'sd_2' });
  expect(told.now()).toEqual({ is: 'trusted', session: 'sd_2' });
  expect(heard).toHaveBeenCalledTimes(2);
  off();
  told.tell({ session_id: 'sd_3' });
  expect(heard).toHaveBeenCalledTimes(2);
});

it('takes a sign-in without a name for no other', () => {
  const told = new ToldTrust({});
  const { session } = told.now();
  told.tell({ short_session: { ends_at: END } });
  expect(told.now().session).toBe(session);
  expect(new ToldTrust({}).now().session).not.toBe(session);
});
