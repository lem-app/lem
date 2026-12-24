// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { leavePage } from '@/lib/sharing';
import { forgetPress, pressHolds, pressTrust, takePress } from './trust-press';

const HERE = { session_id: 'sd_a', step_up_fresh: true, short_session: { ends_at: 1_800_000_000_000 } };

let to: string[];
beforeEach(() => {
  sessionStorage.clear();
  to = [];
  vi.spyOn(leavePage, 'to').mockImplementation((url) => void to.push(url));
});
afterEach(() => {
  vi.restoreAllMocks();
  history.replaceState(null, '', '/');
});

function pressed(pathname = '/settings'): string {
  expect(pressTrust(sessionStorage, HERE, pathname)).toBe(true);
  return new URL(to.at(-1) ?? '', location.origin).searchParams.get('return_to') ?? '';
}
const back = (path: string) => {
  history.replaceState(null, '', path);
  return takePress(sessionStorage);
};

describe('a press on Trust', () => {
  // SafeReturnTo (internal/cp/auth/returnto.go) sends '/?…' and any % to Home, and the press would be lost.
  it.each(['/', '/settings', '/machines/m%3A1', '/workspaces/AAAAAAAA/BBBBBBBB'])(
    'on %s is there after the step-up it left for, once, and the person is where they were',
    (path) => {
      const url = pressed(path);
      expect(url).toMatch(/^\/settings\?trust=[0-9a-f-]{36}$/);
      expect(back(url)?.session).toBe('sd_a');
      expect(location.pathname + location.search).toBe(path);
      expect(back(url)).toBeNull();
    },
  );

  it('leaves the rest of the address alone', () => {
    expect(back('/settings?section=sharing&trust=1#x')).toBeNull();
    expect(location.pathname + location.search + location.hash).toBe('/settings?section=sharing#x');
  });

  it.each([
    ['somewhere else', '/'],
    ['where it was, by Back', '/settings'],
    ['with a word of someone else', '/settings?trust=1'],
  ])('is gone once the tab loads %s', (_, path) => {
    const url = pressed();
    expect(back(path)).toBeNull();
    expect(location.search).toBe('');
    expect(back(url)).toBeNull();
  });

  it('is the last one alone', () => {
    const first = pressed();
    const last = pressed();
    expect(back(first)).toBeNull();
    expect(back(last)).toBeNull();
    expect(back(pressed())).not.toBeNull();
  });

  it.each([
    [10 * 60_000 - 1, true],
    [10 * 60_000, false],
    [-1, false],
  ])('%i ms later: %s', (later, good) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const url = pressed();
    clock.mockReturnValue(now + later);
    expect(back(url) !== null).toBe(good);
  });

  it('goes nowhere where it cannot be kept', () => {
    const full = {
      setItem: () => {
        throw new Error('full');
      },
    } as unknown as Storage;
    expect(pressTrust(null, HERE, '/')).toBe(false);
    expect(pressTrust(full, HERE, '/')).toBe(false);
    expect(pressTrust(sessionStorage, {}, '/')).toBe(false);
    expect(to).toEqual([]);
  });

  it('is nothing where what is kept makes no sense, or was forgotten', () => {
    sessionStorage.setItem('lem.trust-press.v1', '{');
    expect(back('/?trust=1')).toBeNull();
    expect(sessionStorage.length).toBe(0);
    const url = pressed();
    forgetPress(sessionStorage);
    expect(back(url)).toBeNull();
  });

  it('holds in the session it was made in, after a step-up, in a browser that is not trusted yet', () => {
    const press = { session: 'sd_a', nonce: 'n', path: '/', at: 0 };
    expect(pressHolds(press, HERE)).toBe(true);
    expect(pressHolds(press, { ...HERE, session_id: 'sd_b' })).toBe(false);
    expect(pressHolds(press, { ...HERE, step_up_fresh: false })).toBe(false);
    expect(pressHolds(press, { session_id: 'sd_a', step_up_fresh: true })).toBe(false);
  });
});
