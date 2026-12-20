// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { describe, expect, it } from 'vitest';
import type { ShareItem } from '@/api/types';
import { othersType } from './AgentOthers';

const T = 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9TA';
const share = (over: Partial<ShareItem>) =>
  ({ resource: T, role: 'terminal.typist', state: 'active', ...over }) as ShareItem;
const ok = (value: ShareItem[]) => ({ state: 'ok', value }) as const;

describe('othersType', () => {
  it('a guest always; the owner only with a share of this terminal that may type and is not over', () => {
    expect(othersType(true, { state: 'loading' }, T)).toBe(true);
    expect(othersType(false, { state: 'loading' }, T)).toBe(false);
    expect(othersType(false, ok([]), T)).toBe(false);
    for (const state of ['invited', 'accepted', 'active'] as const)
      expect(othersType(false, ok([share({ state })]), T)).toBe(true);
    for (const state of [
      'declined',
      'cancelled',
      'invite_expired',
      'revoked',
      'left',
      'expired',
      'ended',
    ] as const)
      expect(othersType(false, ok([share({ state })]), T)).toBe(false);
    expect(othersType(false, ok([share({ role: 'terminal.viewer' })]), T)).toBe(false);
    expect(othersType(false, ok([share({ resource: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9TB' })]), T)).toBe(false);
  });
});
