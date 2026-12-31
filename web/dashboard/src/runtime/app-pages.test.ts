// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { beforeEach, describe, expect, it } from 'vitest';
import { forgetPages, keepPage, pageKey, prunePages, readPage } from './app-pages';

const ORIGIN = `https://a${'g'.repeat(20)}.u.lem.test`;
const KEY = pageKey('u_1', 'pane1', 'app_1');
const read = (raw: string) => {
  sessionStorage.setItem(KEY, raw);
  return readPage(sessionStorage, KEY, ORIGIN);
};
const keys = () => Object.keys(sessionStorage).sort();

beforeEach(() => sessionStorage.clear());

describe('the page an app pane was last on', () => {
  it('comes back as it was kept', () => {
    for (const page of [{ path: '/a?b=1' }, { path: '/a?b=1', hash: '#c#d' }]) {
      keepPage(sessionStorage, KEY, page);
      expect(readPage(sessionStorage, KEY, ORIGIN)).toEqual(page);
    }
    expect(readPage(sessionStorage, pageKey('u_1', 'pane2', 'app_1'), ORIGIN)).toBeUndefined();
    expect(readPage(sessionStorage, pageKey('u_1', 'pane1', 'app_2'), ORIGIN)).toBeUndefined();
  });

  it.each([
    'https://evil.test/',
    '//evil.test/',
    '/\\evil.test/',
    'javascript:alert(1)',
    '',
    'a',
    '#c',
    '/a/../b',
    '/a b',
    '/%zz',
    '/__bb/start',
    `/${'a'.repeat(2048)}`,
    `/a#${'c'.repeat(512)}`,
  ])('is none where what is kept is no page of the app: %s', (raw) => {
    expect(read(raw)).toBeUndefined();
  });

  it('goes with its pane, and at a sign-in with every other user', () => {
    const other = pageKey('u_1', 'pane2', 'app_1');
    const theirs = pageKey('u_2', 'pane1', 'app_1');
    for (const k of [KEY, other, theirs]) keepPage(sessionStorage, k, { path: '/a' });
    sessionStorage.setItem('lem.add', 'x');
    prunePages(sessionStorage, 'u_1', new Set(['pane2']));
    expect(keys()).toEqual([other, theirs, 'lem.add'].sort());
    forgetPages(sessionStorage, 'u_1');
    expect(keys()).toEqual([other, 'lem.add'].sort());
    forgetPages(sessionStorage);
    expect(keys()).toEqual(['lem.add']);
  });
});
