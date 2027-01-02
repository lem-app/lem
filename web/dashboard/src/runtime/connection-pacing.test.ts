// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CERT_RETRIES, LIMITED_MAX_MS, LIMITED_TEXT, ResourceConnection } from './connection';
import { LOADING_AT_ONCE, REFILL_MS, START_GAP_MS, StartQueue } from './pacing';
import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { BUILD, FP, base, flush, refusal, setup } from '@/test-connection';

// A connection that takes its turn in `queue`, ready to ask for its permit.
function queued(
  queue: StartQueue,
  shown: () => boolean = () => true,
  opts: Parameters<typeof setup>[1] = {},
) {
  const s = setup(base, { autoReady: true, ...opts });
  s.conn.close();
  const conn = new ResourceConnection({ ...s.deps, queue, shown });
  void conn.start(document.createElement('div'));
  return { ...s, conn };
}

describe('a first connection takes its turn', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('the later ones wait and ask for their permits at their turns; only a wait of a second or more is said', async () => {
    const queue = new StartQueue(new AbortController().signal);
    const a = queued(queue);
    const b = queued(queue);
    const c = queued(queue);
    await flush();
    expect(a.creates).toHaveLength(1);
    expect(a.conn.snapshot.wait).toBeUndefined();
    expect(b.creates).toHaveLength(0);
    // The frame is asked for no certificate before the turn comes.
    expect(b.posted.map((m) => m.t)).toEqual(['init']);
    // Half a second: connecting, as far as anyone is told.
    expect(b.conn.snapshot).toMatchObject({ status: 'connecting' });
    expect(b.conn.snapshot.wait).toBeUndefined();
    expect(c.conn.snapshot).toMatchObject({ status: 'connecting', wait: 1 });
    await vi.advanceTimersByTimeAsync(START_GAP_MS);
    expect(b.creates).toHaveLength(1);
    // Said once, it stays said until the turn.
    expect(c.conn.snapshot.wait).toBe(1);
    await vi.advanceTimersByTimeAsync(START_GAP_MS);
    expect(c.creates).toHaveLength(1);
    expect(c.conn.snapshot.wait).toBeUndefined();
  });

  it('waiting its turn as this browser has to unlock again: says that, and leaves its turn to the next', async () => {
    const queue = new StartQueue(new AbortController().signal);
    let shut = () => {};
    let righted = () => {};
    const lock = {
      check: async () => {},
      answer: async () => undefined,
      refused: async () => {},
      changed: (_: unknown, fn: () => void) => ((righted = fn), () => {}),
      shut: (fn: () => void) => ((shut = fn), () => {}),
    };
    queued(queue);
    queued(queue);
    const c = queued(queue, undefined, { lock });
    const d = queued(queue);
    await flush();
    expect(c.conn.snapshot.wait).toBe(1);
    shut();
    expect(c.conn.snapshot).toMatchObject({ status: 'failed', lock: 'unlock' });
    expect(c.conn.snapshot.wait).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2 * START_GAP_MS);
    expect(d.creates).toHaveLength(1);
    expect(c.creates).toHaveLength(0);
    righted();
    await vi.advanceTimersByTimeAsync(START_GAP_MS);
    expect(c.creates).toHaveLength(1);
  });

  it('rate-limited by the control plane, it goes back in the queue, spends nothing, and connects later', async () => {
    const queue = new StartQueue(new AbortController().signal);
    const a = queued(queue);
    a.refuseCreate.push(refusal(429, 'rate_limited'));
    await flush();
    expect(a.creates).toHaveLength(1);
    expect(a.conn.snapshot).toMatchObject({ status: 'connecting', wait: Math.ceil(REFILL_MS / 1000) });
    expect(a.limiter.left(a.key)).toBe(3);
    await vi.advanceTimersByTimeAsync(REFILL_MS - 100);
    expect(a.creates).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100);
    await flush();
    expect(a.creates).toHaveLength(2);
    expect(a.sent).toEqual([{ type: 'connection.open', cid: base.cid }]);
    expect(a.conn.snapshot).toMatchObject({ status: 'connecting', detail: '' });
    expect(a.conn.snapshot.wait).toBeUndefined();
  });

  it('only that refusal waits: any other fails as before', async () => {
    const queue = new StartQueue(new AbortController().signal);
    const a = queued(queue);
    a.refuseCreate.push(refusal(503, 'unavailable'));
    await flush();
    expect(a.conn.snapshot.status).toBe('failed');
    expect(a.conn.snapshot.wait).toBeUndefined();
  });

  it('a reconnect that a person asks for takes its turn too, in place of a start that waits', async () => {
    const queue = new StartQueue(new AbortController().signal);
    const a = queued(queue);
    const b = queued(queue);
    await flush();
    expect(b.creates).toHaveLength(0);
    void b.conn.reconnect();
    await flush();
    // Not at once, as it was before: at the turn the queue gives it.
    expect(b.creates).toHaveLength(0);
    expect(b.conn.snapshot.status).toBe('connecting');
    await vi.advanceTimersByTimeAsync(START_GAP_MS);
    expect(b.creates).toHaveLength(1);
    expect(b.limiter.left(b.key)).toBe(2);
    // One place in the queue, not two: nothing more is asked afterwards.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(b.creates).toHaveLength(1);
    expect(a.creates).toHaveLength(1);
  });

  it('a reconnect that a person asks for and the control plane rate-limits waits again and spends no reconnect', async () => {
    const queue = new StartQueue(new AbortController().signal);
    const a = queued(queue);
    await flush();
    expect(a.creates).toHaveLength(1);
    a.refuseCreate.push(refusal(429, 'rate_limited'));
    void a.conn.reconnect();
    await vi.advanceTimersByTimeAsync(START_GAP_MS);
    await flush();
    expect(a.creates).toHaveLength(2);
    expect(a.conn.snapshot).toMatchObject({ status: 'connecting', wait: Math.ceil(REFILL_MS / 1000) });
    await vi.advanceTimersByTimeAsync(REFILL_MS);
    await flush();
    expect(a.creates).toHaveLength(3);
    expect(a.limiter.left(a.key)).toBe(2);
  });

  it('a reconnect the dashboard makes by itself waits for no turn', async () => {
    const queue = new StartQueue(new AbortController().signal);
    const a = queued(queue);
    const b = queued(queue);
    await flush();
    expect(a.creates).toHaveLength(1);
    expect(b.creates).toHaveLength(0);
    a.signal(base.cid, { type: 'connection.closed', cid: base.cid, reason: 'peer' });
    await flush();
    expect(a.creates).toHaveLength(2);
  });

  it('refused with rate_limited for two minutes, the pane says so and stops asking; Try again starts over', async () => {
    const queue = new StartQueue(new AbortController().signal);
    const a = queued(queue);
    for (let i = 0; i < 40; i++) a.refuseCreate.push(refusal(429, 'rate_limited'));
    await flush();
    await vi.advanceTimersByTimeAsync(LIMITED_MAX_MS - REFILL_MS);
    await flush();
    expect(a.conn.snapshot.status).toBe('connecting');
    await vi.advanceTimersByTimeAsync(2 * REFILL_MS);
    await flush();
    expect(a.conn.snapshot).toMatchObject({ status: 'failed', detail: LIMITED_TEXT });
    expect(a.conn.snapshot.wait).toBeUndefined();
    const asked = a.creates.length;
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(a.creates, 'it went on asking after it said it had stopped').toHaveLength(asked);
    expect(a.limiter.left(a.key)).toBe(3);
    a.refuseCreate.length = 0;
    void a.conn.reconnect();
    await vi.advanceTimersByTimeAsync(REFILL_MS);
    await flush();
    expect(a.creates).toHaveLength(asked + 1);
    expect(a.conn.snapshot.status).toBe('connecting');
  });

  it('a pane closed while it waits never asks', async () => {
    const queue = new StartQueue(new AbortController().signal);
    queued(queue);
    const b = queued(queue);
    await flush();
    b.conn.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(b.creates).toHaveLength(0);
    expect(b.conn.snapshot).toMatchObject({ status: 'closed' });
    expect(b.conn.snapshot.wait).toBeUndefined();
  });

  // The pane is deliberately left open: the queue's end alone must stop it, whatever else
  // sign-out goes on to close.
  it('sign-out: no permit request is made for a pane that was waiting, or for one that starts afterwards', async () => {
    const signedIn = new AbortController();
    const queue = new StartQueue(signedIn.signal);
    const a = queued(queue);
    const b = queued(queue);
    await flush();
    expect(a.creates).toHaveLength(1);
    expect(b.creates).toHaveLength(0);
    signedIn.abort();
    const c = queued(queue);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    await flush();
    expect(b.creates).toHaveLength(0);
    expect(c.creates).toHaveLength(0);
    expect(b.posted.map((m) => m.t)).toEqual(['init']);
    expect(c.loads()).toBe(0);
    expect(b.conn.snapshot).toMatchObject({ status: 'closed', detail: 'Signed out.' });
    expect(b.conn.snapshot.wait).toBeUndefined();
    expect(c.conn.snapshot).toMatchObject({ status: 'closed', detail: 'Signed out.' });
  });
});

