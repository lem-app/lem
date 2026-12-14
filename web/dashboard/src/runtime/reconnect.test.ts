// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { describe, expect, it } from 'vitest';
import { RECONNECT_WINDOW_MS, ReconnectLimiter } from './reconnect';

describe('ReconnectLimiter', () => {
  it('allows 3 per resource per 5 minutes', () => {
    let now = 1_000_000;
    const l = new ReconnectLimiter(() => now);
    expect([l.take('trm_a'), l.take('trm_a'), l.take('trm_a'), l.take('trm_a')]).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect(l.take('trm_b')).toBe(true);
    now += RECONNECT_WINDOW_MS - 1;
    expect(l.take('trm_a')).toBe(false);
    now += 1;
    expect(l.left('trm_a')).toBe(3);
    expect(l.take('trm_a')).toBe(true);
  });

  it('a refund gives back the last reconnect taken, and only it', () => {
    const l = new ReconnectLimiter(() => 1_000_000);
    l.take('trm_a');
    l.take('trm_a');
    l.refund('trm_a');
    expect(l.left('trm_a')).toBe(2);
    l.refund('trm_a');
    l.refund('trm_a');
    expect(l.left('trm_a')).toBe(3);
    expect(l.left('trm_b')).toBe(3);
  });
});
