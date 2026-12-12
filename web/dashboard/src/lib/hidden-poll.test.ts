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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProblemError } from '@/api/client';
import {
  HIDDEN_BACKOFF_MAX_MS,
  HIDDEN_JITTER_MS,
  HIDDEN_MAX_MS,
  HIDDEN_POLL_MS,
  pollWhileHidden,
  refused,
} from './hidden-poll';

function fakeDoc(state: DocumentVisibilityState) {
  const fns = new Set<() => void>();
  return {
    visibilityState: state,
    addEventListener: (_: string, fn: () => void) => fns.add(fn),
    removeEventListener: (_: string, fn: () => void) => fns.delete(fn),
    set(v: DocumentVisibilityState) {
      this.visibilityState = v;
      for (const fn of fns) fn();
    },
    listeners: () => fns.size,
  };
}

const problem = (status: number) =>
  new ProblemError({ type: 'about:blank', title: 'x', status, code: 'x' } as never);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('pollWhileHidden', () => {
  it('waits HIDDEN_POLL_MS plus its jitter', async () => {
    const doc = fakeDoc('hidden');
    const read = vi.fn(async () => 'ok' as const);
    const stop = pollWhileHidden([read], { doc: doc as never, random: () => 0.5 });
    await vi.advanceTimersByTimeAsync(HIDDEN_POLL_MS + HIDDEN_JITTER_MS / 2 - 1);
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(1);
    stop();
    expect(doc.listeners()).toBe(0);
  });

  it('the backoff stops growing at HIDDEN_BACKOFF_MAX_MS', async () => {
    const doc = fakeDoc('hidden');
    const read = vi.fn(async (): Promise<'ok'> => {
      throw new Error('offline');
    });
    const stop = pollWhileHidden([read], { doc: doc as never, random: () => 0 });
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    const n = read.mock.calls.length;
    await vi.advanceTimersByTimeAsync(HIDDEN_BACKOFF_MAX_MS);
    expect(read).toHaveBeenCalledTimes(n + 1);
    stop();
  });

  it('visible: no reads at all', async () => {
    const doc = fakeDoc('visible');
    const read = vi.fn(async () => 'ok' as const);
    const stop = pollWhileHidden([read], { doc: doc as never });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(read).not.toHaveBeenCalled();
    stop();
  });

  it('[secure] the day hidden is the wall clock: a timer that fires late after a sleep reads nothing', async () => {
    const doc = fakeDoc('visible');
    let wall = 1_000_000;
    const read = vi.fn(async () => 'ok' as const);
    const stop = pollWhileHidden([read], { doc: doc as never, random: () => 0, now: () => wall });
    doc.set('hidden');
    // The machine asleep: one timer, firing a day and more later.
    wall += HIDDEN_MAX_MS + 1;
    await vi.advanceTimersByTimeAsync(HIDDEN_POLL_MS);
    expect(read, '[secure] a read after a day hidden').not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(read, '[secure] a read after a day hidden').not.toHaveBeenCalled();
    // Shown, then hidden again: reads again.
    doc.set('visible');
    doc.set('hidden');
    await vi.advanceTimersByTimeAsync(HIDDEN_POLL_MS);
    expect(read).toHaveBeenCalledTimes(1);
    stop();
  });

  it('[secure] 401 and 403 are refusals; other failures are not', () => {
    expect(refused(problem(401)), '[secure] 401').toBe(true);
    expect(refused(problem(403)), '[secure] 403').toBe(true);
    expect(refused(problem(503))).toBe(false);
    expect(refused(new Error('offline'))).toBe(false);
  });
});
