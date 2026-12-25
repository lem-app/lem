// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { beforeEach, expect, it } from 'vitest';
import { forget, keep, read, take } from './waiting';

beforeEach(() => sessionStorage.clear());

it.each([
  ['ask', 'lem.trust-ask.v1'],
  ['no', 'lem.trust-no.v1'],
  ['trip', 'lem.step-up.v1'],
] as const)('%s is under the name an earlier page of the tab gave it, and is taken once', (what, key) => {
  expect(keep(sessionStorage, what, 'x')).toBe(true);
  expect({ ...sessionStorage }).toEqual({ [key]: 'x' });
  expect(read(sessionStorage, what)).toBe('x');
  expect(take(sessionStorage, what)).toBe('x');
  expect(take(sessionStorage, what)).toBeNull();
  keep(sessionStorage, what, 'y');
  forget(sessionStorage, what);
  expect(sessionStorage.length).toBe(0);
});

it('a tab that refuses its storage keeps nothing, and says so', () => {
  const refuse = () => {
    throw new Error('refused');
  };
  const none = { getItem: refuse, setItem: refuse, removeItem: refuse } as unknown as Storage;
  for (const tab of [null, none]) {
    expect(keep(tab, 'no', 'x')).toBe(false);
    expect(take(tab, 'no')).toBeNull();
  }
});
