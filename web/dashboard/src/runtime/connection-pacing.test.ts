// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ResourceConnection } from './connection';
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
    expect(a.limiter.left(a.deps.resource.ref.id)).toBe(3);
    await vi.advanceTimersByTimeAsync(REFILL_MS - 100);
    expect(a.creates).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100);
    await flush();
    expect(a.creates).toHaveLength(2);
    expect(a.sent).toEqual([{ type: 'connection.open', cid: base.cid }]);
    expect(a.conn.snapshot).toMatchObject({ status: 'connecting', detail: '' });
    expect(a.conn.snapshot.wait).toBeUndefined();
  });

  it('only that refusal waits: any other fails as before, and so does a reconnect', async () => {
    const queue = new StartQueue(new AbortController().signal);
    const a = queued(queue);
    a.refuseCreate.push(refusal(503, 'unavailable'));
    await flush();
    expect(a.conn.snapshot.status).toBe('failed');
    a.refuseCreate.push(refusal(429, 'rate_limited'));
    void a.conn.reconnect();
    await flush();
    expect(a.creates).toHaveLength(2);
    expect(a.conn.snapshot.status).toBe('failed');
    expect(a.conn.snapshot.wait).toBeUndefined();
  });

  it('a reconnect does not wait in the queue, and takes the place of a start that does', async () => {
    const queue = new StartQueue(new AbortController().signal);
    const a = queued(queue);
    const b = queued(queue);
    await flush();
    expect(b.creates).toHaveLength(0);
    void b.conn.reconnect();
    await flush();
    expect(b.creates).toHaveLength(1);
    expect(b.conn.snapshot.wait).toBeUndefined();
    // Its place in the queue is gone: nothing more is asked at what was its turn.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(b.creates).toHaveLength(1);
    expect(a.creates).toHaveLength(1);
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