describe('frames load a few at a time', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  type Pane = ReturnType<typeof queued>;
  const ways: [string, (p: Pane | undefined) => unknown][] = [
    ['one is ready', (p) => p?.frame({ v: 1, t: 'ready', build: BUILD })],
    ['the pane of one is closed', (p) => p?.conn.close()],
    ['one did not load', () => vi.advanceTimersByTimeAsync(15_000)],
  ];
  it.each(ways)('the next is loaded once %s', async (_, done) => {
    const queue = new StartQueue(new AbortController().signal);
    const loading = Array.from({ length: LOADING_AT_ONCE }, () =>
      queued(queue, undefined, { autoReady: false }),
    );
    const next = queued(queue);
    await flush();
    expect([...loading, next].map((p) => p.loads())).toEqual([...loading.map(() => 1), 0]);
    // In place all the same: a pane whose frame is nowhere is started again.
    expect(next.mounts()).toBe(1);
    await done(loading[0]);
    await flush();
    expect(next.loads()).toBe(1);
  });

  it('Try again on one that waits to be loaded again: it is loaded once, in its turn', async () => {
    const queue = new StartQueue(new AbortController().signal);
    const a = queued(queue, undefined, { autoReady: false });
    await vi.advanceTimersByTimeAsync(15_000);
    const loading = Array.from({ length: LOADING_AT_ONCE }, () =>
      queued(queue, undefined, { autoReady: false }),
    );
    await vi.advanceTimersByTimeAsync(2_000);
    void a.conn.reconnect();
    await flush();
    expect(a.reloads()).toBe(0);
    expect(a.conn.snapshot.status).toBe('connecting');
    for (const p of loading) p.frame({ v: 1, t: 'ready', build: BUILD });
    await flush();
    expect(a.reloads()).toBe(1);
  });

  it('one that makes no certificate is loaded again by itself; then the pane says so, and a press starts over', async () => {
    const a = queued(new StartQueue(new AbortController().signal), undefined, { autoFp: false });
    for (let i = 1; i <= CERT_RETRIES; i++) {
      await vi.advanceTimersByTimeAsync(10_500);
      expect(a.reloads()).toBe(i);
      expect(a.conn.snapshot.status).toBe('connecting');
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(a.conn.snapshot).toMatchObject({ status: 'failed', detail: 'the frame made no certificate' });
    expect(a.reloads()).toBe(CERT_RETRIES);
    expect(a.creates).toHaveLength(0);
    expect(a.limiter.left(a.key)).toBe(3);
    void a.conn.reconnect();
    await vi.advanceTimersByTimeAsync(10_500);
    expect(a.reloads()).toBe(CERT_RETRIES + 1);
    expect(a.conn.snapshot.status).toBe('connecting');
  });

  it('one that never makes a certificate is let try at every press: its tries used up no start', async () => {
    const a = queued(new StartQueue(new AbortController().signal), undefined, { autoFp: false });
    for (let press = 0; press < 4; press++) {
      if (press > 0) void a.conn.reconnect();
      await vi.advanceTimersByTimeAsync(35_000);
      expect(a.conn.snapshot.status, `after press ${press}`).toBe('failed');
    }
  });

  it('a pane closed while its frame loads stays closed', async () => {
    const a = queued(new StartQueue(new AbortController().signal), undefined, { autoReady: false });
    await flush();
    expect(a.loads()).toBe(1);
    a.conn.close();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(a.conn.snapshot.status).toBe('closed');
  });

  it('an app that has shown its page is not loaded again for it: what the page holds would be lost', async () => {
    const a = queued(new StartQueue(new AbortController().signal), undefined, { kind: 'app', autoFp: false });
    await flush();
    a.frame({ v: 1, t: 'fp', fp_b: encodeBase64Url(FP) });
    await flush();
    a.frame({ v: 1, t: 'state', cid: base.cid, s: 'open', path: 'direct' });
    expect(a.conn.snapshot.status).toBe('open');
    void a.conn.reconnect();
    await vi.advanceTimersByTimeAsync(10_500);
    expect(a.conn.snapshot).toMatchObject({ status: 'failed', detail: 'the frame made no certificate' });
    expect(a.reloads()).toBe(0);
  });
});
