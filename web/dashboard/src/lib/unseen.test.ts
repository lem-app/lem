// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { expect, it } from 'vitest';
import { machine } from '@/test-utils';
import { unseen, UNSEEN_DAYS } from './unseen';

it('counts a machine from the day the limit names, and never one that is online, removed or never seen', () => {
  const now = Date.UTC(2026, 0, 31);
  const limit = now - UNSEEN_DAYS * 24 * 60 * 60 * 1000;
  const away = { online: false, last_seen: limit };
  const machines = [
    machine('m_1', 'on the day', away),
    machine('m_2', 'a moment short', { online: false, last_seen: limit + 1 }),
    machine('m_3', 'online', { last_seen: limit }),
    machine('m_4', 'removed', { ...away, status: 'revoked' }),
    machine('m_5', 'never seen', { online: false }),
  ];
  expect(unseen(machines, now).map((m) => m.alias)).toEqual(['on the day']);
});
