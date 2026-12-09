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
import { FrameHost } from './frame-host';

const ORIGIN = 'https://h-abc.u.lem.test';
const CID = 'AAAAAAAAAAAAAAAAAAAAAA';

function mounted() {
  const host = new FrameHost('terminal', ORIGIN, 'Terminal: t');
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
const frame = () => {
  const m = mounted();
  open.push(m);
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
