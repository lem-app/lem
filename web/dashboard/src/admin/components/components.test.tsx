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
import { layout } from './AdminBars';
import { nextSort, rangeText } from './DataTable';

describe('AdminBars', () => {
  it('anchors bars to the baseline, the tallest the full height', () => {
    const g = layout([0, 5, 10], 300, 100);
    expect(g.map((b) => b.h)).toEqual([0, 50, 100]);
    expect(g.map((b) => b.y + b.h)).toEqual([100, 100, 100]);
    expect(g[1]?.x).toBe(101);
    expect(g[1]?.w).toBe(98);
  });
});

describe('DataTable sort state', () => {
  it('flips the order on the sorted column and starts others at their first order', () => {
    expect(nextSort({ key: 'created', order: 'desc' }, 'created')).toEqual({ key: 'created', order: 'asc' });
    expect(nextSort({ key: 'created', order: 'asc' }, 'created')).toEqual({ key: 'created', order: 'desc' });
    expect(nextSort({ key: 'created', order: 'asc' }, 'relay')).toEqual({ key: 'relay', order: 'desc' });
    expect(nextSort(null, 'version', 'asc')).toEqual({ key: 'version', order: 'asc' });
  });

  it('writes the range shown', () => {
    expect(rangeText(0, 50, 312)).toBe('1-50 of 312');
    expect(rangeText(300, 12, 312)).toBe('301-312 of 312');
    expect(rangeText(0, 0, 0)).toBe('0 of 0');
  });
});
