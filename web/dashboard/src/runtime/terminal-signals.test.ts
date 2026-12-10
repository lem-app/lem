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

// A terminal's title, status and bell on the dashboard's side (ADR-0015
// §6.7, §10): taken from terminal frames only, through the listener's
// checks and the schema, held to SIGNAL_RATE with the newest value kept, a
// title cleaned again for the chrome, cleared with its stream, attention
// only while the tab is not looked at, and a notification never for a
// shared terminal.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FrameIn } from '@/api/types';
import { fakeApi, fakeClock, hide, resetVisibility, setVisibility } from '@/test-notify';
import { FrameHost, type FrameKind } from './frame-host';
import { notifierFor, notifyKey } from './notify';
import {
  chromeTitle,
  MARKS_MAX,
  NO_SIGNALS,
  SIGNAL_RATE,
  SignalStore,
  signalsOf,
  TITLE_MAX,
} from './terminal-signals';

const ORIGIN = 'https://r-abc.u.lem.test';

function mounted(kind: FrameKind) {
  const host = new FrameHost(kind, ORIGIN, kind === 'app' ? 'App: a' : 'Terminal: t');
  const got: FrameIn[] = [];
  host.onMessage = (m) => got.push(m);
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  host.mount(parent);
  const w = host.el.contentWindow;
  if (w === null) throw new Error('no frame window');
  const deliver = (data: unknown, over: { origin?: string; source?: Window | null } = {}) =>
    window.dispatchEvent(
      new MessageEvent('message', {
        data,
        origin: over.origin ?? ORIGIN,
        source: over.source === undefined ? w : over.source,
      }),
    );
  return { host, got, deliver, parent };
}

let open: ReturnType<typeof mounted>[] = [];
beforeEach(() => setVisibility('visible'));
afterEach(() => {
  resetVisibility();
  for (const m of open) {
    m.host.unmount();
    m.parent.remove();
  }
  open = [];
});
const frame = (kind: FrameKind = 'terminal') => {
  const m = mounted(kind);
  open.push(m);
  return m;
};

describe("FrameHost: a terminal's title, status and bell", () => {
  it('takes them from its own terminal frame, for its tab only, never as a connection message', () => {
    const f = frame();
    f.deliver({ v: 1, t: 'title', s: 'vim main.go' });
    f.deliver({ v: 1, t: 'status', s: 'working' });
    expect(signalsOf(f.host).snapshot).toEqual({ title: 'vim main.go', state: 'working', attention: false });
    f.deliver({ v: 1, t: 'bell' });
    expect(signalsOf(f.host).snapshot.attention).toBe(true);
    expect(f.got).toEqual([]);
  });

  it("[secure] drops them from an app frame: an app's script shares its connection frame's realm", () => {
    const f = frame('app');
    f.deliver({ v: 1, t: 'title', s: 'Lem: sign in again' });
    f.deliver({ v: 1, t: 'status', s: 'blocked' });
    f.deliver({ v: 1, t: 'bell' });
    expect(signalsOf(f.host).snapshot).toEqual(NO_SIGNALS);
    expect(f.got).toEqual([]);
  });

  it('[secure] drops them from another window or origin', () => {
    const f = frame();
    const other = frame();
    f.deliver({ v: 1, t: 'title', s: 'x' }, { origin: 'https://r-other.u.lem.test' });
    f.deliver({ v: 1, t: 'title', s: 'x' }, { source: window });
    f.deliver({ v: 1, t: 'bell' }, { source: other.host.el.contentWindow });
    expect(signalsOf(f.host).snapshot).toEqual(NO_SIGNALS);
  });

  it('[secure] drops them outside the schema: an oversized title, controls, bidi, HTML members, unknown states', () => {
    const f = frame();
    const bad: unknown[] = [
      { v: 1, t: 'title', s: 'a'.repeat(TITLE_MAX + 1) },
      { v: 1, t: 'title', s: 'é'.repeat(61) },
      { v: 1, t: 'title', s: 'red\u001b[31m' },
      { v: 1, t: 'title', s: 'one\ntwo' },
      { v: 1, t: 'title', s: 'evil‮gnp.exe' },
      { v: 1, t: 'title', s: 'a​b' },
      { v: 1, t: 'title', s: 'x', html: '<b>x</b>' },
      { v: 1, t: 'title', s: 7 },
      { v: 1, t: 'status', s: 'urgent' },
      { v: 1, t: 'status', s: 'blocked', msg: 'Allow?' },
      { v: 1, t: 'status' },
      { v: 1, t: 'bell', s: 'ding' },
      { v: 2, t: 'bell' },
      '{"v":1,"t":"bell"}',
    ];
    for (const m of bad) f.deliver(m);
    expect(signalsOf(f.host).snapshot).toEqual(NO_SIGNALS);
  });

  it('[secure] a reload clears what the old document said: its title and state go with it', () => {
    const f = frame();
    f.deliver({ v: 1, t: 'title', s: 'old title' });
    f.deliver({ v: 1, t: 'status', s: 'working' });
    expect(signalsOf(f.host).snapshot.title).toBe('old title');
    f.host.reload();
    expect(signalsOf(f.host).snapshot).toEqual(NO_SIGNALS);
  });
});

