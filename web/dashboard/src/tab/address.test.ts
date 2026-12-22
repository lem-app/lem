// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it, vi } from 'vitest';
import { encodeLook } from '@/runtime/look-fragment';
import { DEFAULT_PREFS } from '@/runtime/term-look';
import {
  AT_KEY,
  captureAddress,
  decodeAt,
  encodeAt,
  myAt,
  readAddress,
  readLook,
  reloadedNow,
} from './address';

const I = 'AAAAAAAAAAAAAAAAAAAAAA';
const C = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBA';
const at = (href: string) => {
  const u = new URL(href, 'https://tabcdefghijklmnopqrst.u.lem.test');
  return { pathname: u.pathname, search: u.search, hash: u.hash };
};

describe('the tab address', () => {
  it('is / before anything else, whatever it was loaded at', () => {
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

  it("never takes the keyboard readout's ask for part of an app's path", () => {
    expect(readAddress(at('/?readout=keyboard'))).toEqual({ kind: 'front' });
    expect(readAddress(at('/d/abc?readout=keyboard&from=now-1h'))).toEqual({
      kind: 'deep',
      path: '/d/abc?from=now-1h',
    });
    expect(readAddress(at('/d/abc?from=now-1h&readout=keyboard'))).toEqual({
      kind: 'deep',
      path: '/d/abc?from=now-1h',
    });
    expect(readAddress(at('/?readout=other'))).toEqual({ kind: 'deep', path: '/?readout=other' });
  });

  it('opens / with a fragment alone as the front page, with no interstitial', () => {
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

  it("reads the terminal's or app's name beside the rest of a landing, and lands without one it cannot take", () => {
    const land = `/__lem/tab/land#i=${I}&c=${C}`;
    const b64 = (s: string) => encodeBase64Url(new TextEncoder().encode(s));
    expect(readAddress(at(`${land}&m=${b64('Bücher ✓')}`))).toEqual({
      kind: 'land',
      i: I,
      c: C,
      name: 'Bücher ✓',
    });
    expect(readAddress(at(`${land}&o=off&n=${I}&m=${b64('x')}`))).toMatchObject({
      name: 'x',
      lock: { word: 'off' },
    });
    for (const bad of [b64('a\u202eb'), b64('x'.repeat(65)), 'A', '_w'])
      if (bad.length <= 86)
        expect(readAddress(at(`${land}&m=${bad}`)), bad).toEqual({ kind: 'land', i: I, c: C });
    // The code is burnt still, and a name alone opens nothing.
    expect(readAddress(at(`${land}&x=1&m=${b64('x')}`))).toEqual({ kind: 'land', i: null, c: C });
    expect(readAddress(at(`/__lem/tab/land#m=${b64('x')}`))).toEqual({ kind: 'land', i: null, c: null });
  });

  it('reads the start and land pages only by their own members', () => {
    expect(readAddress(at(`/__lem/tab/start#w=${I}`))).toEqual({ kind: 'start', w: I });
    expect(readAddress(at('/__lem/tab/start'))).toEqual({ kind: 'start', w: null });
    expect(readAddress(at(`/__lem/tab/land#i=${I}&c=${C}`))).toEqual({ kind: 'land', i: I, c: C });
    expect(readAddress(at(`/__lem/tab/land#c=${C}&i=${I}`))).toEqual({ kind: 'land', i: I, c: C });
  });

  it('takes no malformed, doubled or extra fragment member', () => {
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

  it('reads under Lock what the dashboard asks for and answers', () => {
    const start = (h: string) => readAddress(at(`/__lem/tab/start${h}`));
    expect(start(`#w=${I}&k=1`)).toEqual({ kind: 'start', w: I, lock: { r: null } });
    expect(start(`#w=${I}&k=1&r=${I}`)).toEqual({ kind: 'start', w: I, lock: { r: I } });
    for (const h of ['#k=1', `#k=1&r=${I}`, `#w=${I}&r=${I}`, `#w=${I}&k=2`])
      expect(start(h), h).toEqual({ kind: 'start', w: null });
    const land = (h: string) => readAddress(at(`/__lem/tab/land#i=${I}&c=${C}${h}`));
    expect(land(`&d=AQID&n=${I}`)).toEqual({ kind: 'land', i: I, c: C, lock: { n: I, d: 'AQID' } });
    expect(land(`&o=off&n=${I}`)).toEqual({ kind: 'land', i: I, c: C, lock: { n: I, word: 'off' } });
    expect(land(`&o=none&n=${I}`)).toMatchObject({ lock: { n: I, word: 'none' } });
    const largest = 'A'.repeat(32_000);
    expect(land(`&d=${largest}&n=${I}`)).toMatchObject({ i: I, lock: { d: largest } });
  });

  it('takes no answer in part, and burns the code of a broken one however long it is', () => {
    for (const h of [
      '&d=AQID',
      `&n=${I}`,
      `&d=&n=${I}`,
      `&d=AQ*D&n=${I}`,
      `&d=AQID&o=off&n=${I}`,
      `&o=1&n=${I}`,
      `&d=off&n=${I}&n=${I}`,
      `&d=${'A'.repeat(60_000)}&n=${I}`,
      `&d=${'<'.repeat(3_000)}&n=${I}`,
    ])
      expect(readAddress(at(`/__lem/tab/land#i=${I}&c=${C}${h}`)), h.slice(0, 30)).toEqual({
        kind: 'land',
        i: null,
        c: C,
      });
  });

  it('still finds a lone well-formed code in a fragment it refuses, to burn it', () => {
    expect(readAddress(at(`/__lem/tab/land#i=short&c=${C}`))).toEqual({ kind: 'land', i: null, c: C });
    expect(readAddress(at(`/__lem/tab/land#c=${C}`))).toEqual({ kind: 'land', i: null, c: C });
    expect(readAddress(at(`/__lem/tab/land#c=${C}&c=${C}`))).toEqual({ kind: 'land', i: null, c: null });
  });

  it('reads a handed-over look on the start page only, with its w, and the address is / after', () => {
    const p = { ...DEFAULT_PREFS, theme: 'solarized-light', shape: 'bar' as const };
    const look = encodeLook(p);
    const start = at(`/__lem/tab/start#w=${I}&look=${look}`);
    expect(readLook(start)).toEqual(p);
    expect(readAddress(start)).toEqual({ kind: 'start', w: I });
    expect(readAddress(at(`/__lem/tab/start#look=${look}`))).toEqual({ kind: 'start', w: null });
    const replaceState = vi.fn();
    captureAddress(start, { replaceState });
    expect(replaceState).toHaveBeenCalledWith(null, '', '/');
    for (const href of [`/__lem/tab/land#i=${I}&c=${C}&look=${look}`, `/#look=${look}`, `/x#look=${look}`])
      expect(readLook(at(href))).toBeNull();
  });

  it('a malicious look sets no more than a look the user could choose, and none is kept from a bad one', () => {
    const evil = at(
      `/__lem/tab/start#w=${I}&look=2.evil.1.x.y.zz.zz.zz.${btoa('a";}*{x:url(//e)}')}.99.1.1.1.<b>`,
    );
    expect(readLook(evil)).toBeNull();
    const odd = readLook(at(`/__lem/tab/start#look=2.nope.7.nope.nope.....500.150.950.99.bar.`));
    expect(odd).toEqual({ ...DEFAULT_PREFS, lh: 150, shape: 'bar' });
    expect(readAddress(evil)).toEqual({ kind: 'start', w: I });
  });
});

describe("an app tab's #at", () => {
  const raw = encodeURIComponent('/setup?token=1#step-2');

  it('is restored without asking only when it is exactly what this tab wrote', () => {
    expect(readAddress(at(`/#at=${raw}`), raw)).toEqual({
      kind: 'deep',
      path: '/setup?token=1#step-2',
      restore: true,
    });
    for (const mine of [null, '', encodeURIComponent('/setup?token=2#step-2')])
      expect(readAddress(at(`/#at=${raw}`), mine)).toEqual({ kind: 'deep', path: '/setup?token=1#step-2' });
  });

  it('stays in the address only when restored; any other is wiped at once', () => {
    const kept = vi.fn();
    captureAddress(at(`/#at=${raw}`), { replaceState: kept }, raw);
    expect(kept).not.toHaveBeenCalled();
    const wiped = vi.fn();
    expect(captureAddress(at(`/#at=${raw}`), { replaceState: wiped }, null)).toMatchObject({ kind: 'deep' });
    expect(wiped).toHaveBeenCalledWith(null, '', '/');
  });

  it('mixed with any other member is wiped whole and read as today', () => {
    for (const h of [
      `#at=${raw}&c=${C}`,
      `#c=${C}&at=${raw}`,
      `#at=${raw}&i=${I}`,
      `#at=${raw}&w=${I}`,
      `#at=${raw}&at=${raw}`,
    ]) {
      const replaceState = vi.fn();
      expect(captureAddress(at(`/${h}`), { replaceState }, raw), h).toEqual({ kind: 'front' });
      expect(replaceState).toHaveBeenCalledWith(null, '', '/');
    }
    // On the start and land pages it is a member they do not know: as before.
    expect(readAddress(at(`/__lem/tab/start#w=${I}&at=${raw}`), raw)).toEqual({ kind: 'start', w: null });
    expect(readAddress(at(`/__lem/tab/land#i=${I}&c=${C}&at=${raw}`), raw)).toEqual({
      kind: 'land',
      i: null,
      c: C,
    });
  });

  it('names a page of the app by the wire rule, or nothing', () => {
    for (const t of [
      '/__bb/start',
      '/__lem/tab/me',
      '//evil.test/x',
      '/a b',
      `/${'a'.repeat(2048)}`,
      `/#${'a'.repeat(512)}`,
      '/a#b c',
    ]) {
      const r = encodeURIComponent(t);
      expect(decodeAt(r), t).toBeNull();
      expect(readAddress(at(`/#at=${r}`), r), t).toEqual({ kind: 'front' });
    }
    // Only encodeURIComponent's own spelling: nothing else decodes to a page.
    for (const r of ['/setup', '%2fsetup', '%2Fa%3Fb&c', '%2F%zz']) expect(decodeAt(r), r).toBeNull();
    expect(encodeAt('/a?b=1', '#c')).toBe('%2Fa%3Fb%3D1%23c');
    expect(encodeAt('/__bb/x', undefined)).toBeNull();
    expect(encodeAt('/a', '#a b')).toBeNull();
  });
});

describe('the #at this tab wrote', () => {
  const store = (v: string | null) => {
    const m = new Map<string, string>(v === null ? [] : [[AT_KEY, v]]);
    return { getItem: (k: string) => m.get(k) ?? null, removeItem: (k: string) => void m.delete(k), m };
  };
  it('counts on a reload of the tab only, and is dropped on any other load', () => {
    const kept = store('%2Fx');
    expect(myAt(kept, true)).toBe('%2Fx');
    const left = store('%2Fx');
    expect(myAt(left, false)).toBeNull();
    expect(left.m.has(AT_KEY)).toBe(false);
  });
  it('a reload is the navigation record’s word, and nothing else', () => {
    const perf = (type?: string) =>
      ({ getEntriesByType: () => (type === undefined ? [] : [{ type }]) }) as never;
    expect(reloadedNow(perf('reload'))).toBe(true);
    for (const t of ['navigate', 'back_forward', 'prerender', undefined])
      expect(reloadedNow(perf(t))).toBe(false);
    expect(reloadedNow(undefined)).toBe(false);
  });
});
