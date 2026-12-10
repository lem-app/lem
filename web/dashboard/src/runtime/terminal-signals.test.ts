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
// checks and the schema, held to SIGNAL_RATE, a title cleaned again,
// attention only while the tab is not looked at, and a notification never
// for a shared terminal.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FrameIn } from '@/api/types';
import { fakeApi, hide, resetVisibility, setVisibility } from '@/test-notify';
import { FrameHost, type FrameKind } from './frame-host';
import { notifierFor, notifyKey } from './notify';
import { cleanTitle, NO_SIGNALS, SIGNAL_RATE, SignalStore, signalsOf, TITLE_MAX } from './terminal-signals';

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
});

describe('SignalStore', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it(`[secure] holds each kind to ${SIGNAL_RATE.max} in any ${SIGNAL_RATE.per} ms, whatever the frame sends`, () => {
    const s = new SignalStore();
    s.setShown(true);
    let changes = 0;
    s.subscribe(() => changes++);
    for (let i = 0; i < 100; i++) s.take({ v: 1, t: 'title', s: `t${i}` }, i);
    expect(s.snapshot.title).toBe('t3');
    expect(changes).toBe(SIGNAL_RATE.max);
    // A second later, four more.
    for (let i = 0; i < 100; i++) s.take({ v: 1, t: 'title', s: `u${i}` }, 1000 + i);
    expect(s.snapshot.title).toBe('u3');
    // States, the same.
    const states = ['working', 'idle', 'working', 'idle', 'working', 'blocked'] as const;
    states.forEach((st, i) => s.take({ v: 1, t: 'status', s: st }, 2000 + i));
    expect(s.snapshot.state).toBe('idle');
  });

  it('[secure] a bell flood: four taken a second, and at most one notification', async () => {
    const shown: string[] = [];
    const api = fakeApi('granted', shown);
    const n = notifierFor('u-flood');
    Object.assign(n, { api });
    localStorage.setItem(notifyKey('u-flood'), 'on');
    const s = new SignalStore();
    s.meta = { userId: 'u-flood', tabId: 'tab1', label: 'build', machine: 'alpha', guest: false };
    const hidden = hide();
    let changes = 0;
    s.subscribe(() => changes++);
    // A bell every 10 ms for 10 s.
    for (let i = 0; i < 1000; i++) s.take({ v: 1, t: 'bell' }, i * 10);
    hidden.restore();
    expect(s.snapshot.attention).toBe(true);
    expect(changes).toBe(1);
    expect(shown).toEqual(['Lem|build on alpha: Bell']);
  });

  it('[secure] cleans a title again: whatever reached it, text with no control or bidi character, one line, at most 120 bytes', () => {
    expect(cleanTitle('a‮b\u0007c\n⁦d')).toBe('abc d');
    expect(cleanTitle('x'.repeat(500))).toBe('x'.repeat(TITLE_MAX));
    expect(new TextEncoder().encode(cleanTitle('é'.repeat(100))).length).toBe(120);
    expect(cleanTitle(7)).toBe('');
    // Taken directly, past the schema (a store's own guard).
    const s = new SignalStore();
    s.take({ v: 1, t: 'title', s: 'safe‮\u0000 text' }, 0);
    expect(s.snapshot.title).toBe('safe text');
  });

  it('marks the tab for a bell or a blocked, done or failed state only while not looked at, and clears when looked at', () => {
    const s = new SignalStore();
    s.setShown(true);
    s.take({ v: 1, t: 'bell' }, 0);
    s.take({ v: 1, t: 'status', s: 'blocked' }, 0);
    expect(s.snapshot.attention).toBe(false);
    s.setShown(false);
    s.take({ v: 1, t: 'status', s: 'working' }, 1000);
    expect(s.snapshot.attention).toBe(false);
    s.take({ v: 1, t: 'status', s: 'done' }, 2000);
    expect(s.snapshot).toEqual({ title: '', state: 'done', attention: true });
    s.setShown(true);
    expect(s.snapshot.attention).toBe(false);
    s.setShown(false);
    s.take({ v: 1, t: 'bell' }, 3000);
    expect(s.snapshot.attention).toBe(true);
    // Shown in a pane of a hidden page: not looked at.
    s.setShown(true);
    s.take({ v: 1, t: 'status', s: 'none' }, 4000);
    expect(s.snapshot.state).toBe(null);
    const h = hide();
    s.take({ v: 1, t: 'status', s: 'error' }, 5000);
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
    const guest = new SignalStore();
    guest.meta = { userId: 'u-guest', tabId: 'g1', label: 'their shell', machine: 'their box', guest: true };
    guest.take({ v: 1, t: 'bell' }, 0);
    guest.take({ v: 1, t: 'status', s: 'blocked' }, 0);
    expect(guest.snapshot.attention).toBe(true);
    expect(shown).toEqual([]);
    // The user's own terminal, the same moment: one.
    const own = new SignalStore();
    own.meta = { userId: 'u-guest', tabId: 'o1', label: 'shell', machine: 'laptop', guest: false };
    own.take({ v: 1, t: 'bell' }, 0);
    h.restore();
    expect(shown).toEqual(['Lem|shell on laptop: Bell']);
  });
});