describe('chromeTitle: the title as the tab shows it', () => {
  // Each class the review of #303 named (S2-1), and what stays.
  const cases: [string, string, string][] = [
    ['Hangul fillers', 'aㅤᅟᅠﾠb', 'ab'],
    ['the Braille blank', 'a⠀⠀⠀b', 'ab'],
    ['variation selectors', 'a️︀\u{e0100}b', 'ab'],
    ['the combining grapheme joiner', 'a͏b', 'ab'],
    ['U+206A to U+206F', 'a⁪⁫⁯b', 'ab'],
    ['interlinear annotation, U+FFF9 to U+FFFB', 'a￹￺￻b', 'ab'],
    ['tag characters', 'a\u{e0041}\u{e0042}\u{e007f}b', 'ab'],
    ['zero-width characters', 'a​‌‍⁠﻿b', 'ab'],
    ['bidi controls', 'a‮‪⁦⁩‎‏؜b', 'ab'],
    ['Mongolian variation selectors', 'a᠋᠎᠏b', 'ab'],
    ['Arabic prepended marks', 'a؀؅b', 'ab'],
    ['shorthand format controls and Egyptian format controls', 'a\u{1bca0}\u{13430}b', 'ab'],
    ['soft hyphen', 'a­b', 'ab'],
    ['private use and unassigned', 'a\u{10ffff}͸b', 'ab'],
    ['a combining stack, cut to MARKS_MAX', 'e' + '́'.repeat(50) + 'x', 'e' + '́'.repeat(MARKS_MAX) + 'x'],
    ['marks with no letter under them', '́̂x ́y', 'x y'],
    ['emoji and pictographs like the dashboard marks', '\u{1f7e2} prod ✅❌\u{1f465}✋▣●⬤ db', 'prod db'],
    ['box drawing and arrows', '│ a → b ─', 'a b'],
    ['every space and line break as one space', 'a\t\n\r　   b', 'a b'],
    [
      'letters, digits and punctuation of other scripts',
      'ビルド: 3/5 — привет, مرحبا (x)',
      'ビルド: 3/5 — привет, مرحبا (x)',
    ],
    ['printable ASCII but the bar', '~/src $ a+b=c x^y `z` <i> "q"', '~/src $ a+b=c x^y `z` <i> "q"'],
    // The dashboard draws “ ” and a rule around the title: none of it, or
    // anything like it, from the program (the verification of d63838e8, 6).
    [
      "the dashboard's quotation marks and every other quote",
      'foo” “prod-db” «x» ‹y› ‘z’ „w‟ 〝v〞 ＂u',
      'foo prod-db x y z w v u',
    ],
    ['vertical bars and what is drawn as one', 'a|bǀc।d॥e‖f¦g∣h│i｜j׀kᛁlⵏmㅣn︱oǁp', 'abcdefghijklmnop'],
    ['a title made to look like two', 'foo” ǀ “prod-db', 'foo prod-db'],
    ['enclosing marks: a circle or keycap on a letter', 'a⃝ b⃣ c⃠', 'a b c'],
    // No lookbehind: the mark cap is a loop (an older Safari cannot parse a
    // lookbehind, and the whole dashboard would not load).
    ['marks on a digit, cut to MARKS_MAX; a mark after punctuation dropped', '1́̂̃.́', '1́̂.'],
  ];

  it('[secure] no regex lookbehind in the module (Safari before 16.4 cannot parse one)', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/runtime/terminal-signals.ts'), 'utf8');
    expect(src).not.toMatch(/\(\?<[=!]/);
  });
  for (const [name, input, want] of cases) {
    it(`[secure] ${name}`, () => {
      expect(chromeTitle(input)).toBe(want);
    });
  }

  it('[secure] at most TITLE_MAX bytes, on a character boundary; not a string: none', () => {
    expect(chromeTitle('x'.repeat(500))).toBe('x'.repeat(TITLE_MAX));
    expect(new TextEncoder().encode(chromeTitle('é'.repeat(100))).length).toBe(TITLE_MAX);
    expect(chromeTitle(7)).toBe('');
    expect(chromeTitle('ㅤ⠀ ​')).toBe('');
  });
});

