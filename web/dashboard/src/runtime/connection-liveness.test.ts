// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RESTARTED_TEXT, STOPPED_TEXT } from './connection';
import { PING_EVERY_MS } from './liveness';
import { RECONNECT_LIMIT, RECONNECT_WINDOW_MS } from './reconnect';
import { BUILD, base, connected, flush } from '@/test-connection';

type Harness = Awaited<ReturnType<typeof connected>>;

const pings = (s: Harness) => s.posted.filter((m) => m.t === 'ping').length;
const pong = (s: Harness) => s.frame({ v: 1, t: 'pong' });
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
// The cid of the n-th permit, as the harness hands them out.
const cidOf = (n: number) => (n === 1 ? base.cid : encodeBase64Url(new Uint8Array(16).fill(n)));

/** A pane's connection, open: its frame said so for the permit's cid. */
async function open(opts: { liveness?: boolean } = { liveness: true }) {
  const s = await connected(base, opts);
  s.frame({ v: 1, t: 'state', cid: base.cid, s: 'open', path: 'direct' });
  expect(s.conn.snapshot.status).toBe('open');
  return s;
}

/** The frame the dashboard loaded again comes up and its connection opens. */
async function comesBack(s: Harness) {
  s.frame({ v: 1, t: 'ready', build: BUILD });
  await flush();
  s.frame({ v: 1, t: 'state', cid: cidOf(s.creates.length), s: 'open', path: 'direct' });
  expect(s.conn.snapshot.status).toBe('open');
}

/** Pings go unanswered until the dashboard gives the frame up: two rounds after the first ping. */
const silentUntilDead = () => pass(3 * PING_EVERY_MS);

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  setVisibility('visible');
  vi.useRealTimers();
});

