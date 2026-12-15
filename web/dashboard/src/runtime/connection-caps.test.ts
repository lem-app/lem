// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Transport } from '@/api/types';
import { AUTO_FALLBACK_MS, ResourceConnection, type ConnectionDeps } from './connection';
import { StartQueue } from './pacing';
import { BUILD, base, flush, setup } from '@/test-connection';

// A connection with the page's say in it, started and ready to ask for its permit.
function pane(
  extra: Partial<ConnectionDeps>,
  opts: { relay?: boolean; kind?: 'terminal' | 'app'; transport?: Transport } = {},
) {
  const s = setup(base, { relay: opts.relay ?? false, kind: opts.kind ?? 'terminal' });
  s.conn.close();
  const conn = new ResourceConnection({
    ...s.deps,
    ...(opts.transport === undefined ? {} : { transport: opts.transport }),
    ...extra,
  });
  void conn.start(document.createElement('div'));
  s.frame({ v: 1, t: 'ready', build: BUILD });
  return { ...s, conn };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('the relay: the page is told before a permit is asked for it', () => {
  it('a relay-only connection tells first, and counts as using the relay', async () => {
    const order: string[] = [];
    const s = pane({ relay: () => order.push('told') }, { transport: 'relay' });
    const create = s.deps.api.createConnection;
    s.deps.api.createConnection = (req) => {
      order.push('asked');
      return create(req);
    };
    await flush();
    expect(order).toEqual(['told', 'asked']);
    expect(s.creates.map((c) => c.transport)).toEqual(['relay']);
    expect(s.conn.usesRelay).toBe(true);
  });

  it('one that may go direct tells nothing, and does not count', async () => {
    const relay = vi.fn();
    const s = pane({ relay });
    await flush();
    expect(s.creates.map((c) => c.transport)).toEqual(['auto']);
    expect(relay).not.toHaveBeenCalled();
    expect(s.conn.usesRelay).toBe(false);
  });

  it('with no direct path it tells before it asks for the relay, and the queue counts that request', async () => {
    const queue = new StartQueue(new AbortController().signal);
    const charge = vi.spyOn(queue, 'charge');
    const relay = vi.fn();
    const s = pane({ relay, queue }, { relay: true });
    await flush();
    expect(relay).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(AUTO_FALLBACK_MS + 100);
    await flush();
    expect(relay).toHaveBeenCalledTimes(1);
    expect(s.creates.map((c) => c.transport)).toEqual(['auto', 'relay']);
    expect(charge).toHaveBeenCalledExactlyOnceWith(s.key);
    expect(s.conn.usesRelay).toBe(true);
  });

  it('closed by the page when told (no room on the relay): no permit is asked', async () => {
    const s = pane({ relay: () => s.conn.close() }, { transport: 'relay' });
    await flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.creates).toEqual([]);
    expect(s.conn.usesRelay).toBe(false);
  });

  // An app's script shares its frame's realm and can send any state it likes. Were the frame's
  // word counted, a shared app could say "relay" and have another pane taken off the relay.
  it("a frame's word that its path is the relay does not make it count", async () => {
    const relay = vi.fn();
    const s = pane({ relay }, { kind: 'app' });
    await flush();
    s.frame({ v: 1, t: 'state', cid: base.cid, s: 'open', path: 'relay' });
    expect(s.conn.snapshot).toMatchObject({ status: 'open', path: 'relay' });
    expect(s.conn.usesRelay, 'the frame put its pane on the relay count').toBe(false);
    expect(relay).not.toHaveBeenCalled();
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

  it('after signaling was lost: not made again when the page says no', async () => {
    const revive = vi.fn(() => false);
    const s = pane({ revive });
    await flush();
    s.signal(base.cid, { type: 'connection.established', cid: base.cid });
    s.signalingClosed(1006, true);
    s.signalingOpened();
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(revive).toHaveBeenCalled();
    expect(s.creates).toHaveLength(1);
    expect(s.conn.snapshot.status).toBe('closed');
    const listed = s.listed();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(s.listed(), 'it went on checking its machine').toBe(listed);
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
