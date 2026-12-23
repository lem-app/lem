// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LATE_MS, watchEnd } from './end';

const HOURS = 60 * 60_000;
const NOW = 1_800_000_000_000;

beforeEach(() => void vi.useFakeTimers({ now: NOW }));
afterEach(() => void vi.useRealTimers());

function watched() {
  const look = vi.fn();
  const closes = new Set<(code: number, reopens: boolean) => void>();
  const stop = watchEnd(NOW + 12 * HOURS, look, {
    onClose: (fn) => {
      closes.add(fn);
      return () => closes.delete(fn);
    },
  });
  return { look, stop, close: (code: number) => closes.forEach((fn) => fn(code, false)) };
}

it('looks at the end and not before, then at a slow beat while the session is still there', () => {
  const { look, stop } = watched();
  vi.advanceTimersByTime(12 * HOURS - 1);
  expect(look).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1001);
  expect(look).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(LATE_MS * 3);
  expect(look).toHaveBeenCalledTimes(4);
  stop();
  vi.advanceTimersByTime(HOURS);
  expect(look).toHaveBeenCalledTimes(4);
});

it('looks as the server signs it out, and not at any other close', () => {
  const { look, stop, close } = watched();
  close(1006);
  expect(look).not.toHaveBeenCalled();
  close(4001);
  expect(look).toHaveBeenCalledTimes(1);
  stop();
  close(4001);
  expect(look).toHaveBeenCalledTimes(1);
});

it('looks as the page is shown again: a timer stands still while a computer sleeps', () => {
  const { look, stop } = watched();
  document.dispatchEvent(new Event('visibilitychange'));
  expect(look).toHaveBeenCalledTimes(1);
  stop();
});
