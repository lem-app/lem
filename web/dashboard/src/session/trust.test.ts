// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProblemError } from '@/api/client';
import type { ProblemCode } from '@/api/types';
import { askOnReturn, forgetAsk, forgetNo, owesNo, sayNo, toAsk, trustOf } from './trust';

const SHORT = { short_session: { ends_at: 1_800_000_000_000 } };

beforeEach(() => sessionStorage.clear());

describe('whether this browser is trusted', () => {
  it('a short session is not, and says when it ends', () => {
    expect(trustOf(SHORT)).toEqual({ trusted: false, endsAt: 1_800_000_000_000 });
  });

  it('a long one is', () => {
    expect(trustOf({})).toEqual({ trusted: true });
  });
});

describe('whether to ask', () => {
  const OPEN = { ...SHORT, can_trust: true };

  it('only in the tab that went to sign in, until it is answered', () => {
    expect(toAsk(sessionStorage, OPEN)).toBe(false);
    askOnReturn(sessionStorage);
    expect(toAsk(sessionStorage, OPEN)).toBe(true);
    expect(toAsk(sessionStorage, OPEN), 'a reload asks again').toBe(true);
    forgetAsk(sessionStorage);
    expect(toAsk(sessionStorage, OPEN)).toBe(false);
  });

  it('not once it was answered, here or in another tab', () => {
    askOnReturn(sessionStorage);
    expect(toAsk(sessionStorage, SHORT)).toBe(false);
  });

  it('never in a browser that is trusted already', () => {
    askOnReturn(sessionStorage);
    expect(toAsk(sessionStorage, { can_trust: true })).toBe(false);
  });

  it('not where the tab can keep nothing: the session stays short', () => {
    askOnReturn(null);
    expect(toAsk(null, OPEN)).toBe(false);
  });
});

describe('Not now', () => {
  const HERE = { session_id: 'sd_a' };
  const refused = (status: number, code: ProblemCode) =>
    new ProblemError({ type: 'about:blank', title: code, status, code });
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it.each([
    ['is lost', new TypeError('offline')],
    ['is refused for the moment', refused(429, 'rate_limited')],
    ['meets a control plane that fails', refused(503, 'unavailable')],
  ])('one that %s holds nobody up, and is sent until it is heard', async (_, why) => {
    let calls = 0;
    await sayNo(sessionStorage, HERE, async () => {
      if (++calls < 6) throw why;
    });
    expect(calls).toBe(1);
    expect(owesNo(sessionStorage, HERE)).toBe(true);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(calls).toBe(6);
    expect(owesNo(sessionStorage, HERE)).toBe(false);
  });

  it('is sent for as long as a yes would be taken, where the tab can keep nothing too', async () => {
    const untrust = vi.fn(() => Promise.reject(new TypeError('offline')));
    await sayNo(null, HERE, untrust);
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    const sent = untrust.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(untrust.mock.calls.length).toBeGreaterThan(sent);
  });

  it('signed out is an answer: nothing is sent again, now or as the tab loads', async () => {
    const untrust = vi.fn(() => Promise.reject(refused(401, 'unauthenticated')));
    await sayNo(sessionStorage, HERE, untrust);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(untrust).toHaveBeenCalledTimes(1);
    expect(owesNo(sessionStorage, HERE)).toBe(false);
  });

  it('is never sent to a later sign-in', async () => {
    const untrust = vi.fn(() => Promise.reject(new TypeError('offline')));
    await sayNo(sessionStorage, HERE, untrust);
    expect(owesNo(sessionStorage, { session_id: 'sd_b' })).toBe(false);
    forgetNo(sessionStorage);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(untrust).toHaveBeenCalledTimes(1);
  });
});
