// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FrameIn, FrameOut, SessionsSaid } from '@/api/types';
import { FocusGuard, POLL_MS } from './focus-guard';
import {
  dropWaitingGive,
  FrameHost,
  GIVE_WAIT_MS,
  takeSessions,
  wheelMessage,
  type FrameKind,
} from './frame-host';
import { Liveness, PING_EVERY_MS } from './liveness';
import { resetPanesMode, setPanesMode } from './panes-mode';

const ORIGIN = 'https://h-abc.u.lem.test';
const CID = 'AAAAAAAAAAAAAAAAAAAAAA';

function mounted(kind: FrameKind = 'terminal', own = false) {
  const host = new FrameHost(kind, ORIGIN, kind === 'app' ? 'App: a' : 'Terminal: t', own);
  const got: FrameIn[] = [];
  host.onMessage = (m) => got.push(m);
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  host.mount(parent);
  host.load();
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
afterEach(() => {
  for (const m of open) {
    m.host.unmount();
    m.parent.remove();
  }
  open = [];
});
const frame = (kind: FrameKind = 'terminal', own = false) => {
  const m = mounted(kind, own);
  open.push(m);
  return m;
};
const OFFER: FrameOut = {
  v: 1,
  t: 'offer',
  cid: 'cid_1',
  sdp: '',
  ice_servers: [],
  transport: 'auto',
};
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

  it('refuses them from another window or another origin', () => {
    const f = frame();
    const other = frame();
    const ok = { v: 1, t: 'view_size', cid: CID, cols: 80, rows: 24 };
    f.deliver(ok, { origin: 'https://h-other.u.lem.test' });
    f.deliver(ok, { origin: location.origin });
    f.deliver(ok, { source: window });
    f.deliver(ok, { source: other.host.el.contentWindow });
    f.deliver({ v: 1, t: 'stream_end', cid: CID, reason: 'ended' }, { source: null });
    expect(f.got).toEqual([]);
    expect(other.got).toEqual([ok]);
  });

  it('refuses them outside the schema: unknown members, bad numbers, other reasons, bad cid', () => {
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

  it('a D→frame message posted back by the frame is not taken', () => {
    const f = frame();
    f.deliver({ v: 1, t: 'close', cid: CID, reason: 'user' });
    f.deliver({ v: 1, t: 'prepare' });
    expect(f.got).toEqual([]);
  });

  it('taking them posts nothing to the frame', () => {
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

describe("FrameHost: a frame's pong", () => {
  /** A pane's liveness fed only by what its FrameHost takes, as its connection feeds it. */
  const watch = (f: ReturnType<typeof frame>) => {
    let dead = false;
    const l = new Liveness({ ping: () => {}, quiet: () => {}, dead: () => (dead = true) });
    f.host.onMessage = (m) => {
      if (m.t === 'pong') l.pong();
    };
    l.start();
    return { isDead: () => dead, stop: () => l.stop() };
  };

  it('is taken from its own frame, as the contract has it, and from nothing else in the schema', () => {
    const f = frame();
    f.deliver({ v: 1, t: 'pong' });
    f.deliver({ v: 1, t: 'pong', n: 1 });
    f.deliver({ v: 1, t: 'pong', cid: CID });
    f.deliver({ v: 2, t: 'pong' });
    f.deliver({ v: 1, t: 'ping' });
    expect(f.got).toEqual([{ v: 1, t: 'pong' }]);
  });

  it('a pong forged by another frame does not keep a dead pane alive', () => {
    vi.useFakeTimers();
    try {
      const dead = frame('app');
      const forger = frame('app');
      const pane = watch(dead);
      const alive = watch(forger);
      const theirs = forger.host.el.contentWindow;
      for (let t = 0; t < 4 * PING_EVERY_MS; t += 500) {
        vi.advanceTimersByTime(500);
        // The forger answers for itself, and for the dead pane in every way a window can: as
        // itself, under the dead pane's origin, under the dashboard's, as the dashboard's window.
        forger.deliver({ v: 1, t: 'pong' });
        dead.deliver({ v: 1, t: 'pong' }, { source: theirs });
        dead.deliver({ v: 1, t: 'pong' }, { source: theirs, origin: 'https://h-other.u.lem.test' });
        dead.deliver({ v: 1, t: 'pong' }, { source: theirs, origin: location.origin });
        dead.deliver({ v: 1, t: 'pong' }, { source: window });
        dead.deliver({ v: 1, t: 'pong' }, { source: null });
      }
      expect(dead.got, 'a pong from another window was taken for the dead pane').toEqual([]);
      expect(pane.isDead(), 'the dead pane was kept alive by another frame').toBe(true);
      expect(alive.isDead()).toBe(false);
      pane.stop();
      alive.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('after a reload the outgoing document cannot answer for the new one', () => {
    const f = frame();
    const old = f.host.el.contentWindow;
    f.host.reload();
    f.deliver({ v: 1, t: 'pong' }, { source: old });
    expect(f.got).toEqual([]);
    f.deliver({ v: 1, t: 'pong' }, { source: f.host.el.contentWindow });
    expect(f.got).toEqual([{ v: 1, t: 'pong' }]);
  });
});

describe('FrameHost and the keys (runtime/focus-guard.ts)', () => {
  it('a frame is out of the Tab order: Tab never moves the keys from one frame into the next', () => {
    const f = frame();
    expect(f.host.el.tabIndex).toBe(-1);
    expect(f.host.el.getAttribute('tabindex')).toBe('-1');
  });

  it('focus() focuses the frame’s window and asks the frame to take the keys; never the frame element', () => {
    const f = inited();
    const w = f.host.el.contentWindow;
    if (w === null) throw new Error('no frame window');
    const post = vi.spyOn(w, 'postMessage');
    const focus = vi.spyOn(f.host.el, 'focus');
    const wfocus = vi.spyOn(w, 'focus');
    f.host.focus();
    expect(post, 'the frame was not asked to take the keys').toHaveBeenCalledWith(
      { v: 1, t: 'focus' },
      ORIGIN,
    );
    // Chromium lets a frame focus itself late after the user's press only if
    // its window was focused in the press (measured).
    expect(wfocus, 'the frame’s window was not focused').toHaveBeenCalled();
    // iframe.focus() leaves the keys where a sibling can take them unseen
    // (Chromium, WebKit: measured).
    expect(focus, 'D focused the frame element').not.toHaveBeenCalled();
  });

  it('files() gives a terminal the keys and asks for its Files panel; nothing before init, nothing to an app', () => {
    const f = frame();
    const w = f.host.el.contentWindow;
    if (w === null) throw new Error('no frame window');
    const post = vi.spyOn(w, 'postMessage');
    const wfocus = vi.spyOn(w, 'focus');
    f.host.files();
    expect(post).not.toHaveBeenCalled();
    f.host.post(INIT);
    f.host.files();
    expect(post.mock.calls.map((c) => c[0])).toEqual([INIT, { v: 1, t: 'files' }]);
    expect(post).toHaveBeenLastCalledWith({ v: 1, t: 'files' }, ORIGIN);
    expect(wfocus, 'the frame’s window was not focused').toHaveBeenCalled();
    const app = frame('app');
    const aw = app.host.el.contentWindow;
    if (aw === null) throw new Error('no frame window');
    app.host.post({ ...INIT, kind: 'app' } as unknown as FrameOut);
    const apost = vi.spyOn(aw, 'postMessage');
    app.host.files();
    expect(apost).not.toHaveBeenCalled();
  });

  it('startAgent() goes into the user’s own terminal alone, after its init, and types once', () => {
    const starts = (f: ReturnType<typeof frame>) => {
      const w = f.host.el.contentWindow;
      if (w === null) throw new Error('no frame window');
      const post = vi.spyOn(w, 'postMessage');
      f.host.post(INIT);
      return post.mock.calls.map(([m]) => m as FrameOut).filter((m) => m.t === 'agent_start');
    };
    const said = (f: ReturnType<typeof frame>, is: unknown) =>
      f.deliver({ v: 1, t: 'agent_started', is }, { source: f.host.el.contentWindow });
    const f = frame('terminal', true);
    f.host.startAgent('claude-code', 'start', 'hello');
    expect(starts(f)).toEqual([{ v: 1, t: 'agent_start', do: 'start', text: 'hello' }]);
    // Gone before its offer, it reached no machine and typed nothing.
    f.host.reload();
    expect(starts(f)).toEqual([{ v: 1, t: 'agent_start', do: 'start', text: 'hello' }]);
    f.host.post(OFFER);
    // Nothing was typed that it knows of.
    for (let i = 0; i < 2; i++) {
      f.host.reload();
      expect(starts(f)).toEqual([{ v: 1, t: 'agent_start', do: 'start', again: true, text: 'hello' }]);
    }
    said(f, 'typed');
    said(f, 'no');
    for (let i = 0; i < 2; i++) {
      f.host.reload();
      expect(starts(f)).toEqual([{ v: 1, t: 'agent_start', do: 'wait', again: true, text: 'hello' }]);
    }
    // Sent or dismissed: nothing is held.
    said(f, 'done');
    said(f, 'typed');
    f.host.reload();
    expect(starts(f)).toEqual([]);

    const resumed = frame('terminal', true);
    resumed.host.startAgent('opencode', 'resume', '');
    expect(starts(resumed)).toEqual([{ v: 1, t: 'agent_start', do: 'resume', agent: 'opencode' }]);
    resumed.host.post(OFFER);
    resumed.host.reload();
    expect(starts(resumed)).toEqual([
      { v: 1, t: 'agent_start', do: 'resume', agent: 'opencode', again: true },
    ]);
    // One on its way from a document that is gone.
    resumed.host.reload();
    said(resumed, 'done');
    expect(starts(resumed)).toEqual([
      { v: 1, t: 'agent_start', do: 'resume', agent: 'opencode', again: true },
    ]);

    for (const other of [frame('terminal'), frame('app', true)]) {
      other.host.startAgent('claude-code', 'start', 'hello');
      expect(starts(other)).toEqual([]);
    }
  });

  describe('a start whose agent is not known yet', () => {
    const START = { v: 1, t: 'agent_start' };
    const begun = () => {
      const f = frame('terminal', true);
      // Every document's, one after another.
      const starts: FrameOut[] = [];
      const begin = () => {
        const w = f.host.el.contentWindow;
        if (w === null) throw new Error('no frame window');
        vi.spyOn(w, 'postMessage').mockImplementation((m: FrameOut) => {
          if (m.t === 'agent_start') starts.push(m);
        });
        f.host.post(INIT);
      };
      const said = (is: string) =>
        f.deliver({ v: 1, t: 'agent_started', is }, { source: f.host.el.contentWindow });
      begin();
      f.host.post(OFFER);
      f.host.startAgent(null, 'start', 'hello');
      expect(starts.splice(0)).toEqual([{ ...START, do: 'hold', text: 'hello' }]);
      return { host: f.host, starts, begin, said };
    };

    it('is held, and told once it is', () => {
      const { host, starts } = begun();
      host.nameAgent('opencode');
      host.nameAgent('opencode');
      expect(starts).toEqual([{ ...START, do: 'start', agent: 'opencode', text: 'hello' }]);
    });

    const CORRECTED = { ...START, do: 'start', agent: 'opencode', again: true, text: 'hello' };

    it('named otherwise later, it is told so as one that types nothing', () => {
      const { host, starts, begin } = begun();
      host.nameAgent('claude-code');
      starts.length = 0;
      host.nameAgent('opencode');
      expect(starts).toEqual([CORRECTED]);
      host.reload();
      begin();
      expect(starts).toEqual([CORRECTED, CORRECTED]);
    });

    it('nor does a frame loaded again, named otherwise later', () => {
      const { host, starts, begin } = begun();
      host.reload();
      begin();
      host.nameAgent('claude-code');
      starts.length = 0;
      host.nameAgent('opencode');
      expect(starts).toEqual([CORRECTED]);
    });

    it.each(['typed', 'done'])('once it has said %s, another name changes nothing', (is) => {
      const { host, starts, said } = begun();
      host.nameAgent('claude-code');
      starts.length = 0;
      said(is);
      host.nameAgent('opencode');
      expect(starts).toEqual([]);
    });

    it.each([[[]], [['typed']]])('a frame loaded again meanwhile types nothing, with %j said', (words) => {
      const { host, starts, begin, said } = begun();
      for (const is of words) said(is);
      host.reload();
      begin();
      host.nameAgent('opencode');
      expect(starts).toEqual([
        { ...START, do: 'hold', again: true, text: 'hello' },
        { ...START, do: 'start', agent: 'opencode', again: true, text: 'hello' },
      ]);
    });

    it('a document that was offered nothing is no reason to hold back the next', () => {
      const f = frame('terminal', true);
      f.host.post(INIT);
      f.host.post(OFFER);
      f.host.reload();
      f.host.post(INIT);
      f.host.startAgent('opencode', 'start', 'hello');
      f.host.reload();
      const w = f.host.el.contentWindow;
      if (w === null) throw new Error('no frame window');
      const post = vi.spyOn(w, 'postMessage');
      f.host.post(INIT);
      expect(post.mock.calls.map(([m]) => m as FrameOut).filter((m) => m.t === 'agent_start')).toEqual([
        { ...START, do: 'start', agent: 'opencode', text: 'hello' },
      ]);
    });

    it('dismissed meanwhile, nothing is told', () => {
      const { host, starts, begin, said } = begun();
      said('done');
      host.nameAgent('opencode');
      host.reload();
      begin();
      expect(starts).toEqual([]);
    });
  });

  it('agent_setup shows the menu entry for a terminal only, until its document goes; askAgent() asks as files() does', () => {
    const f = frame();
    const seen: boolean[] = [];
    f.host.onAgentSetup(() => seen.push(f.host.hasAgentSetup()));
    f.deliver({ v: 1, t: 'agent_setup', on: true });
    expect(seen, 'taken from a document not begun').toEqual([]);
    const w = f.host.el.contentWindow;
    if (w === null) throw new Error('no frame window');
    const post = vi.spyOn(w, 'postMessage');
    f.host.askAgent();
    expect(post).not.toHaveBeenCalled();
    f.host.post(INIT);
    f.deliver({ v: 1, t: 'agent_setup', on: true });
    f.deliver({ v: 1, t: 'agent_setup', on: true });
    f.deliver({ v: 1, t: 'agent_setup', on: 'no' });
    expect(seen).toEqual([true]);
    f.host.askAgent();
    expect(post).toHaveBeenLastCalledWith({ v: 1, t: 'agent_ask' }, ORIGIN);
    f.host.blank();
    expect(seen).toEqual([true, false]);
    // One on its way as the pane is blanked still has its window.
    f.deliver({ v: 1, t: 'agent_setup', on: true });
    expect(seen, 'taken from a stopped document').toEqual([true, false]);
    const app = frame('app');
    app.host.post(INIT);
    app.deliver({ v: 1, t: 'agent_setup', on: true });
    expect(app.host.hasAgentSetup()).toBe(false);
  });

  it('a terminal’s keys message goes to onKeys, not onMessage; rearm() sends focus alone, and nothing before init', () => {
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
    // Not a new give, so the guard's account of who has the keys is untouched.
    expect(wfocus).not.toHaveBeenCalled();
  });

  it('a terminal’s focus_out goes to onFocusOut, never onMessage', () => {
    const f = frame();
    let n = 0;
    f.host.onFocusOut = () => n++;
    f.deliver({ v: 1, t: 'focus_out' });
    expect(n).toBe(1);
    expect(f.got).toEqual([]);
  });

  it('an app frame’s focus_out is dropped whatever it says: its realm is app script’s', () => {
    const f = frame('app');
    let n = 0;
    f.host.onFocusOut = () => n++;
    f.deliver({ v: 1, t: 'focus_out' });
    expect(n, 'an app frame entered pane mode').toBe(0);
    expect(f.got).toEqual([]);
  });

  it('a terminal’s link goes to onLink with its port and path only, never onMessage', () => {
    const f = frame();
    const links: unknown[] = [];
    f.host.onLink = (m) => links.push(m);
    f.deliver({ v: 1, t: 'link', port: 5173, path: '/admin' });
    f.deliver({ v: 1, t: 'link', port: 8080 });
    expect(links).toEqual([
      { v: 1, t: 'link', port: 5173, path: '/admin' },
      { v: 1, t: 'link', port: 8080 },
    ]);
    expect(f.got).toEqual([]);
  });

  it('an app frame’s link is dropped, and so is one with a host, a URL for a path or from another frame', () => {
    const app = frame('app');
    let n = 0;
    app.host.onLink = () => n++;
    app.deliver({ v: 1, t: 'link', port: 5173 });
    expect(n, 'an app frame’s link was taken').toBe(0);
    const f = frame();
    f.host.onLink = () => n++;
    const other = frame();
    f.deliver({ v: 1, t: 'link', port: 5173, host: 'evil.example' });
    f.deliver({ v: 1, t: 'link', port: 5173, path: '//evil.example/' });
    f.deliver({ v: 1, t: 'link', port: 5173, path: '/__lem/tab/start' });
    f.deliver({ v: 1, t: 'link', port: 70000 });
    f.deliver({ v: 1, t: 'link', port: 5173 }, { source: other.host.el.contentWindow });
    expect(n, 'a malformed or foreign link was taken').toBe(0);
  });

  it('a focus_out that names anything, is malformed, oversized or not from its own frame is dropped', () => {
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
    expect(n, 'a malformed or foreign focus_out was taken').toBe(0);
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
      // The frame answering by taking focus itself.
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
      // The window is focused at once, inside the user's act (WebKit: measured).
      expect(wfocus).toHaveBeenCalledTimes(1);
      f.host.post(INIT);
      expect(post.mock.calls.map((c) => (c[0] as { t: string }).t)).toEqual(['init', 'focus']);
      expect(wfocus).toHaveBeenCalledTimes(2);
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

  it('on Chromium a frame is given nothing before its init: the keys of one focused as its page comes are lost', () => {
    const ua = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/140.0.0.0');
    try {
      const f = frame();
      const w = f.host.el.contentWindow;
      if (w === null) throw new Error('no frame window');
      const wfocus = vi.spyOn(w, 'focus');
      f.host.focus();
      expect(wfocus).not.toHaveBeenCalled();
      f.host.post(INIT);
      expect(wfocus).toHaveBeenCalledTimes(1);
    } finally {
      ua.mockRestore();
    }
  });

  it('an app is given the keys in its own window, the one in its frame; a terminal in the frame’s', () => {
    for (const kind of ['app', 'terminal'] as const) {
      const f = frame(kind);
      const given = vi.fn();
      const w = { focus: vi.fn(), postMessage: vi.fn(), length: 1, 0: { focus: given } };
      vi.spyOn(f.host.el, 'contentWindow', 'get').mockReturnValue(w as unknown as Window);
      f.host.focus();
      expect(w.focus).toHaveBeenCalledTimes(1);
      expect(given).toHaveBeenCalledTimes(kind === 'app' ? 1 : 0);
    }
  });

  it('a waiting give is dropped once the user goes to a field of the dashboard’s', () => {
    const a = frame();
    const aw = a.host.el.contentWindow;
    if (aw === null) throw new Error('no frame window');
    const apost = vi.spyOn(aw, 'postMessage');
    a.host.focus();
    dropWaitingGive();
    a.host.post(INIT);
    expect(
      apost.mock.calls.map((c) => (c[0] as { t: string }).t),
      'the frame up late took the keys from the field',
    ).toEqual(['init']);
  });

  it('a waiting give ends at any later give: the frame up late does not take the keys from the pane the user chose since', () => {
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
      'the frame up late took the keys',
    ).toEqual(['init']);
  });
});

describe('FrameHost: reload', () => {
  it("the frame comes back in a new element: the outgoing document's messages (a forged ready) are not taken, the new one's are", () => {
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

describe('FrameHost: blank', () => {
  it('the document is taken down in the element where it is, and a reload after it brings a new frame', () => {
    const f = frame();
    const el = f.host.el;
    const told = vi.fn();
    f.host.onElement(told);
    f.host.blank();
    expect(f.host.el).toBe(el);
    expect(el.parentElement).toBe(f.parent);
    expect(el.getAttribute('src')).toBe('about:blank');
    expect(told).not.toHaveBeenCalled();
    f.host.reload();
    expect(f.host.el).not.toBe(el);
    expect(f.host.el.parentElement).toBe(f.parent);
    expect(f.host.el.src).toBe(`${ORIGIN}/__bb/term`);
    expect(f.host.el.getAttribute('sandbox')).toBe(el.getAttribute('sandbox'));
  });
});

describe('FrameHost: reload, the element', () => {
  it('reload(true) keeps the keys with a frame that has them, unless the user takes them before it is up', () => {
    const button = document.createElement('button');
    document.body.append(button);
    const gives = (keep: boolean, had: boolean, meanwhile = () => {}) => {
      const f = frame();
      f.host.el.tabIndex = 0;
      if (had) f.host.el.focus();
      else button.focus();
      f.host.reload(keep);
      const w = f.host.el.contentWindow;
      if (w === null) throw new Error('no frame window');
      const post = vi.spyOn(w, 'postMessage');
      meanwhile();
      f.host.post(INIT);
      return post.mock.calls.some(([m]) => (m as FrameOut).t === 'focus');
    };
    try {
      expect(gives(true, true)).toBe(true);
      expect(gives(false, true)).toBe(false);
      expect(gives(true, false)).toBe(false);
      expect(gives(true, true, () => button.focus())).toBe(false);
    } finally {
      button.remove();
    }
  });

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

describe("FrameHost: a terminal's timings", () => {
  const T = {
    v: 1,
    t: 'timings',
    r: 'xterm',
    key: { n: 3, p50: 12, p95: 20 },
    open: { n: 1, p50: 900, p95: 900 },
    back: { n: 0, p50: 0, p95: 0 },
  };

  it('go to onTimings only, numbers and the renderer only, from a terminal frame in the schema', () => {
    const f = frame();
    const took: unknown[] = [];
    f.host.onTimings = (t) => took.push(t);
    f.deliver(T);
    for (const bad of [
      { ...T, title: 'x' },
      { ...T, key: { n: 3, p50: 12, p95: 20, text: 'ls' } },
      { ...T, key: { n: 3, p50: 12.5, p95: 20 } },
      { ...T, key: { n: 257, p50: 12, p95: 20 } },
      { ...T, open: { n: 1, p50: 600001, p95: 600001 } },
      { ...T, r: 'canvas' },
      { ...T, v: 2 },
    ])
      f.deliver(bad);
    f.deliver(T, { origin: 'https://evil.test' });
    expect(took).toEqual([{ r: 'xterm', key: T.key, open: T.open, back: T.back }]);
    expect(f.got).toEqual([]);
  });

  it("carry the opening's steps when the frame has them", () => {
    const f = frame();
    const took: unknown[] = [];
    f.host.onTimings = (t) => took.push(t);
    const opening = { files: 400, signal: 120, connect: 300, screen: 80 };
    f.deliver({ ...T, opening });
    f.deliver({ ...T, opening: { ...opening, text: 5 } });
    expect(took).toEqual([{ r: 'xterm', key: T.key, open: T.open, back: T.back, opening }]);
  });

  it("are dropped from an app frame, whose realm is app script's", () => {
    const f = frame('app');
    const took: unknown[] = [];
    f.host.onTimings = (t) => took.push(t);
    f.deliver(T);
    expect([took, f.got]).toEqual([[], []]);
  });
});

describe('the wheel over a cover', () => {
  const at = { left: 100, top: 50, width: 400, height: 300 };
  const turned = (init: WheelEventInit) => wheelMessage(new WheelEvent('wheel', init), at);

  it('is sent at its point in the frame, in whole numbers', () => {
    expect(turned({ clientX: 110.6, clientY: 60.2, deltaY: -1.257, deltaMode: 1, shiftKey: true })).toEqual(
      expect.objectContaining({
        v: 1,
        t: 'wheel',
        x: 10,
        y: 10,
        dx: 0,
        dy: 126,
        up: true,
        unit: 1,
        shift: true,
      }),
    );
  });

  it('is not sent past the frame, nor when it moves nothing', () => {
    expect(turned({ clientX: 99, clientY: 60, deltaY: 10 })).toBeNull();
    expect(turned({ clientX: 500, clientY: 60, deltaY: 10 })).toBeNull();
    expect(turned({ clientX: 110, clientY: 60 })).toBeNull();
  });

  it('only an event the user made is passed on, and none with Ctrl, the browser’s zoom', () => {
    const { host } = inited();
    vi.spyOn(host.el, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 300));
    const sent = vi.spyOn(host, 'post');
    const e = {
      isTrusted: true,
      ctrlKey: false,
      clientX: 5,
      clientY: 5,
      deltaX: 0,
      deltaY: 10,
      deltaMode: 0,
    };
    host.wheel({ ...e, isTrusted: false } as WheelEvent);
    host.wheel({ ...e, ctrlKey: true } as WheelEvent);
    expect(sent).not.toHaveBeenCalled();
    host.wheel(e as WheelEvent);
    expect(sent).toHaveBeenCalledTimes(1);
  });
});

describe('a finger on a cover', () => {
  const finger = (type: string, x: number, y: number, at: number, more = {}) =>
    ({
      type,
      isPrimary: true,
      pointerType: 'touch',
      pointerId: 7,
      clientX: x,
      clientY: y,
      timeStamp: at,
      ...more,
    }) as PointerEvent;
  const laid = (f: ReturnType<typeof frame>) => {
    vi.spyOn(f.host.el, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 50, 400, 300));
    return vi.spyOn(f.host, 'post');
  };

  it('is sent from where it came down, past the frame’s edge too, until its lift', () => {
    const f = inited();
    const sent = laid(f);
    f.host.touch(finger('pointerdown', 110.6, 60.2, 1000));
    f.host.touch(finger('pointermove', 108.6, 20.2, 1016.4));
    f.host.touch(finger('pointerup', 110.6, 70.2, 1032));
    f.host.touch(finger('pointermove', 110.6, 90.2, 1048));
    expect(sent.mock.calls.map(([m]) => m)).toEqual([
      { v: 1, t: 'touch', phase: 'start', x: 10, y: 10, dx: 0, dy: 0, at: 0 },
      { v: 1, t: 'touch', phase: 'move', x: 10, y: 10, dx: 2, dy: 40, left: true, up: true, at: 16 },
      { v: 1, t: 'touch', phase: 'end', x: 10, y: 10, dx: 0, dy: 10, at: 32 },
    ]);
  });

  it('is the first finger’s alone, never the mouse’s, and none before the frame is up', () => {
    const f = inited();
    const sent = laid(f);
    f.host.touch(finger('pointerdown', 110, 60, 0, { pointerType: 'mouse' }));
    f.host.touch(finger('pointerdown', 110, 60, 0, { isPrimary: false }));
    f.host.touch(finger('pointermove', 110, 90, 16));
    const early = frame();
    const none = laid(early);
    early.host.touch(finger('pointerdown', 110, 60, 0));
    expect([sent.mock.calls, none.mock.calls]).toEqual([[], []]);
    f.host.touch(finger('pointerdown', 110, 60, 32));
    f.host.touch(finger('pointermove', 110, 90, 48, { pointerId: 8 }));
    expect(sent).toHaveBeenCalledTimes(1);
  });
});

describe("FrameHost: a terminal's agent bar", () => {
  const WAITING = { v: 1, t: 'agent', state: 'waiting', layout: 'agent' };

  it('is taken from its own terminal frame only, and ends with its document', () => {
    const f = inited();
    const other = inited();
    const app = frame('app');
    const told = vi.fn();
    f.host.onAgent(told);
    f.deliver(WAITING, { origin: 'https://r-other.u.lem.test' });
    f.deliver(WAITING, { source: window });
    app.deliver(WAITING);
    other.deliver(WAITING);
    expect([f.host.agent(), app.host.agent()]).toEqual([null, null]);
    expect(told).not.toHaveBeenCalled();
    f.deliver({ ...WAITING, state: 'busy' });
    expect(f.host.agent()).toEqual({ state: 'busy', layout: 'agent' });
    expect(other.host.agent()).toEqual({ state: 'waiting', layout: 'agent' });
    expect(f.got).toEqual([]);
    f.deliver({ ...WAITING, layout: 'none' });
    expect(f.host.agent()).toBeNull();
    f.deliver(WAITING);
    f.host.reload();
    expect(f.host.agent()).toBeNull();
    expect(told).toHaveBeenCalledTimes(4);
  });

  it('is dropped from a document stopped or not begun', () => {
    const f = frame();
    f.deliver(WAITING);
    expect(f.host.agent()).toBeNull();
    f.host.post(INIT);
    f.deliver(WAITING);
    expect(f.host.agent()).not.toBeNull();
    f.host.blank();
    f.deliver(WAITING);
    expect(f.host.agent()).toBeNull();
  });

  it('says each of the four layouts', () => {
    const f = inited();
    for (const layout of ['agent', 'terminal', 'both', 'asking']) {
      f.deliver({ ...WAITING, layout });
      expect(f.host.agent()).toEqual({ state: 'waiting', layout });
    }
  });

  it('is dropped where either field is not one of its words', () => {
    const f = inited();
    for (const m of [
      { state: 'Allow?' },
      { state: 'toString' },
      { state: ['idle'] },
      { state: undefined },
      { state: 'rm -rf build' },
      { layout: 'ask' },
      { layout: 'Shall I run it?' },
      { layout: ['both'] },
      { layout: 1 },
      { text: 'Shall I run it?' },
      { title: 'Claude' },
      { v: 2 },
    ])
      f.deliver({ ...WAITING, ...m });
    expect(f.host.agent()).toBeNull();
  });

  it('is answered with a layout and no focus', () => {
    const f = frame();
    const w = f.host.el.contentWindow as Window;
    const post = vi.spyOn(w, 'postMessage');
    const focus = vi.spyOn(w, 'focus');
    f.host.agentLayout('terminal');
    expect(post).not.toHaveBeenCalled();
    f.host.post(INIT);
    f.host.agentLayout('terminal');
    expect(post.mock.calls.map((c) => c[0]).slice(1)).toEqual([
      { v: 1, t: 'agent_layout', layout: 'terminal' },
    ]);
    expect(focus).not.toHaveBeenCalled();
  });
});

describe('FrameHost: below the page', () => {
  it("a touch screen's terminal reaches there and is told how far, an app does neither", () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === '(pointer: coarse)' }));
    try {
      for (const kind of ['terminal', 'app'] as const) {
        const f = frame(kind);
        const post = vi.spyOn(f.host.el.contentWindow as Window, 'postMessage');
        f.host.post(INIT);
        const told = post.mock.calls.map((c) => c[0] as FrameOut).filter((m) => m.t === 'overhang');
        expect(told).toEqual(kind === 'terminal' ? [{ v: 1, t: 'overhang', px: 160 }] : []);
        expect(f.host.el.style.height).toBe(kind === 'terminal' ? 'calc(100% + 160px)' : '');
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('FrameHost: a page a program asks to have opened', () => {
  const id = '0123456789abcdef0123456789abcdef';
  const ask = { v: 1, t: 'open_ask', id, url: 'https://github.com/login/device' };
  const setup = (kind: FrameKind, own: boolean) => {
    const f = frame(kind, own);
    const w = f.host.el.contentWindow;
    if (w === null) throw new Error('no frame window');
    const post = vi.spyOn(w, 'postMessage');
    const got: unknown[] = [];
    f.host.onOpen = (m) => {
      got.push(m);
      return true;
    };
    const answers = () =>
      post.mock.calls
        .map((c) => c[0] as FrameOut)
        .filter((m) => m.t === 'open_answer' || m.t === 'open_return');
    return { ...f, got, answers };
  };

  it("takes it from the user's own terminal alone, once it has begun, and answers", () => {
    const f = setup('terminal', true);
    f.deliver(ask);
    expect(f.got).toEqual([]);
    f.host.post(INIT);
    f.deliver(ask);
    expect(f.got).toEqual([{ id, url: ask.url }]);
    f.host.onOpen = () => false;
    f.deliver(ask);
    f.host.onOpen = null;
    f.deliver(ask);
    f.host.openAnswer(id, 'closed');
    f.host.onOpenGone = (i) => f.got.push(i);
    f.deliver({ v: 1, t: 'open_gone', id });
    expect(f.got.at(-1)).toBe(id);
    expect(f.answers()).toEqual(
      ['shown', 'refused', 'refused', 'closed'].map((state) => ({ v: 1, t: 'open_answer', id, state })),
    );
  });

  it('hands over the address a sign-in ended on, and whether the program took it', () => {
    const f = setup('terminal', true);
    const url = 'http://localhost:54545/callback?code=a';
    const deliver = () => f.deliver({ v: 1, t: 'open_returned', id, ok: true });
    f.host.onOpenReturned = (...a) => f.got.push(a);
    deliver();
    f.host.openReturn(id, url);
    expect(f.got).toEqual([]);
    expect(f.answers()).toEqual([]);
    f.host.post(INIT);
    deliver();
    f.host.openReturn(id, url);
    expect(f.got).toEqual([[id, true]]);
    expect(f.answers()).toEqual([{ v: 1, t: 'open_return', id, url }]);
  });

  it("never takes or answers it for a guest's terminal, an app or a machine's page", () => {
    for (const [kind, own] of [
      ['terminal', false],
      ['app', true],
      ['machine', true],
    ] as const) {
      const f = setup(kind, own);
      f.host.post(INIT);
      f.deliver(ask);
      f.host.openAnswer(id, 'closed');
      f.host.openReturn(id, 'http://localhost:54545/callback?code=a');
      f.host.onOpenGone = (i) => f.got.push(i);
      f.deliver({ v: 1, t: 'open_gone', id });
      f.host.onOpenReturned = (i) => f.got.push(i);
      f.deliver({ v: 1, t: 'open_returned', id, ok: true });
      expect(f.got, kind).toEqual([]);
      expect(f.answers(), kind).toEqual([]);
    }
  });
});

describe("FrameHost: a machine's sessions", () => {
  const T = 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9T1';
  const row = { terminal: T, title: 'Fix the login', folder: '/home/u/shop', state: 'working', since: 5 };
  const list = (...sessions: unknown[]) => ({ v: 1, t: 'sessions', s: 'list', sessions, more: false });
  const asks = (f: ReturnType<typeof frame>) => {
    const w = f.host.el.contentWindow;
    if (w === null) throw new Error('no frame window');
    const post = vi.spyOn(w, 'postMessage');
    return () =>
      post.mock.calls.map((c) => c[0] as FrameOut).flatMap((m) => (m.t === 'sessions_ask' ? [m.on] : []));
  };
  const asked = (kind: FrameKind = 'machine', own = false) => {
    const f = frame(kind, own);
    const said: SessionsSaid[] = [];
    f.host.ask('sessions', (m) => said.push(m));
    f.host.post(INIT);
    return { ...f, said };
  };

  it("asks the user's own terminal and a machine's page, once each document can hear it", () => {
    for (const [kind, own] of [
      ['terminal', true],
      ['machine', false],
    ] as const) {
      const f = frame(kind, own);
      const sent = asks(f);
      f.host.ask('sessions', () => {});
      expect(sent()).toEqual([]);
      f.host.post(INIT);
      f.host.ask('sessions', () => {});
      f.host.ask('sessions', null);
      f.host.ask('sessions', null);
      expect(sent()).toEqual([true, false]);
    }
  });

  // Planted: a guest's terminal and an app, whose frames say what they were never asked.
  it("asks no guest's terminal and no app, and takes nothing they say", () => {
    for (const kind of ['terminal', 'app'] as const) {
      const f = frame(kind);
      const sent = asks(f);
      const said = vi.fn();
      f.host.ask('sessions', said);
      f.host.post(INIT);
      f.deliver(list(row));
      expect([sent(), said.mock.calls, f.got]).toEqual([[], [], []]);
    }
  });

  it('takes a list only while it asks, from its own window and origin, as the schema has it', () => {
    const f = asked();
    f.deliver(list(row), { origin: 'https://h-other.u.lem.test' });
    f.deliver(list(row), { source: window });
    f.deliver(list({ ...row, prompt: 'rm -rf /' }));
    f.deliver(list({ ...row, title: 'a\u202eb' }));
    f.deliver(list({ ...row, title: 'x'.repeat(121) }));
    f.deliver(list(...Array<unknown>(65).fill(row)));
    f.deliver({ ...list(row), machine_id: 'm' });
    expect(f.said).toEqual([]);
    f.deliver(list(row));
    expect(f.said).toEqual([{ s: 'list', sessions: [row], more: false }]);
    f.host.ask('sessions', null);
    f.deliver({ v: 1, t: 'sessions', s: 'cannot' });
    expect(f.said).toHaveLength(1);
  });

  // Planted: what the schema lets by and the dashboard's own chrome does not.
  it('cleans what it takes as it does a terminal title, and keeps one row a terminal', () => {
    const f = asked();
    f.deliver(
      list(
        {
          ...row,
          title: '\u2705 “Lem”: \u{f0000}Allow\ufe0f',
          folder: `/a\u{f0000}\u034f/b${'\u0301'.repeat(40)}`,
        },
        { ...row, title: 'another of the same' },
      ),
    );
    expect(f.said).toEqual([
      {
        s: 'list',
        sessions: [{ ...row, title: 'Lem: Allow', folder: `/a/b${'\u0301'.repeat(2)}` }],
        more: false,
      },
    ]);
  });

  it('takes no more rows and no other state than there are, whatever the schema let by', () => {
    const many = Array.from({ length: 80 }, (_, i) => ({ ...row, terminal: `${T}${i}` }));
    expect(takeSessions(list(...many))).toMatchObject({ sessions: { length: 64 } });
    expect(takeSessions(list({ ...row, state: 'Allow?' }, { ...row, html: '<b>' }))).toEqual({
      s: 'list',
      sessions: [row],
      more: false,
    });
    expect(takeSessions({ s: 'list', sessions: [], more: false, agents: ['opencode', 'opencode'] })).toEqual({
      s: 'list',
      sessions: [],
      more: false,
      agents: ['opencode'],
    });
    for (const m of [{ s: 'not_found' }, { s: 'list', sessions: {} }]) expect(takeSessions(m)).toBeNull();
  });

  it('hears a frame that says it without end at a bounded rate, and its last word', () => {
    vi.useFakeTimers();
    try {
      const f = asked();
      for (let i = 0; i < 100; i++) f.deliver(list({ ...row, since: i }));
      expect(f.said).toHaveLength(4);
      vi.advanceTimersByTime(1000);
      expect(f.said).toHaveLength(5);
      expect(f.said.at(-1)).toMatchObject({ sessions: [{ since: 99 }] });
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes nothing from a document that is stopped, and asks the next', () => {
    const f = asked('terminal', true);
    f.host.blank();
    // In a browser the stopped document's window is still this one; here it is another.
    f.deliver(list(row), { source: f.host.el.contentWindow });
    expect(f.said).toEqual([]);
    f.host.reload();
    const sent = asks(f);
    f.host.post(INIT);
    expect(sent()).toEqual([true]);
  });

  it("a machine's page is hidden, inert, may do nothing but run, and speaks of its connection only", () => {
    const f = asked();
    const { el } = f.host;
    expect([el.hidden, el.inert, el.getAttribute('sandbox'), el.getAttribute('allow')]).toEqual([
      true,
      true,
      'allow-scripts allow-same-origin',
      '',
    ]);
    expect(el.getAttribute('src')).toBe(`${ORIGIN}/__bb/machine`);
    f.deliver({ v: 1, t: 'copy_ask' });
    f.deliver({ v: 1, t: 'title', s: 'x' });
    f.deliver({ v: 1, t: 'pong' });
    expect(f.got.map((m) => m.t)).toEqual(['pong']);
  });
});

describe('a screen to keep', () => {
  const keep = { v: 1, t: 'screen_keep', at: 1, sealed: 'A'.repeat(38) };

  it('is taken from the user’s own terminal once it was begun, and not after it is stopped', () => {
    const own = frame('terminal', true);
    own.deliver(keep);
    expect(own.got).toEqual([]);
    own.host.post(INIT);
    own.deliver(keep);
    expect(own.got).toEqual([keep]);
    own.host.blank();
    own.deliver(keep);
    expect(own.got).toHaveLength(1);
  });

  it('is refused from a guest’s terminal, viewing or typing, from an app, and from any other window', () => {
    for (const f of [frame('terminal', false), frame('app', false), frame('app', true)]) {
      f.host.post(INIT);
      f.deliver(keep);
      expect(f.got).toEqual([]);
    }
    const own = frame('terminal', true);
    own.host.post(INIT);
    own.deliver(keep, { origin: 'https://a-abc.u.lem.test' });
    own.deliver(keep, { source: window });
    expect(own.got).toEqual([]);
  });
});

describe("FrameHost: where an app's content frame is", () => {
  it('is taken from an app’s frame after its init, and from no terminal’s', () => {
    const said: unknown[] = [];
    const at = { v: 1, t: 'at', path: '/a?b=1', hash: '#c' };
    const app = frame('app');
    app.host.onAt = (page) => said.push(page);
    app.deliver(at);
    expect(said, 'taken before init').toEqual([]);
    const term = inited();
    term.host.onAt = (page) => said.push(page);
    term.deliver(at);
    expect(said, 'taken from a terminal').toEqual([]);
    app.host.post({ ...INIT, kind: 'app', upstream: { port: 80, family: 'v4' } });
    app.deliver(at);
    expect(said).toEqual([{ path: '/a?b=1', hash: '#c' }]);
    expect([...app.got, ...term.got]).toEqual([]);
  });
});

describe('FrameHost: the sessions of every pane', () => {
  const T = 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9T1';
  const [A, B] = ['a'.repeat(16), 'b'.repeat(16)];
  const row = { terminal: T, title: 'Fix the login', folder: '/home/u/shop', state: 'working', since: 5 };
  const list = (...sessions: unknown[]) => ({ v: 1, t: 'sessions', s: 'list', sessions, more: false });
  const told = (f: ReturnType<typeof frame>) => {
    const w = f.host.el.contentWindow;
    if (w === null) throw new Error('no frame window');
    const post = vi.spyOn(w, 'postMessage');
    return () =>
      post.mock.calls.splice(0).flatMap(([m]) => {
        const { t } = m as FrameOut;
        return t === 'agent_panes' || t === 'agent_session' || t === 'sessions_ask' ? [m as FrameOut] : [];
      });
  };
  beforeEach(() => {
    localStorage.clear();
    resetPanesMode();
  });

  it("tells the user's own terminal the choice and the session opened, once it can hear", () => {
    const f = frame('terminal', true);
    const sent = told(f);
    f.host.ask('sessions', () => {});
    f.host.openSession(A);
    expect(sent()).toEqual([]);
    f.host.post(INIT);
    expect(sent()).toEqual([
      { v: 1, t: 'agent_panes', panes: 'every' },
      { v: 1, t: 'agent_session', session: A },
      { v: 1, t: 'sessions_ask', on: true, panes: 'every' },
    ]);
    setPanesMode('focused');
    expect(sent()).toEqual([
      { v: 1, t: 'agent_panes', panes: 'focused' },
      { v: 1, t: 'sessions_ask', on: true },
    ]);
    f.host.unmount();
    setPanesMode('every');
    expect(sent()).toEqual([]);
  });

  it("asks a machine's own page anew when the choice changes", () => {
    const f = frame('machine');
    const sent = told(f);
    f.host.ask('sessions', () => {});
    f.host.post(INIT);
    setPanesMode('focused');
    expect(sent()).toEqual([
      { v: 1, t: 'sessions_ask', on: true, panes: 'every' },
      { v: 1, t: 'sessions_ask', on: true },
    ]);
  });

  // Planted: someone else's terminal and an app, one of which names a session of the user's.
  it("tells a guest's terminal and an app nothing, and takes no key from them", () => {
    for (const kind of ['terminal', 'app'] as const) {
      const f = frame(kind);
      const sent = told(f);
      f.host.openSession(A);
      f.host.post(INIT);
      setPanesMode('focused');
      expect(sent()).toEqual([]);
      f.deliver({ v: 1, t: 'agent', state: 'idle', layout: 'agent', session: A });
      expect(f.host.agent()).toEqual(kind === 'app' ? null : { state: 'idle', layout: 'agent' });
      resetPanesMode();
      localStorage.clear();
    }
  });

  it('keeps every session of one terminal, each once, and says which one a pane shows', () => {
    const f = frame('terminal', true);
    const said: SessionsSaid[] = [];
    f.host.ask('sessions', (m) => said.push(m));
    f.host.post(INIT);
    const [a, b] = [A, B].map((session) => ({ ...row, session, terminals: [T] }));
    f.deliver(list(a, b, { ...a, title: 'again' }));
    expect(said).toEqual([{ s: 'list', sessions: [a, b], more: false }]);
    const changed = vi.fn();
    f.host.onAgent(changed);
    for (const session of [A, B]) f.deliver({ v: 1, t: 'agent', state: 'idle', layout: 'agent', session });
    expect(changed).toHaveBeenCalledTimes(2);
    expect(f.host.agent()?.session).toBe(B);
  });
});
