// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
