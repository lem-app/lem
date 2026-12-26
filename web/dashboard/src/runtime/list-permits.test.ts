// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryStorage, WebLocks } from '@/test-lock';
import { LIST_MIN_MS, LIST_PER_MIN, LIST_PER_TERMINAL, LIST_TERMINAL_MS, ListPermits } from './list-permits';
import { forgetWorkspaces } from './persist';

const signal = new AbortController().signal;
const count = (all: boolean[]) => all.filter(Boolean).length;

// Pages of one browser: they share what it keeps and its locks, and nothing else.
function pages(n: number, storage = memoryStorage(), locks: unknown = new WebLocks()) {
  return Array.from({ length: n }, () => new ListPermits(storage, 'u_1', signal, locks as never));
}

beforeEach(() => void vi.useFakeTimers({ now: 1_700_000_000_000 }));
afterEach(() => void vi.useRealTimers());

async function all(asks: Promise<boolean>[]): Promise<boolean[]> {
  const done = Promise.all(asks);
  await vi.advanceTimersByTimeAsync(1_000);
  return done;
}

describe('ListPermits', () => {
  it('pages that ask at once take no more between them than one may, of a terminal and in a minute', async () => {
    expect(count(await all(pages(6).map((p) => p.take('m/1'))))).toBe(LIST_PER_TERMINAL);
    expect(count(await all(pages(9).map((p, i) => p.take(`m/${i}`))))).toBe(LIST_PER_MIN);
  });

  it('gives more as each has aged, and says when', async () => {
    const [p, q] = pages(2) as [ListPermits, ListPermits];
    const t = Date.now();
    for (let i = 0; i < LIST_PER_TERMINAL; i++) expect(await p.take('m/1')).toBe(true);
    expect(q.look('m/1', t)).toEqual({ used: LIST_PER_TERMINAL, freeAt: t + LIST_TERMINAL_MS });
    for (let i = LIST_PER_TERMINAL; i < LIST_PER_MIN; i++) expect(await q.take('m/2')).toBe(true);
    expect(p.look('m/3', t)).toEqual({ used: 0, freeAt: t + LIST_MIN_MS });
    expect(await p.take('m/3')).toBe(false);
    vi.setSystemTime(t + LIST_MIN_MS);
    expect(await p.take('m/3')).toBe(true);
    expect(await p.take('m/1')).toBe(false);
    vi.setSystemTime(t + LIST_TERMINAL_MS);
    expect(await p.take('m/1')).toBe(true);
  });

  it('a clock set back gives none early, and holds none for longer than its time', async () => {
    const [p] = pages(1) as [ListPermits];
    for (let i = 0; i < LIST_PER_TERMINAL; i++) await p.take('m/1');
    const t = Date.now() - 24 * 60 * 60_000;
    vi.setSystemTime(t);
    expect(await p.take('m/1')).toBe(false);
    expect(p.look('m/1', t).freeAt).toBe(t + LIST_TERMINAL_MS);
  });

  it('gives none where pages could not count together, nor once signed out', async () => {
    const full = Object.assign(memoryStorage(), {
      setItem: () => {
        throw new Error('full');
      },
    });
    const over = new AbortController();
    over.abort();
    for (const p of [
      new ListPermits(null, 'u_1', signal, new WebLocks() as never),
      new ListPermits(full, 'u_1', signal, new WebLocks() as never),
      new ListPermits(memoryStorage(), 'u_1', over.signal, new WebLocks() as never),
      new ListPermits(memoryStorage(), 'u_1', signal, undefined),
    ])
      expect(await p.take('m/1')).toBe(false);
  });

  it('what it keeps stays for the same user, and goes at sign-out', async () => {
    const storage = memoryStorage();
    const [p] = pages(1, storage) as [ListPermits];
    await p.take('m/1');
    const kept = () => Object.keys(storage).length;
    // forgetWorkspaces goes by index.
    Object.defineProperty(storage, 'length', { get: kept, enumerable: false });
    Object.defineProperty(storage, 'key', {
      value: (i: number) => Object.keys(storage)[i] ?? null,
      enumerable: false,
    });
    forgetWorkspaces(storage, 'u_1');
    expect(kept()).toBe(1);
    forgetWorkspaces(storage);
    expect(kept()).toBe(0);
  });
});
