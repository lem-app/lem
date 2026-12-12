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

// The dashboard's listener for a frame (ADR-0003 §4): a message is taken
// only from exactly that frame's window and origin, in the wire schema
// (lem-wire.js acceptFrameEvent over the generated frame contract), and only
// a frame→D type. Here for a view frame's two messages (ADR-0010 §16 item
// 19): view_size and stream_end.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FrameIn } from '@/api/types';
import { FocusGuard, POLL_MS } from './focus-guard';
import { dropWaitingGive, FrameHost, GIVE_WAIT_MS, type FrameKind } from './frame-host';

const ORIGIN = 'https://h-abc.u.lem.test';
const CID = 'AAAAAAAAAAAAAAAAAAAAAA';

function mounted(kind: FrameKind = 'terminal') {
  const host = new FrameHost(kind, ORIGIN, kind === 'app' ? 'App: a' : 'Terminal: t');
  const got: FrameIn[] = [];
  host.onMessage = (m) => got.push(m);
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  host.mount(parent);
  const w = host.el.contentWindow;
  if (w === null) throw new Error('no frame window');
  /** A message as the browser delivers it to D's window. */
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
afterEach(() => {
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
/** The frame's init, as the connection sends it once the frame is up. */
const INIT = {
  v: 1,
  t: 'init',
  kind: 'terminal',
  user_id: 'u',
  machine_id: 'm',
  resource_id: 'r',
} as const;
const inited = () => {
  const m = frame();
  m.host.post(INIT);
  return m;
};

describe("FrameHost: a view frame's view_size and stream_end", () => {
  it('takes both, exactly as the contract has them, from its own frame', () => {
    const f = frame();
    f.deliver({ v: 1, t: 'view_size', cid: CID, cols: 132, rows: 50 });
    f.deliver({ v: 1, t: 'stream_end', cid: CID, reason: 'refused' });
    f.deliver({ v: 1, t: 'stream_end', cid: CID, reason: 'ended' });
    expect(f.got.map((m) => m.t)).toEqual(['view_size', 'stream_end', 'stream_end']);
  });

  it('[secure] refuses them from another window or another origin', () => {
    const f = frame();
    const other = frame();
    const ok = { v: 1, t: 'view_size', cid: CID, cols: 80, rows: 24 };
    f.deliver(ok, { origin: 'https://h-other.u.lem.test' });
    f.deliver(ok, { origin: location.origin });
    f.deliver(ok, { source: window });
    f.deliver(ok, { source: other.host.el.contentWindow });
    f.deliver({ v: 1, t: 'stream_end', cid: CID, reason: 'ended' }, { source: null });
    expect(f.got).toEqual([]);
    // The one from the other frame's window went to that frame's tab only.
    expect(other.got).toEqual([ok]);
  });

  it('[secure] refuses them outside the schema: unknown members, bad numbers, other reasons, bad cid', () => {
    const f = frame();
    const bad: unknown[] = [
      { v: 1, t: 'view_size', cid: CID, cols: 80, rows: 24, title: '<img src=x onerror=alert(1)>' },
      { v: 1, t: 'view_size', cid: CID, cols: 1, rows: 24 },
      { v: 1, t: 'view_size', cid: CID, cols: 80, rows: 1001 },
      { v: 1, t: 'view_size', cid: CID, cols: 80.5, rows: 24 },
      { v: 1, t: 'view_size', cid: CID, cols: '80', rows: 24 },
      { v: 1, t: 'view_size', cid: CID, cols: 80 },
      { v: 1, t: 'view_size', cid: 'not a cid', cols: 80, rows: 24 },
      { v: 2, t: 'view_size', cid: CID, cols: 80, rows: 24 },
      { v: 1, t: 'stream_end', cid: CID, reason: 'reset' },
      { v: 1, t: 'stream_end', cid: CID, reason: 'ended', message: 'the owner says hi' },
      { v: 1, t: 'stream_end', cid: CID },
      { v: 1, t: 'stream_end', reason: 'ended' },
      '{"v":1,"t":"stream_end","cid":"AAAAAAAAAAAAAAAAAAAAAA","reason":"ended"}',
      null,
    ];
    for (const m of bad) f.deliver(m);
    expect(f.got).toEqual([]);
  });

  it('[secure] a D→frame message posted back by the frame is not taken', () => {
    const f = frame();
    f.deliver({ v: 1, t: 'close', cid: CID, reason: 'user' });
    f.deliver({ v: 1, t: 'prepare' });
    expect(f.got).toEqual([]);
  });

  it('[secure] taking them posts nothing to the frame', () => {
    const f = frame();
    const w = f.host.el.contentWindow;
    if (w === null) throw new Error('no frame window');
    const post = vi.spyOn(w, 'postMessage');
    f.deliver({ v: 1, t: 'view_size', cid: CID, cols: 132, rows: 50 });
    f.deliver({ v: 1, t: 'stream_end', cid: CID, reason: 'ended' });
    expect(f.got).toHaveLength(2);
    expect(post).not.toHaveBeenCalled();
  });
});

describe('FrameHost and the keys (runtime/focus-guard.ts)', () => {
  it('[secure] a frame is out of the Tab order: Tab never moves the keys from one frame into the next', () => {
    const f = frame();
    expect(f.host.el.tabIndex).toBe(-1);
    expect(f.host.el.getAttribute('tabindex')).toBe('-1');
  });

  it('[secure] focus() focuses the frame’s window and asks the frame to take the keys; never the frame element (ADR-0015 §6)', () => {
    const f = inited();
    const w = f.host.el.contentWindow;
    if (w === null) throw new Error('no frame window');
    const post = vi.spyOn(w, 'postMessage');
    const focus = vi.spyOn(f.host.el, 'focus');
    const wfocus = vi.spyOn(w, 'focus');
    f.host.focus();
    expect(post, '[secure] the frame was not asked to take the keys').toHaveBeenCalledWith(
      { v: 1, t: 'focus' },
      ORIGIN,
    );
    // Chromium lets a frame focus itself late after the user's press only so
    // (measured).
    expect(wfocus, '[secure] the frame’s window was not focused').toHaveBeenCalled();
    // D's own iframe.focus() leaves the keys where a sibling can take them
    // unseen (Chromium, WebKit: measured).
    expect(focus, '[secure] D focused the frame element').not.toHaveBeenCalled();
  });

  it('a terminal’s keys message goes to onKeys, not onMessage; rearm() sends focus alone, and nothing before init (ADR-0015 §6.6)', () => {
    const f = frame();
    const keys: boolean[] = [];
    f.host.onKeys = (has) => keys.push(has);
    f.deliver({ v: 1, t: 'keys', has: true });
    f.deliver({ v: 1, t: 'keys', has: false });
    f.deliver({ v: 1, t: 'keys', has: 'yes' });
    f.deliver({ v: 1, t: 'keys', has: true }, { origin: 'https://h-other.u.lem.test' });
    expect(keys).toEqual([true, false]);
    expect(f.got).toEqual([]);
    const w = f.host.el.contentWindow;
    if (w === null) throw new Error('no frame window');
    const post = vi.spyOn(w, 'postMessage');
    const wfocus = vi.spyOn(w, 'focus');
    f.host.rearm();
    expect(post).not.toHaveBeenCalled();
    f.host.post(INIT);
    f.host.rearm();
    expect(post.mock.calls.map((c) => (c[0] as { t: string }).t)).toEqual(['init', 'focus']);
    // No new give: the guard's account of who has the keys stays as it was.
    expect(wfocus).not.toHaveBeenCalled();
  });

  it('a terminal’s focus_out goes to onFocusOut, never onMessage (ADR-0015 §6.4)', () => {
    const f = frame();
    let n = 0;
    f.host.onFocusOut = () => n++;
    f.deliver({ v: 1, t: 'focus_out' });
    expect(n).toBe(1);
    expect(f.got).toEqual([]);
  });

  it('[secure] an app frame’s focus_out is dropped whatever it says: its realm is app script’s (ADR-0015 §6.7, WB-02)', () => {
    const f = frame('app');
    let n = 0;
    f.host.onFocusOut = () => n++;
    f.deliver({ v: 1, t: 'focus_out' });
    expect(n, '[secure] an app frame entered pane mode').toBe(0);
    expect(f.got).toEqual([]);
  });

  it('[secure] a focus_out that names anything, is malformed, oversized or not from its own frame is dropped', () => {
    const f = frame();
    let n = 0;
    f.host.onFocusOut = () => n++;
    const other = frame();
    f.deliver({ v: 1, t: 'focus_out', pane: 'tab_x' });
    f.deliver({ v: 1, t: 'focus_out', key: 'l' });
    f.deliver({ v: 2, t: 'focus_out' });
    f.deliver({ t: 'focus_out' });
    f.deliver('{"v":1,"t":"focus_out"}');
    f.deliver({ v: 1, t: 'focus_out', pad: 'x'.repeat(90_000) });
    f.deliver({ v: 1, t: 'focus_out' }, { origin: 'https://h-other.u.lem.test' });
    f.deliver({ v: 1, t: 'focus_out' }, { source: other.host.el.contentWindow });
    f.deliver({ v: 1, t: 'focus_out' }, { source: window });
    expect(n, '[secure] a malformed or foreign focus_out was taken').toBe(0);
    f.deliver({ v: 1, t: 'focus_out' });
    expect(n).toBe(1);
  });

  it('focus() is the dashboard’s own act: the frame taking the keys then is the user’s', () => {
    vi.useFakeTimers();
    try {
      const f = inited();
      const guard = new FocusGuard(document, {
        onStrike: () => {},
        home: () => null,
        give: () => {},
        rearm: () => {},
        userField: () => {},
      });
      const stop = guard.start();
      guard.setFrames([{ id: 't', el: f.host.el, kind: 'terminal', shown: true }]);
      f.host.focus();
      // The frame's own focus, as it answers.
      f.host.el.focus();
      vi.advanceTimersByTime(POLL_MS);
      expect(document.activeElement).toBe(f.host.el);
      expect(guard.holder).toBe('t');
      expect(guard.granted).toBe('t');
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a give asked for before the frame’s init waits for it (the frame drops every message before), within GIVE_WAIT_MS', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    try {
      const f = frame();
      const w = f.host.el.contentWindow;
      if (w === null) throw new Error('no frame window');
      const post = vi.spyOn(w, 'postMessage');
      const wfocus = vi.spyOn(w, 'focus');
      f.host.focus();
      expect(post).not.toHaveBeenCalled();
      // The window now, in the user's act (WebKit: measured).
      expect(wfocus).toHaveBeenCalledTimes(1);
      f.host.post(INIT);
      expect(post.mock.calls.map((c) => (c[0] as { t: string }).t)).toEqual(['init', 'focus']);
      expect(wfocus).toHaveBeenCalledTimes(2);
      // Too late: no give.
      const g = frame();
      const gw = g.host.el.contentWindow;
      if (gw === null) throw new Error('no frame window');
      const gpost = vi.spyOn(gw, 'postMessage');
      g.host.focus();
      now.mockReturnValue(1000 + GIVE_WAIT_MS);
      g.host.post(INIT);
      expect(gpost.mock.calls.map((c) => (c[0] as { t: string }).t)).toEqual(['init']);
    } finally {
      now.mockRestore();
    }
  });

  it('[secure] a waiting give is dropped once the user goes to a field of the dashboard’s (review of f30f65a9, R3-S2-2)', () => {
    const a = frame();
    const aw = a.host.el.contentWindow;
    if (aw === null) throw new Error('no frame window');
    const apost = vi.spyOn(aw, 'postMessage');
    a.host.focus();
    dropWaitingGive();
    a.host.post(INIT);
    expect(
      apost.mock.calls.map((c) => (c[0] as { t: string }).t),
      '[secure] the frame up late took the keys from the field',
    ).toEqual(['init']);
  });

  it('[secure] a waiting give ends at any later give: the frame up late does not take the keys from the pane the user chose since', () => {
    const a = frame();
    const b = inited();
    const aw = a.host.el.contentWindow;
    if (aw === null) throw new Error('no frame window');
    const apost = vi.spyOn(aw, 'postMessage');
    a.host.focus();
    b.host.focus();
    a.host.post(INIT);
    expect(
      apost.mock.calls.map((c) => (c[0] as { t: string }).t),
      '[secure] the frame up late took the keys',
    ).toEqual(['init']);
  });
});

describe('FrameHost: reload', () => {
  it("[secure] the frame comes back in a new element: the outgoing document's messages (a forged ready) are not taken, the new one's are", () => {
    const f = frame();
    const before = f.host.el;
    const old = before.contentWindow;
    if (old === null) throw new Error('no frame window');
    f.host.reload();
    const now = f.host.el;
    expect(now).not.toBe(before);
    expect(before.isConnected).toBe(false);
    expect(now.parentElement).toBe(f.parent);
    expect(now.getAttribute('title')).toBe('Terminal: t');
    expect(now.getAttribute('sandbox')).toBe(before.getAttribute('sandbox'));
    expect(now.src).toBe(`${ORIGIN}/__bb/term`);
    f.deliver({ v: 1, t: 'ready', build: 'abcdef012345' }, { source: old });
    expect(f.got).toEqual([]);
    f.deliver({ v: 1, t: 'ready', build: 'abcdef012345' }, { source: now.contentWindow });
    expect(f.got.map((m) => m.t)).toEqual(['ready']);
  });
});

describe('FrameHost: reload, the element', () => {
  it('tells who watches the element of the new one (and the old), once per reload, until unsubscribed', () => {
    const f = frame();
    const seen: [HTMLIFrameElement, HTMLIFrameElement][] = [];
    const stop = f.host.onElement((el, was) => seen.push([el, was]));
    const first = f.host.el;
    f.host.reload();
    expect(seen).toEqual([[f.host.el, first]]);
    stop();
    f.host.reload();
    expect(seen).toHaveLength(1);
  });

  it('a frame not in the page keeps its element: only its src is set, nothing is told', () => {
    const host = new FrameHost('app', ORIGIN, 'App: a');
    const told = vi.fn();
    host.onElement(told);
    const el = host.el;
    host.reload();
    expect(host.el).toBe(el);
    expect(el.parentElement).toBeNull();
    expect(el.src).toBe(`${ORIGIN}/__bb/start`);
    expect(told).not.toHaveBeenCalled();
  });
});
