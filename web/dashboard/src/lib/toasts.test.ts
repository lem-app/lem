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

import { afterEach, describe, expect, it, vi } from 'vitest';
import { TOAST_ACTION_MS, TOAST_MS, ToastStore } from './toasts';

afterEach(() => vi.useRealTimers());

describe('ToastStore', () => {
  it('a note goes by itself; one with an action stays longer; at most four', () => {
    vi.useFakeTimers();
    const t = new ToastStore();
    t.show({ text: 'one' });
    t.show({ text: 'two', action: { label: 'Review', run: () => {} } });
    vi.advanceTimersByTime(TOAST_MS);
    expect(t.getSnapshot().map((x) => x.text)).toEqual(['two']);
    vi.advanceTimersByTime(TOAST_ACTION_MS - TOAST_MS);
    expect(t.getSnapshot()).toEqual([]);
    for (const text of ['a', 'b', 'c', 'd', 'e']) t.show({ text });
    expect(t.getSnapshot().map((x) => x.text)).toEqual(['b', 'c', 'd', 'e']);
    t.dismiss(t.getSnapshot()[0]?.id ?? 0);
    expect(t.getSnapshot()).toHaveLength(3);
    t.close();
  });

  it('sticky stays; one note per key, unless the new one replaces it', () => {
    vi.useFakeTimers();
    const t = new ToastStore();
    t.show({ text: 'went', sticky: true, key: 'k' });
    t.show({ text: 'again', sticky: true, key: 'k' });
    vi.advanceTimersByTime(TOAST_ACTION_MS * 2);
    expect(t.getSnapshot().map((x) => x.text)).toEqual(['went']);
    t.show({ text: 'closed', sticky: true, key: 'k', replace: true });
    expect(t.getSnapshot().map((x) => x.text)).toEqual(['closed']);
    t.close();
  });
});
