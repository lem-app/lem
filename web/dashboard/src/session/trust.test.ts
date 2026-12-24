// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProblemError } from '@/api/client';
import type { MeResponse, ProblemCode } from '@/api/types';
import { askOnReturn, owesNo, sayNo, toAsk, trustOf } from './trust';
import { forget } from './waiting';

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
  const HERE = { session_id: 'sd_a', ...SHORT };

  it('only in the tab that went to sign in, until it is answered', () => {
    expect(toAsk(sessionStorage, HERE)).toBe(false);
    askOnReturn(sessionStorage);
    expect(toAsk(sessionStorage, HERE)).toBe(true);
    expect(toAsk(sessionStorage, HERE), 'a reload asks again').toBe(true);
    forget(sessionStorage, 'ask');
    expect(toAsk(sessionStorage, HERE)).toBe(false);
  });

  it('not where the person came back without signing in', () => {
    askOnReturn(sessionStorage, 'sd_a');
    expect(toAsk(sessionStorage, HERE)).toBe(false);
    expect(toAsk(sessionStorage, { ...HERE, session_id: 'sd_b' })).toBe(true);
  });

  it('never in a browser that is trusted already', () => {
    askOnReturn(sessionStorage);
    expect(toAsk(sessionStorage, { session_id: 'sd_a' })).toBe(false);
  });

  it('not where the tab can keep nothing: the session stays short', () => {
    askOnReturn(null);
    expect(toAsk(null, HERE)).toBe(false);
  });
});

describe('Not now', () => {
  const HERE = { session_id: 'sd_a', step_up_fresh: false, ...SHORT };
  const STEPPED_UP = { ...HERE, step_up_fresh: true };
  const LONG = { session_id: 'sd_a', step_up_fresh: true };
  const refused = (status: number, code: ProblemCode) =>
    new ProblemError({ type: 'about:blank', title: code, status, code });
  const offline = new TypeError('offline');

  // The control plane: each untrust meets the next answer, the last of them for ever.
  function world(...answers: (Error | null)[]) {
    const w = {
      session: HERE as Partial<MeResponse> | null,
      sent: 0,
      late: 0,
      say: (tab: Storage | null = sessionStorage, at: Parameters<typeof sayNo>[1] = HERE) =>
        sayNo(tab, at, w.api, () => void w.late++),
      api: {
        me: async () => w.session as MeResponse | null,
        untrustBrowser: async () => {
          const e = answers[Math.min(w.sent++, answers.length - 1)] ?? null;
          if (e !== null) throw e;
        },
      },
    };
    return w;
  }
  const wait = (minutes: number) => vi.advanceTimersByTimeAsync(minutes * 60_000);

  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it.each([
    ['is lost', offline],
    ['is refused for the moment', refused(429, 'rate_limited')],
    ['meets a control plane that fails', refused(503, 'unavailable')],
  ])('one that %s holds nobody up, and is sent until it is heard', async (_, why) => {
    const w = world(why, why, why, why, why, null);
    await w.say();
    expect(w.sent).toBe(1);
    expect(owesNo(sessionStorage, HERE)).toBe(true);
    await wait(20);
    expect(w.sent).toBe(6);
    expect(w.late, 'the page is not told').toBe(1);
    expect(owesNo(sessionStorage, HERE)).toBe(false);
  });

  const full = {
    getItem: () => null,
    setItem: () => {
      throw new Error('full');
    },
  } as unknown as Storage;

  it.each([
    ['keep nothing', null],
    ['keep no more', full],
  ])('is sent for as long as a yes would be taken, where the tab can %s too', async (_, tab) => {
    const w = world(offline);
    await w.say(tab);
    await wait(9);
    const sent = w.sent;
    await wait(1);
    expect(w.sent).toBeGreaterThan(sent);
  });

  it('signed out is the end of it: nothing is sent again, now or as the tab loads', async () => {
    const w = world(refused(401, 'unauthenticated'));
    w.session = null;
    await w.say();
    await wait(20);
    expect(w.sent).toBe(1);
    expect(owesNo(sessionStorage, HERE)).toBe(false);
  });

  it.each(['unauthenticated', 'reauth_required'] as const)(
    "another tab's Trust came first (401 %s): the session is still there, and is told again at once",
    async (code) => {
      const w = world(refused(401, code), null);
      w.session = LONG;
      await w.say();
      expect(w.sent).toBe(2);
      expect(owesNo(sessionStorage, HERE)).toBe(false);
    },
  );

  it('refused over and over in a session that is still there: still owed', async () => {
    const w = world(refused(401, 'unauthenticated'), refused(401, 'unauthenticated'), null);
    w.session = LONG;
    await w.say();
    expect(w.sent).toBe(2);
    expect(owesNo(sessionStorage, LONG)).toBe(true);
    await wait(1);
    expect(w.sent).toBe(3);
  });

  it('is never sent to a later sign-in', async () => {
    const w = world(offline);
    await w.say();
    const later = { ...HERE, session_id: 'sd_b' };
    expect(owesNo(sessionStorage, later)).toBe(false);
    w.session = later;
    await wait(20);
    expect(w.sent).toBe(1);
  });

  it('is not sent once the person has stepped up since: that would take back what they signed in for', async () => {
    const w = world(offline, null);
    await w.say();
    expect(owesNo(sessionStorage, STEPPED_UP), 'as the tab comes back').toBe(false);
    w.session = STEPPED_UP;
    await wait(20);
    expect(w.sent, 'by a page still there').toBe(1);
  });

  it('is sent where the person left for a step-up and came back without one', async () => {
    const w = world(offline);
    await w.say();
    expect(owesNo(sessionStorage, HERE)).toBe(true);
  });

  it('is not sent by a page that Back brings to life after the tab took a later Trust', async () => {
    const w = world(offline, null);
    await w.say(sessionStorage, STEPPED_UP);
    w.session = LONG;
    forget(sessionStorage, 'no');
    await wait(20);
    expect(w.sent).toBe(1);
  });

  it('said after a step-up it is about that one: sent, and once heard never again', async () => {
    const w = world(offline, null);
    w.session = STEPPED_UP;
    await w.say(sessionStorage, STEPPED_UP);
    expect(owesNo(sessionStorage, STEPPED_UP)).toBe(true);
    await wait(20);
    expect(w.sent).toBe(2);
    expect(owesNo(sessionStorage, STEPPED_UP)).toBe(false);
  });
});
