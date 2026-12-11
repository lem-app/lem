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
import { pageReplace, REPLACE_AGAIN_MS, REPLACE_TRIES, replaceUntilGone } from './replace';

const URL_ = 'https://tqzk3m7yd2c4v5xn6bwa.u.lem.test/__lem/tab/land#i=I&c=C';

describe('replaceUntilGone', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const deps = () => {
    const replace = vi.fn<(url: string) => void>();
    return { replace, d: { replace, setTimeout: (run: () => void, ms: number) => setTimeout(run, ms) } };
  };

  it('replaces at once, and again while the document stays: after 4 s, then 8 s more, then 16 s more', () => {
    const { replace, d } = deps();
    replaceUntilGone(URL_, d);
    expect(replace).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(REPLACE_AGAIN_MS - 1);
    expect(replace).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(replace).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(2 * REPLACE_AGAIN_MS);
    expect(replace).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(4 * REPLACE_AGAIN_MS);
    expect(replace).toHaveBeenCalledTimes(REPLACE_TRIES);
    for (const c of replace.mock.calls) expect(c).toEqual([URL_]);
  });

  it('stops after REPLACE_TRIES', () => {
    const { replace, d } = deps();
    replaceUntilGone(URL_, d);
    vi.advanceTimersByTime(3_600_000);
    expect(replace).toHaveBeenCalledTimes(REPLACE_TRIES);
  });

  it("is the dashboard's bounce to a tab", () => {
    const replace = vi.spyOn(pageReplace, 'replace').mockImplementation(() => {});
    try {
      tabNav.replace(URL_);
      vi.advanceTimersByTime(REPLACE_AGAIN_MS);
      expect(replace.mock.calls).toEqual([[URL_], [URL_]]);
    } finally {
      replace.mockRestore();
    }
  });
});
