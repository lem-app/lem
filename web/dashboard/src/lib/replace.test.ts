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
import { tabNav } from './own-tab';
import {
  GIVE_UP_MS,
  pageReplace,
  REPLACE_AT_MS,
  replaceUntilGone,
  stopReplacing,
  type ReplaceDeps,
} from './replace';

const LAND = 'https://tqzk3m7yd2c4v5xn6bwa.u.lem.test/__lem/tab/land#i=I&c=C';
const START = 'https://tqzk3m7yd2c4v5xn6bwa.u.lem.test/__lem/tab/start';
const HERE = 'https://app.lem.test/tab/tqzk3m7yd2c4v5xn6bwa';

describe('replaceUntilGone', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    stopReplacing();
    vi.useRealTimers();
  });

  const fake = () => {
    let href = HERE;
    let hide: (() => void) | null = null;
    const replace = vi.fn<(url: string) => void>();
    const d: ReplaceDeps = {
      replace,
      href: () => href,
      setTimeout: (run, ms) => setTimeout(run, ms),
      clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
      onPageHide: (run) => {
        hide = run;
        return () => {
          if (hide === run) hide = null;
        };
      },
    };
    return {
      d,
      replace,
      moveTo: (u: string) => {
        href = u;
      },
      pagehide: () => hide?.(),
      listening: () => hide !== null,
    };
  };

  it('replaces at once, and again at 6, 18 and 42 s while the page stays where it was', () => {
    const f = fake();
    replaceUntilGone(LAND, {}, f.d);
    expect(f.replace).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(REPLACE_AT_MS[0] - 1);
    expect(f.replace).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(f.replace).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(REPLACE_AT_MS[1] - REPLACE_AT_MS[0]);
    expect(f.replace).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(REPLACE_AT_MS[2] - REPLACE_AT_MS[1]);
    expect(f.replace).toHaveBeenCalledTimes(4);
    vi.advanceTimersByTime(3_600_000);
    expect(f.replace).toHaveBeenCalledTimes(4);
    for (const c of f.replace.mock.calls) expect(c).toEqual([LAND]);
  });

  it('the last ask is inside the land code’s 60 s', () => {
    expect(Math.max(...REPLACE_AT_MS)).toBeLessThan(GIVE_UP_MS);
    expect(GIVE_UP_MS).toBeLessThanOrEqual(60_000);
  });

  it('gives up at 60 s while the page stays, and says so once', () => {
    const f = fake();
    const gaveUp = vi.fn();
    replaceUntilGone(LAND, { gaveUp }, f.d);
    vi.advanceTimersByTime(GIVE_UP_MS - 1);
    expect(gaveUp).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(gaveUp).toHaveBeenCalledTimes(1);
    expect(f.listening()).toBe(false);
  });

  it('a move in the same page (a click on the sidebar) stops it: no ask again, no giving up', () => {
    const f = fake();
    const gaveUp = vi.fn();
    replaceUntilGone(LAND, { gaveUp }, f.d);
    vi.advanceTimersByTime(1000);
    f.moveTo('https://app.lem.test/workspace');
    vi.advanceTimersByTime(GIVE_UP_MS);
    expect(f.replace).toHaveBeenCalledTimes(1);
    expect(gaveUp).not.toHaveBeenCalled();
    expect(f.listening()).toBe(false);
  });

  it('pagehide stops it, so a page the bfcache gives back asks nothing', () => {
    const f = fake();
    const gaveUp = vi.fn();
    replaceUntilGone(LAND, { gaveUp }, f.d);
    f.pagehide();
    vi.advanceTimersByTime(GIVE_UP_MS);
    expect(f.replace).toHaveBeenCalledTimes(1);
    expect(gaveUp).not.toHaveBeenCalled();
  });

  it('a second call replaces the first: one chain, never two', () => {
    const f = fake();
    const first = vi.fn();
    replaceUntilGone(LAND, { gaveUp: first }, f.d);
    vi.advanceTimersByTime(3000);
    replaceUntilGone(START, {}, f.d);
    vi.advanceTimersByTime(GIVE_UP_MS);
    expect(f.replace.mock.calls).toEqual([[LAND], [START], [START], [START], [START]]);
    expect(first).not.toHaveBeenCalled();
  });

  it("is the dashboard's bounce to a tab", () => {
    const replace = vi.spyOn(pageReplace, 'replace').mockImplementation(() => {});
    try {
      tabNav.replace(LAND);
      vi.advanceTimersByTime(REPLACE_AT_MS[0]);
      expect(replace.mock.calls).toEqual([[LAND], [LAND]]);
    } finally {
      replace.mockRestore();
    }
  });
});