describe('ResourceConnection: is the frame still running', () => {
  it('pings an open pane every 5 s, and a frame that answers is left alone', async () => {
    const s = await open();
    expect(pings(s)).toBe(0);
    for (let i = 1; i <= 24; i++) {
      await pass(PING_EVERY_MS);
      expect(pings(s)).toBe(i);
      pong(s);
    }
    expect(s.conn.snapshot).toMatchObject({ status: 'open', path: 'direct' });
    expect(s.conn.snapshot.unresponsive).toBeUndefined();
    expect(s.reloads()).toBe(0);
    expect(s.creates).toHaveLength(1);
    s.conn.close();
  });

  it('no ping before the connection is open, after it ended, or for a connection that is not a pane’s', async () => {
    const s = await connected(base, { liveness: true });
    await pass(4 * PING_EVERY_MS);
    expect(pings(s)).toBe(0);
    s.frame({ v: 1, t: 'state', cid: base.cid, s: 'open' });
    await pass(PING_EVERY_MS);
    expect(pings(s)).toBe(1);
    pong(s);
    s.frame({ v: 1, t: 'state', cid: base.cid, s: 'failed' });
    await pass(10 * PING_EVERY_MS);
    expect(pings(s)).toBe(1);
    s.conn.close();
    await pass(10 * PING_EVERY_MS);
    expect(pings(s)).toBe(1);

    const tab = await open({});
    await pass(10 * PING_EVERY_MS);
    expect(pings(tab)).toBe(0);
    expect(tab.conn.snapshot.status).toBe('open');
    tab.conn.close();
  });

  it('one ping unanswered for 5 s: Not responding, and nothing else; an answer takes it back', async () => {
    const s = await open();
    await pass(PING_EVERY_MS);
    await pass(PING_EVERY_MS - 1);
    expect(s.conn.snapshot.unresponsive).toBeUndefined();
    await pass(1);
    expect(s.conn.snapshot).toMatchObject({ status: 'open', unresponsive: true });
    expect(s.reloads()).toBe(0);
    pong(s);
    expect(s.conn.snapshot.unresponsive).toBeUndefined();
    expect(s.conn.snapshot.status).toBe('open');
    s.conn.close();
  });

  it('two unanswered in a row: the frame is loaded again in a new element and connects anew, and the pane says so', async () => {
    const s = await open();
    await pass(PING_EVERY_MS); // the first ping
    await pass(2 * PING_EVERY_MS - 1);
    expect(s.reloads()).toBe(0);
    await pass(1);
    expect(s.reloads(), 'not reloaded 10 s after the first unanswered ping').toBe(1);
    expect(s.conn.snapshot).toMatchObject({ status: 'connecting', restarted: true });
    expect(s.conn.snapshot.unresponsive).toBeUndefined();
    expect(RESTARTED_TEXT).toBe('This pane stopped and was restarted');
    // The old connection was ended, and the new frame is set up from nothing.
    expect(s.posted.at(-1)).toMatchObject({ t: 'close', cid: base.cid });
    await comesBack(s);
    expect(s.posted.filter((m) => m.t === 'init')).toHaveLength(2);
    expect(s.creates).toHaveLength(2);
    expect(s.conn.snapshot.restarted).toBe(true);
    // The note goes once the new frame has answered twice.
    await pass(PING_EVERY_MS);
    pong(s);
    expect(s.conn.snapshot.restarted).toBe(true);
    await pass(PING_EVERY_MS);
    pong(s);
    expect(s.conn.snapshot.restarted).toBeUndefined();
    expect(s.reloads()).toBe(1);
    s.conn.close();
  });

  it('[secure] a frame that withholds its pong is reloaded at most 3 times in 5 minutes; then the pane is Stopped and nothing more is asked of anyone', async () => {
    const s = await open();
    for (let i = 1; i <= RECONNECT_LIMIT; i++) {
      await silentUntilDead();
      expect(s.reloads()).toBe(i);
      await comesBack(s);
    }
    expect(s.creates).toHaveLength(1 + RECONNECT_LIMIT);
    await silentUntilDead();
    expect(s.reloads(), 'a silent frame got a reload past the reconnect limit').toBe(RECONNECT_LIMIT);
    expect(s.conn.snapshot).toMatchObject({
      status: 'stopped',
      detail: 'This pane stopped responding',
      reconnectsLeft: 0,
    });
    expect(STOPPED_TEXT).toBe('This pane stopped responding');
    expect(s.conn.snapshot.restarted).toBeUndefined();
    const posted = s.posted.length;
    const sent = s.sent.length;
    // Silent, or answering late, or flooding: within the window nothing follows from it.
    await pass(60_000);
    for (let i = 0; i < 500; i++) pong(s);
    s.frame({ v: 1, t: 'ready', build: BUILD });
    s.frame({ v: 1, t: 'state', cid: cidOf(s.creates.length), s: 'open', path: 'direct' });
    await pass(60_000);
    expect(s.reloads()).toBe(RECONNECT_LIMIT);
    expect(s.creates, 'a permit was asked for a stopped pane').toHaveLength(1 + RECONNECT_LIMIT);
    expect(s.posted.length, 'a stopped pane’s frame was sent something').toBe(posted);
    expect(s.sent.length).toBe(sent);
    expect(s.conn.snapshot.status).toBe('stopped');
    // The user's own Reload is held to the same limit.
    await s.conn.reloadFrame();
    expect(s.reloads()).toBe(RECONNECT_LIMIT);
    s.conn.close();
  });

  it('[secure] pongs sent without end reload nothing, reconnect nothing and ask for no permit', async () => {
    const s = await open();
    for (let round = 0; round < 12; round++) {
      for (let i = 0; i < 200; i++) pong(s);
      await pass(PING_EVERY_MS);
    }
    expect(s.reloads()).toBe(0);
    expect(s.creates).toHaveLength(1);
    expect(s.sent).toEqual([{ type: 'connection.open', cid: base.cid }]);
    expect(s.posted.filter((m) => m.t !== 'ping').map((m) => m.t)).toEqual(['init', 'prepare']);
    expect(s.limiter.left(s.deps.resource.ref.id)).toBe(RECONNECT_LIMIT);
    s.conn.close();
  });

  it('Stopped: Reload can be pressed once the limit allows one more, and it loads the frame again', async () => {
    const s = await open();
    for (let i = 1; i <= RECONNECT_LIMIT; i++) {
      await silentUntilDead();
      await comesBack(s);
    }
    await silentUntilDead();
    expect(s.conn.snapshot).toMatchObject({ status: 'stopped', reconnectsLeft: 0 });
    let told = 0;
    s.conn.subscribe(() => told++);
    await pass(RECONNECT_WINDOW_MS);
    expect(told, 'the pane was not told that a reconnect came free').toBeGreaterThan(0);
    expect(s.conn.snapshot).toMatchObject({ status: 'stopped' });
    expect(s.conn.snapshot.reconnectsLeft).toBeGreaterThan(0);
    void s.conn.reloadFrame();
    expect(s.reloads()).toBe(RECONNECT_LIMIT + 1);
    expect(s.conn.snapshot.restarted).toBeUndefined();
    await comesBack(s);
    s.conn.close();
  });

  it('a hidden page pings nothing and counts nothing; shown again, the frame gets two full rounds', async () => {
    const s = await open();
    await pass(PING_EVERY_MS);
    await pass(PING_EVERY_MS);
    expect(s.conn.snapshot.unresponsive).toBe(true);
    setVisibility('hidden');
    expect(s.conn.snapshot.unresponsive).toBeUndefined();
    const before = pings(s);
    await pass(600_000);
    expect(pings(s)).toBe(before);
    expect(s.reloads()).toBe(0);
    setVisibility('visible');
    await pass(PING_EVERY_MS);
    expect(pings(s)).toBe(before + 1);
    await pass(2 * PING_EVERY_MS - 1);
    expect(s.reloads(), 'reloaded sooner than two unanswered pings after the page was shown').toBe(0);
    await pass(1);
    expect(s.reloads()).toBe(1);
    s.conn.close();
  });

  it('a page whose timers were held while shown (a sleep) does not take the gap for silence', async () => {
    const s = await open();
    await pass(PING_EVERY_MS);
    // The machine sleeps: the clock moves a minute, and the round's timer fires only then.
    vi.setSystemTime(Date.now() + 60_000);
    await pass(PING_EVERY_MS);
    vi.setSystemTime(Date.now() + 60_000);
    await pass(PING_EVERY_MS);
    expect(s.reloads()).toBe(0);
    expect(s.conn.snapshot.unresponsive).toBeUndefined();
    pong(s);
    await pass(PING_EVERY_MS);
    pong(s);
    expect(s.conn.snapshot.status).toBe('open');
    s.conn.close();
  });

  it('a click on Try again takes the restarted note back', async () => {
    const s = await open();
    await silentUntilDead();
    expect(s.conn.snapshot.restarted).toBe(true);
    s.frame({ v: 1, t: 'ready', build: BUILD });
    await flush();
    void s.conn.reconnect();
    expect(s.conn.snapshot.restarted).toBeUndefined();
    s.conn.close();
  });
});