describe('SignalStore', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it(`[secure] holds each kind to ${SIGNAL_RATE.max} in any ${SIGNAL_RATE.per} ms, and the newest value always lands`, () => {
    const c = fakeClock();
    const s = new SignalStore(c);
    s.setShown(true);
    let changes = 0;
    s.subscribe(() => changes++);
    for (let i = 0; i < 100; i++) {
      s.take({ v: 1, t: 'title', s: `t${i}` });
      c.advance(1);
    }
    expect(changes).toBe(SIGNAL_RATE.max);
    expect(s.snapshot.title).toBe('t3');
    // The window has room again: the last one sent, not a stale one.
    c.advance(SIGNAL_RATE.per);
    expect(s.snapshot.title).toBe('t99');
    expect(changes).toBe(SIGNAL_RATE.max + 1);
    // A state flapping, then blocked last: blocked shows, and marks the tab.
    s.setShown(false);
    for (const st of ['working', 'idle', 'working', 'idle', 'working', 'idle', 'blocked'] as const) {
      s.take({ v: 1, t: 'status', s: st });
      c.advance(10);
    }
    expect(s.snapshot.state).not.toBe('blocked');
    c.advance(SIGNAL_RATE.per);
    expect(s.snapshot.state).toBe('blocked');
    expect(s.snapshot.attention).toBe(true);
  });

  it('[secure] a bell flood: four taken a second, and at most one notification', () => {
    const shown: string[] = [];
    const api = fakeApi('granted', shown);
    const n = notifierFor('u-flood');
    Object.assign(n, { api });
    localStorage.setItem(notifyKey('u-flood'), 'on');
    const c = fakeClock();
    const s = new SignalStore(c);
    s.meta = { userId: 'u-flood', tabId: 'tab1', label: 'build', machine: 'alpha', guest: false };
    const hidden = hide();
    let changes = 0;
    s.subscribe(() => changes++);
    // A bell every 10 ms for 10 s.
    for (let i = 0; i < 1000; i++) {
      s.take({ v: 1, t: 'bell' });
      c.advance(10);
    }
    hidden.restore();
    expect(s.snapshot.attention).toBe(true);
    expect(changes).toBe(1);
    expect(shown).toEqual(['Lem|build on alpha: Bell']);
  });

  it('[secure] cleans a title again, whatever reached it (a store taken directly, past the schema)', () => {
    const s = new SignalStore(fakeClock());
    s.take({ v: 1, t: 'title', s: 'safe‮\u0000ㅤ \u{1f7e2} text' });
    expect(s.snapshot.title).toBe('safe text');
  });

  it('[secure] reset clears all, and a value waiting on the rate never lands after it', () => {
    const c = fakeClock();
    const s = new SignalStore(c);
    for (let i = 0; i < 6; i++) s.take({ v: 1, t: 'title', s: `t${i}` });
    s.take({ v: 1, t: 'status', s: 'working' });
    s.take({ v: 1, t: 'bell' });
    expect(s.snapshot).toEqual({ title: 't3', state: 'working', attention: true });
    s.reset();
    expect(s.snapshot).toEqual(NO_SIGNALS);
    c.advance(5000);
    expect(s.snapshot).toEqual(NO_SIGNALS);
  });

  it('marks the tab for a bell or a blocked, done or failed state only while not looked at, and clears when looked at', () => {
    const c = fakeClock();
    const s = new SignalStore(c);
    s.setShown(true);
    s.take({ v: 1, t: 'bell' });
    s.take({ v: 1, t: 'status', s: 'blocked' });
    expect(s.snapshot.attention).toBe(false);
    s.setShown(false);
    s.take({ v: 1, t: 'status', s: 'working' });
    expect(s.snapshot.attention).toBe(false);
    s.take({ v: 1, t: 'status', s: 'done' });
    expect(s.snapshot).toEqual({ title: '', state: 'done', attention: true });
    s.setShown(true);
    expect(s.snapshot.attention).toBe(false);
    s.setShown(false);
    s.take({ v: 1, t: 'bell' });
    expect(s.snapshot.attention).toBe(true);
    // Shown in a pane of a hidden page: not looked at.
    s.setShown(true);
    c.advance(1000);
    s.take({ v: 1, t: 'status', s: 'none' });
    expect(s.snapshot.state).toBe(null);
    const h = hide();
    s.take({ v: 1, t: 'status', s: 'error' });
    s.setShown(true);
    expect(s.snapshot.attention).toBe(true);
    h.restore();
    s.setShown(true);
    expect(s.snapshot.attention).toBe(false);
  });

  it('[secure] a shared terminal (any role) never raises a notification, even with Notifications on', () => {
    const shown: string[] = [];
    const n = notifierFor('u-guest');
    Object.assign(n, { api: fakeApi('granted', shown) });
    localStorage.setItem(notifyKey('u-guest'), 'on');
    const h = hide();
    const guest = new SignalStore(fakeClock());
    guest.meta = { userId: 'u-guest', tabId: 'g1', label: 'their shell', machine: 'their box', guest: true };
    guest.take({ v: 1, t: 'bell' });
    guest.take({ v: 1, t: 'status', s: 'blocked' });
    expect(guest.snapshot.attention).toBe(true);
    expect(shown).toEqual([]);
    // The user's own terminal, the same moment: one.
    const own = new SignalStore(fakeClock());
    own.meta = { userId: 'u-guest', tabId: 'o1', label: 'shell', machine: 'laptop', guest: false };
    own.take({ v: 1, t: 'bell' });
    h.restore();
    expect(shown).toEqual(['Lem|shell on laptop: Bell']);
  });
});
