// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Transport } from '@/api/types';
import { AUTO_FALLBACK_MS, ResourceConnection, type ConnectionDeps } from './connection';
import { StartQueue } from './pacing';
import { FP, base, flush, refusal, sdpWith, setup } from '@/test-connection';

// A connection with the page's say in it, started and ready to ask for its permit.
function pane(
  extra: Partial<ConnectionDeps>,
  opts: { relay?: boolean; kind?: 'terminal' | 'app'; transport?: Transport } = {},
) {
  const s = setup(base, { relay: opts.relay ?? false, kind: opts.kind ?? 'terminal', autoReady: true });
  s.conn.close();
  const conn = new ResourceConnection({
    ...s.deps,
    ...(opts.transport === undefined ? {} : { transport: opts.transport }),
    ...extra,
  });
  void conn.start(document.createElement('div'));
  return { ...s, conn };
}

// The path checks start with the frame's answer, and the relay fallback's time with them.
async function answered(s: ReturnType<typeof pane>): Promise<void> {
  // The offer check's WebCrypto runs on real time.
  vi.useRealTimers();
  s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
  await vi.waitFor(() => expect(s.posted.some((m) => m.t === 'offer')).toBe(true));
  // The fallback's timer is set at the answer, so on the clock the test then moves.
  vi.useFakeTimers();
  s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
  await flush();
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('the relay tried for want of a direct path', () => {
  it('is a second permit request: the queue is charged for it once, and a connection that asked for the relay itself is charged nothing', async () => {
    const queue = new StartQueue(new AbortController().signal);
    const charge = vi.spyOn(queue, 'charge');
    const s = pane({ queue }, { relay: true });
    await flush();
    await answered(s);
    expect(charge).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(AUTO_FALLBACK_MS + 100);
    await flush();
    expect(s.creates.map((c) => c.transport)).toEqual(['auto', 'relay']);
    expect(charge).toHaveBeenCalledExactlyOnceWith();
  });

  it('is asked for as the first permit is: refused, the relay is not tried', async () => {
    const mayAsk = vi.fn(async () => mayAsk.mock.calls.length < 2);
    const queue = new StartQueue(new AbortController().signal);
    const unused = vi.spyOn(queue, 'unused');
    const s = pane({ mayAsk, queue }, { relay: true });
    await flush();
    await answered(s);
    await vi.advanceTimersByTimeAsync(AUTO_FALLBACK_MS + 100);
    await flush();
    expect(mayAsk).toHaveBeenCalledTimes(2);
    expect(s.creates.map((c) => c.transport)).toEqual(['auto']);
    expect(s.conn.snapshot).toMatchObject({ status: 'failed', spent: true });
    expect(unused, 'the turn it was charged').toHaveBeenCalledOnce();
  });

  it('refused as rate_limited, it issued nothing: the charge is given back', async () => {
    const queue = new StartQueue(new AbortController().signal);
    const uncharge = vi.spyOn(queue, 'uncharge');
    const s = pane({ queue }, { relay: true });
    await flush();
    await answered(s);
    s.refuseCreate.push(refusal(429, 'rate_limited'));
    await vi.advanceTimersByTimeAsync(AUTO_FALLBACK_MS + 100);
    await flush();
    expect(s.creates.map((c) => c.transport)).toEqual(['auto', 'relay']);
    expect(uncharge).toHaveBeenCalledTimes(1);
  });

  it('answered, the charge stays', async () => {
    const queue = new StartQueue(new AbortController().signal);
    const uncharge = vi.spyOn(queue, 'uncharge');
    const s = pane({ queue }, { relay: true });
    await flush();
    await answered(s);
    await vi.advanceTimersByTimeAsync(AUTO_FALLBACK_MS + 100);
    await flush();
    expect(uncharge).not.toHaveBeenCalled();
  });
});

describe('a connection that died', () => {
  it('is made again when the page says so', async () => {
    const s = pane({ revive: () => true });
    await flush();
    s.signal(base.cid, { type: 'connection.closed', cid: base.cid, reason: 'peer' });
    await flush();
    expect(s.creates).toHaveLength(2);
  });

  it('is not made again when the page says no: no permit request, no reconnect spent', async () => {
    const revive = vi.fn(() => false);
    const s = pane({ revive });
    await flush();
    s.signal(base.cid, { type: 'connection.closed', cid: base.cid, reason: 'peer' });
    await flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(revive).toHaveBeenCalledTimes(1);
    expect(s.creates).toHaveLength(1);
    expect(s.limiter.left(s.key)).toBe(3);
    expect(s.conn.snapshot).toMatchObject({ status: 'closed', detail: 'The connection ended.' });
  });

  // A control plane that restarts, or a socket that drops, takes no connection with it: the
  // page's no is for connections that died, and this one works.
  it('signaling lost and back with the connection up: the page is not asked, and the connection is kept and taken up again', async () => {
    const revive = vi.fn(() => false);
    const s = pane({ revive });
    await flush();
    s.signal(base.cid, { type: 'connection.established', cid: base.cid });
    s.signalingClosed(1006, true);
    s.signalingOpened();
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(revive).not.toHaveBeenCalled();
    expect(s.conn.snapshot.status).not.toBe('closed');
    expect(s.creates.length, 'it was not taken up again with the control plane').toBeGreaterThan(1);
  });

  it('a person who asks is never refused by it', async () => {
    const revive = vi.fn(() => false);
    const s = pane({ revive });
    await flush();
    void s.conn.reconnect();
    await flush();
    expect(s.creates).toHaveLength(2);
    expect(revive).not.toHaveBeenCalled();
  });
});
