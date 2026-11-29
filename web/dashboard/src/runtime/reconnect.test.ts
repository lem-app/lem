// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

import { describe, expect, it } from 'vitest';
import { RECONNECT_WINDOW_MS, ReconnectLimiter } from './reconnect';

describe('ReconnectLimiter (N-30)', () => {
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
