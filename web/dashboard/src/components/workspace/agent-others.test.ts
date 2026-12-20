// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { describe, expect, it } from 'vitest';
import type { ShareItem } from '@/api/types';
import { othersType } from './AgentOthers';

const T = 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9TA';
const M = 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MA';
const share = (over: Partial<ShareItem>) =>
  ({ machine_id: M, resource: T, role: 'terminal.typist', state: 'active', ...over }) as ShareItem;
const ok = (value: ShareItem[]) => ({ state: 'ok', value }) as const;

describe('othersType', () => {
  it('a guest always', () => {
    expect(othersType(true, { state: 'loading' }, M, T)).toBe(true);
    expect(othersType(true, ok([]), M, T)).toBe(true);
  });

  it('the owner: once a guest connected under a share of this terminal that let them type', () => {
    expect(othersType(false, { state: 'loading' }, M, T)).toBe(false);
    expect(othersType(false, ok([]), M, T)).toBe(false);
    // Shared to type, nobody has connected: nothing is marked.
    for (const state of ['invited', 'accepted', 'active'] as const)
      expect(othersType(false, ok([share({ state, typist_connected: false })]), M, T)).toBe(false);
    // Connected once: marked, also after the share ended.
    for (const state of ['active', 'revoked', 'left', 'expired', 'ended'] as const)
      expect(othersType(false, ok([share({ state, typist_connected: true })]), M, T)).toBe(true);
    // A viewer's connection never counts: the control plane says false.
    const viewer = share({ role: 'terminal.viewer', typist_connected: false });
    expect(othersType(false, ok([viewer]), M, T)).toBe(false);
    // Another terminal's or machine's.
    const elsewhere = [
      share({ machine_id: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MB', typist_connected: true }),
      share({ resource: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9TB', typist_connected: true }),
    ];
    expect(othersType(false, ok(elsewhere), M, T)).toBe(false);
  });

  it('fails closed while the latest poll of the list failed, whatever the list kept says', () => {
    const used = ok([share({ typist_connected: false })]);
    expect(othersType(false, used, M, T, false)).toBe(false);
    expect(othersType(false, used, M, T, true)).toBe(true);
    expect(othersType(false, ok([]), M, T, true)).toBe(true);
  });

  it('fails closed: a list that could not be read, or that does not say, marks as before', () => {
    expect(othersType(false, { state: 'error', message: 'x' }, M, T)).toBe(true);
    for (const state of ['invited', 'accepted', 'active'] as const)
      expect(othersType(false, ok([share({ state })]), M, T)).toBe(true);
    for (const state of [
      'declined',
      'cancelled',
      'invite_expired',
      'revoked',
      'left',
      'expired',
      'ended',
    ] as const)
      expect(othersType(false, ok([share({ state })]), M, T)).toBe(false);
    expect(othersType(false, ok([share({ role: 'terminal.viewer' })]), M, T)).toBe(false);
  });
});
