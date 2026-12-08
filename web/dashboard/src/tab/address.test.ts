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

import { describe, expect, it, vi } from 'vitest';
import { captureAddress, readAddress } from './address';

const I = 'AAAAAAAAAAAAAAAAAAAAAA';
const C = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBA';
const at = (href: string) => {
  const u = new URL(href, 'https://tabcdefghijklmnopqrst.u.lem.test');
  return { pathname: u.pathname, search: u.search, hash: u.hash };
};

describe('the tab address (ADR-0014 §6)', () => {
  it('[secure] is / before anything else, whatever it was loaded at', () => {
    for (const href of [
      '/grafana/d/1?x=1#frag',
      `/__lem/tab/land#i=${I}&c=${C}`,
      '/?q',
      '/#x',
      '/__lem/tab/start#w=' + I,
    ]) {
      const replaceState = vi.fn();
      captureAddress(at(href), { replaceState });
      expect(replaceState).toHaveBeenCalledWith(null, '', '/');
    }
    const replaceState = vi.fn();
    captureAddress(at('/'), { replaceState });
    expect(replaceState).not.toHaveBeenCalled();
  });

  it('keeps a deep path and query for the interstitial, never the fragment', () => {
    expect(readAddress(at('/d/abc?from=now-1h#panel=2'))).toEqual({
      kind: 'deep',
      path: '/d/abc?from=now-1h',
    });
    expect(readAddress(at('/?x=1'))).toEqual({ kind: 'deep', path: '/?x=1' });
  });

  it('opens / with a fragment alone as the front page, with no interstitial (S3-5)', () => {
    expect(readAddress(at('/#only-a-fragment'))).toEqual({ kind: 'front' });
    expect(readAddress(at('/#'))).toEqual({ kind: 'front' });
    expect(readAddress(at('/?#x'))).toEqual({ kind: 'front' });
  });

  it("opens the front page for / and Lem's own paths", () => {
    for (const p of [
      '/',
      '/__lem/tab/me',
      '/__lem',
      '/__bb/start',
      '/__BB/term',
      '/__bitbang__/x.js',
      '/__lem/tab/tab.html',
    ])
      expect(readAddress(at(p))).toEqual({ kind: 'front' });
  });

  it('reads the start and land pages only by their own members', () => {
    expect(readAddress(at(`/__lem/tab/start#w=${I}`))).toEqual({ kind: 'start', w: I });
    expect(readAddress(at('/__lem/tab/start'))).toEqual({ kind: 'start', w: null });
    expect(readAddress(at(`/__lem/tab/land#i=${I}&c=${C}`))).toEqual({ kind: 'land', i: I, c: C });
    expect(readAddress(at(`/__lem/tab/land#c=${C}&i=${I}`))).toEqual({ kind: 'land', i: I, c: C });
  });

  it('[secure] takes no malformed, doubled or extra fragment member', () => {
    for (const h of [`#w=${I}&w=${I}`, `#w=${I}&x=1`, '#w=short', `#w=${I}=`, `#W=${I}`, `#w=${I}&`])
      expect(readAddress(at(`/__lem/tab/start${h}`))).toEqual({ kind: 'start', w: null });
    for (const h of [
      `#i=${I}&i=${I}&c=${C}`,
      `#i=${I}`,
      `#i=${I}&c=${C}&w=${I}`,
      `#i=short&c=${C}`,
      `#i=${I}&c=${C}x`,
    ])
      expect(readAddress(at(`/__lem/tab/land${h}`))).toMatchObject({ kind: 'land', i: null });
  });

  it('[secure] still finds a lone well-formed code in a fragment it refuses, to burn it', () => {
    expect(readAddress(at(`/__lem/tab/land#i=short&c=${C}`))).toEqual({ kind: 'land', i: null, c: C });
    expect(readAddress(at(`/__lem/tab/land#c=${C}`))).toEqual({ kind: 'land', i: null, c: C });
    expect(readAddress(at(`/__lem/tab/land#c=${C}&c=${C}`))).toEqual({ kind: 'land', i: null, c: null });
  });
});
