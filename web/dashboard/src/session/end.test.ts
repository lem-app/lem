// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MeResponse } from '@/api/types';
import { LATE_MS, SignInEnd, watchEnd } from './end';

const HOURS = 60 * 60_000;
const NOW = 1_800_000_000_000;

beforeEach(() => void vi.useFakeTimers({ now: NOW }));
afterEach(() => void vi.useRealTimers());

function watched() {
  const look = vi.fn();
  const stop = watchEnd(NOW + 12 * HOURS, look);
  return { look, stop };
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

it('looks as the page is shown again: a timer stands still while a computer sleeps', () => {
  const { look, stop } = watched();
  document.dispatchEvent(new Event('visibilitychange'));
  expect(look).toHaveBeenCalledTimes(1);
  stop();
});

it('does not look as the page is hidden', () => {
  const { look, stop } = watched();
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValueOnce('hidden');
  document.dispatchEvent(new Event('visibilitychange'));
  expect(look).not.toHaveBeenCalled();
  stop();
});

it('never looks once it is stopped, though the page is shown again', () => {
  const { look, stop } = watched();
  stop();
  document.dispatchEvent(new Event('visibilitychange'));
  vi.advanceTimersByTime(13 * HOURS);
  expect(look).not.toHaveBeenCalled();
});

describe('the look', () => {
  const HERE = { session_id: 'sd_1' } as MeResponse;
  function page() {
    const asked: ((me: MeResponse | null) => void)[] = [];
    const p = {
      ended: false,
      api: { me: () => new Promise<MeResponse | null>((r) => asked.push(r)), onSignedOut: null },
      signaling: { onClose: () => () => {} },
    };
    const is = { signingOut: false };
    const found = { there: vi.fn(), over: vi.fn() };
    const end = new SignInEnd(p, () => is.signingOut, found);
    return { p, is, asked, found, end };
  }

  it('is taken by its clock from the end on, until that is stopped', () => {
    const { asked, end } = page();
    end.at = NOW + 12 * HOURS;
    const stop = end.start();
    vi.advanceTimersByTime(12 * HOURS - 1);
    expect(asked).toHaveLength(0);
    vi.advanceTimersByTime(1001);
    expect(asked).toHaveLength(1);
    stop?.();
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(HOURS);
    expect(asked).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is not taken on a page that has ended', () => {
    const { p, asked, end } = page();
    p.ended = true;
    void end.look();
    expect(asked).toHaveLength(0);
  });

  it.each([
    ['there', HERE],
    ['over', null],
  ])('whose answer comes after the page has ended finds nothing: %s', async (_, me) => {
    const { p, asked, found, end } = page();
    const look = end.look();
    p.ended = true;
    asked[0]?.(me);
    await look;
    expect(found.there).not.toHaveBeenCalled();
    expect(found.over).not.toHaveBeenCalled();
  });

  it('says when it asked, and not when it heard', async () => {
    const { asked, found, end } = page();
    const look = end.look();
    vi.advanceTimersByTime(HOURS);
    asked[0]?.(HERE);
    await look;
    expect(found.there.mock.calls).toEqual([[HERE, NOW]]);
  });

  it('is not taken while the person signs out, and one from before does not find it over', async () => {
    const { is, asked, found, end } = page();
    const look = end.look();
    is.signingOut = true;
    void end.look();
    expect(asked).toHaveLength(1);
    asked[0]?.(null);
    await look;
    expect(found.over).not.toHaveBeenCalled();
  });

  it('is taken at a refused request again once the one before it is done', async () => {
    const { p, asked, end } = page();
    const look = end.look();
    asked[0]?.(HERE);
    await look;
    (p.api.onSignedOut as (() => void) | null)?.();
    expect(asked).toHaveLength(2);
  });
});
