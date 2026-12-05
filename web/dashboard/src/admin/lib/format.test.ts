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
import {
  allowance,
  bytes,
  count,
  dayLabel,
  duration,
  monthLabel,
  percent,
  plural,
  relative,
  shortId,
  utc,
  utcClock,
  utcShort,
} from './format';

const T = Date.UTC(2026, 11, 2, 9, 14, 3); // 2 Dec 2026 09:14:03 UTC

describe('admin formatters', () => {
  it('writes times in UTC, whatever the browser zone', () => {
    expect(utc(T)).toBe('2 Dec 2026, 09:14:03 UTC');
    expect(utcShort(T)).toBe('2 Dec 09:14:03');
    expect(utcClock(T)).toBe('09:14:03 UTC');
  });

  it('writes relative times both ways', () => {
    expect(relative(T, T + 10_000)).toBe('just now');
    expect(relative(T, T + 3 * 60_000)).toBe('3 min ago');
    expect(relative(T, T + 5 * 3_600_000)).toBe('5 h ago');
    expect(relative(T, T + 2 * 86_400_000)).toBe('2 d ago');
    expect(relative(T + 6 * 86_400_000, T)).toBe('in 6 d');
    expect(relative(T + 10_000, T)).toBe('in under a minute');
  });

  it('writes durations as people say them', () => {
    expect(duration(45)).toBe('45 s');
    expect(duration(600)).toBe('10 min');
    expect(duration(7200)).toBe('2 h');
    expect(duration(7 * 86400)).toBe('7 d');
    expect(duration(90)).toBe('90 s');
  });

  it('labels days and months', () => {
    expect(dayLabel('2026-12-03')).toBe('3 Dec');
    expect(dayLabel('nonsense')).toBe('nonsense');
    expect(monthLabel('2026-12')).toBe('December 2026');
    expect(monthLabel('2026-12', true)).toBe('Dec');
    expect(monthLabel('2026-13')).toBe('2026-13');
  });

  it('counts bytes in powers of ten', () => {
    expect(bytes(0)).toBe('0 B');
    expect(bytes(999)).toBe('999 B');
    expect(bytes(1000)).toBe('1 kB');
    expect(bytes(1234)).toBe('1.2 kB');
    expect(bytes(182_000_000_000)).toBe('182 GB');
    expect(bytes(1_500_000_000_000)).toBe('1.5 TB');
    expect(bytes(-5)).toBe('0 B');
  });

  it('writes a relay allowance, -1 as unlimited', () => {
    expect(allowance(-1)).toBe('unlimited');
    expect(allowance(20_000_000_000)).toBe('20 GB');
    expect(allowance(0)).toBe('0 B');
  });

  it('writes counts, shares and plurals', () => {
    expect(count(1204)).toBe('1,204');
    expect(percent(0.834)).toBe('83%');
    expect(percent(0.001)).toBe('<1%');
    expect(percent(0)).toBe('0%');
    expect(percent(Number.NaN)).toBe('–');
    expect(plural(1, 'machine')).toBe('1 machine');
    expect(plural(1200, 'machine')).toBe('1,200 machines');
    expect(plural(0, 'entry', 'entries')).toBe('0 entries');
  });

  it('shortens long ids only', () => {
    expect(shortId('u_01JEXAMPLEQ3')).toBe('u_01JEX…Q3');
    expect(shortId('u_1')).toBe('u_1');
  });
});
