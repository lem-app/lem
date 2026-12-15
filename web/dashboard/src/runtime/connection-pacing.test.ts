// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LIMITED_MAX_MS, LIMITED_TEXT, ResourceConnection } from './connection';
import { REFILL_MS, START_GAP_MS, StartQueue } from './pacing';
import { BUILD, base, flush, refusal, setup } from '@/test-connection';

// A connection that takes its turn in `queue`, ready to ask for its permit.
function queued(queue: StartQueue, shown: () => boolean = () => true) {
  const s = setup(base);
  s.conn.close();
  const conn = new ResourceConnection({ ...s.deps, queue, shown });
  void conn.start(document.createElement('div'));
  s.frame({ v: 1, t: 'ready', build: BUILD });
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
    expect(c.posted.map((m) => m.t)).toEqual(['init']);
    expect(b.conn.snapshot).toMatchObject({ status: 'closed', detail: 'Signed out.' });
    expect(b.conn.snapshot.wait).toBeUndefined();
    expect(c.conn.snapshot).toMatchObject({ status: 'closed', detail: 'Signed out.' });
  });
});
