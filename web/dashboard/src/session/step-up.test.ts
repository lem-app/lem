// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { leavePage } from '@/lib/sharing';
import { SAFE_RETURN_TO } from '@/test-utils';
import { stepUp, stepUpFrom, takeTrip } from './step-up';
import { forget } from './waiting';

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

const returnTo = () => new URL(to.at(-1) ?? '', location.origin).searchParams.get('return_to') ?? '';
function left(path = '/machines'): string {
  expect(stepUpFrom(sessionStorage, path)).toBe(true);
  return returnTo();
}
const back = (path: string) => {
  history.replaceState(null, '', path);
  return takeTrip(sessionStorage);
};
const full = {
  setItem: () => {
    throw new Error('full');
  },
} as unknown as Storage;

describe('a step-up', () => {
  it.each(['/', '/?share=resume', '/settings/sharing?confirm=shr_1', '/machines/m%3A1?add=machine'])(
    'from %s comes back to it, by an address the control plane goes back to, once',
    (path) => {
      const url = left(path);
      expect(url).toMatch(SAFE_RETURN_TO);
      expect(back(url)?.path).toBe(path);
      expect(location.pathname + location.search).toBe(path);
      expect(back(url)).toBeNull();
      expect(location.pathname + location.search).toBe('/settings/security');
    },
  );

  it.each([
    ['somewhere else', '/'],
    ['where it was, by Back', '/machines'],
    ['with a word of someone else', '/settings?back=1'],
  ])('is over once the tab loads %s', (_, path) => {
    const url = left();
    expect(back(path)).toBeNull();
    expect(location.pathname + location.search).toBe(path.split('?')[0]);
    expect(back(url)).toBeNull();
  });

  it('that did not succeed is back where it was, and is no trip', () => {
    const url = left('/machines?add=machine');
    expect(back(url.split('?')[0] ?? '')).toBeNull();
    expect(location.pathname + location.search).toBe('/machines?add=machine');
    expect(back(url)).toBeNull();
  });

  it('is the last one alone', () => {
    const first = left();
    const last = left();
    expect(back(first)).toBeNull();
    expect(back(last)).toBeNull();
    expect(back(left())).not.toBeNull();
  });

  it('leaves the rest of the address alone', () => {
    expect(back('/settings?section=sharing&back=1#x')).toBeNull();
    expect(location.pathname + location.search + location.hash).toBe('/settings?section=sharing#x');
  });

  it('where the tab keeps nothing: comes back to the address itself, or does not leave', () => {
    expect(stepUpFrom(null, '/machines')).toBe(false);
    expect(stepUpFrom(full, '/machines')).toBe(false);
    expect(to).toEqual([]);
    stepUp(full, '/machines?add=machine');
    expect(returnTo()).toBe('/machines?add=machine');
  });

  it('is nothing where what is kept makes no sense, leads elsewhere, or was forgotten', () => {
    sessionStorage.setItem('lem.step-up.v1', '{');
    expect(back('/?back=1')).toBeNull();
    expect(sessionStorage.length).toBe(0);
    expect(back(left('//evil.test/'))).toBeNull();
    expect(location.pathname).toBe('/settings/security');
    const url = left();
    forget(sessionStorage, 'trip');
    expect(back(url)).toBeNull();
  });
});
