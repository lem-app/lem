// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { beforeEach, describe, expect, it } from 'vitest';
import { forgetPageKeys, pageKey, pageKeyAt, prunePageKeys } from './app-pages';

const KEY = /^[A-Za-z0-9_-]{22}$/;
const of = (user = 'u_1', pane = 'pane1', app = 'app_1') => pageKey(sessionStorage, user, pane, app);
const kept = () => Object.keys(sessionStorage).sort();

beforeEach(() => sessionStorage.clear());

describe('the key an app pane’s page is kept under', () => {
  it('is the same for one pane, and made at random for each, not from what it is of', () => {
    const keys = [of(), of('u_2'), of('u_1', 'pane2'), of('u_1', 'pane1', 'app_2')];
    expect(of()).toBe(keys[0]);
    for (const k of keys) expect(k).toMatch(KEY);
    expect(new Set(keys).size).toBe(4);
    sessionStorage.clear();
    expect(of()).not.toBe(keys[0]);
  });

  it('is made anew where what is stored is no key, and is none where storage is refused', () => {
    for (const bad of ['', '/setup?token=1', 'A'.repeat(4096)]) {
      sessionStorage.setItem(pageKeyAt('u_1', 'pane1', 'app_1'), bad);
      expect(of()).toMatch(KEY);
    }
    const refuses = {
      getItem: () => null,
      setItem: () => {
        throw new DOMException('full', 'QuotaExceededError');
      },
    } as unknown as Storage;
    expect(pageKey(refuses, 'u_1', 'pane1', 'app_1')).toBeUndefined();
    expect(pageKey(null, 'u_1', 'pane1', 'app_1')).toBeUndefined();
  });

  it('goes with its pane, and at a sign-in with every other user', () => {
    const [mine, other, theirs] = [
      pageKeyAt('u_1', 'pane1', 'app_1'),
      pageKeyAt('u_1', 'pane2', 'app_1'),
      pageKeyAt('u_2', 'pane1', 'app_1'),
    ];
    for (const k of [mine, other, theirs, 'lem.add']) sessionStorage.setItem(k, 'x');
    prunePageKeys(sessionStorage, 'u_1', new Set(['pane2']));
    expect(kept()).toEqual([other, theirs, 'lem.add'].sort());
    forgetPageKeys(sessionStorage, 'u_1');
    expect(kept()).toEqual([other, 'lem.add'].sort());
    forgetPageKeys(sessionStorage);
    expect(kept()).toEqual(['lem.add']);
  });
});
