// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The connection for a machine's list of agent sessions: what it asks the control plane for, and what
// it does with a no.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProblemError } from '@/api/client';
import type { ProblemCode } from '@/api/types';
import type { ConnectionAsk, ConnectionLock } from '@/lock/tab';
import { FP, base, flush, sdpWith, setup } from '@/test-connection';
import { AUTO_FALLBACK_MS, ResourceConnection } from './connection';
import { RECONNECT_LIMIT, resourceKey } from './reconnect';

const HOUR = 60 * 60_000;
const PLAIN = { user_id: 'u_1', machine_id: base.machine_id, sessions: true };
const problem = (status: number, code: ProblemCode, retryAfter: number | null = null) =>
  new ProblemError({ type: 'about:blank', title: 'Refused', status, code }, retryAfter);

function list(opts: { note?: 'exhausted' | 'unavailable'; lock?: ConnectionLock; refuse?: Error[] } = {}) {
  const s = setup(base, { autoReady: true, ...opts });
  s.conn.close();
  s.refuseCreate.push(...(opts.refuse ?? []));
  const leave = vi.fn();
  const load = vi.fn(() => ({ granted: Promise.resolve(true), leave }));
  const conn = new ResourceConnection({ ...s.deps, list: { load } });
  void conn.start(document.createElement('div'));
  return { ...s, conn, load, leave };
}

// The machine has offered, and the frame answered.
async function answered(s: ReturnType<typeof list>): Promise<void> {
  await flush();
  // The offer check's WebCrypto runs on real time.
  vi.useRealTimers();
  s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
  await vi.waitFor(() => expect(s.posted.some((m) => m.t === 'offer')).toBe(true));
  vi.useFakeTimers();
  s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
  await flush();
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('the connection for a list', () => {
  // Planted: the way it was, on the permit of the terminal that lends it its origin.
  it('asks for the sessions of the machine and names no terminal', async () => {
    const s = list();
    await flush();
    expect(s.creates).toEqual([{ ...PLAIN, fp_b: expect.any(String), transport: 'auto' }]);
    expect(s.load).toHaveBeenCalledOnce();
    expect(s.leave).toHaveBeenCalledOnce();
    s.conn.close();
  });

  it('proves to Lock that it is for the list of that machine', async () => {
    const asked: ConnectionAsk[] = [];
    const lock: ConnectionLock = {
      check: async () => {},
      answer: async (a) => {
        asked.push(a);
        return 'shown';
      },
      refused: async () => {},
    };
    const s = list({ lock });
    await answered(s);
    expect(asked).toMatchObject([{ resource: base.machine_id, action: 'sessions.list' }]);
    s.conn.close();
  });

  it('with no direct path in time, asks once more, for the relay, in place of the first', async () => {
    const s = list();
    await answered(s);
    await vi.advanceTimersByTimeAsync(AUTO_FALLBACK_MS);
    await flush();
    expect(s.creates.slice(1)).toEqual([
      { ...PLAIN, fp_b: expect.any(String), transport: 'relay', replaces: base.cid },
    ]);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(s.creates).toHaveLength(2);
    s.conn.close();
  });

  it('once open and then lost, says so at once: whoever asked for it asks again', async () => {
    const s = list();
    await answered(s);
    s.signal(base.cid, { type: 'connection.established', cid: base.cid });
    s.frame({ v: 1, t: 'state', cid: base.cid, s: 'open', path: 'direct' });
    s.frame({ v: 1, t: 'state', cid: base.cid, s: 'failed' });
    expect(s.conn.snapshot.status).toBe('failed');
    s.conn.close();
  });

  it.each(['exhausted', 'unavailable'] as const)('never asks for a relay that is %s', async (note) => {
    const s = list({ note });
    await answered(s);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(s.creates.map((c) => c.transport)).toEqual(['auto']);
    s.conn.close();
  });

  it.each([
    [429, 'rate_limited', 60],
    [429, 'rate_limited', null],
    [409, 'engine_outdated', null],
    [404, 'not_found', null],
    [503, 'unavailable', null],
  ] as const)('refused with %i %s (%s), asks for nothing more', async (status, code, retryAfter) => {
    const all = () => Array.from({ length: 9 }, () => problem(status, code, retryAfter));
    const first = list({ refuse: all() });
    await flush();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(first.creates).toHaveLength(1);
    expect(first.conn.snapshot).toMatchObject({ status: 'failed', refused: { code, retryAfter } });

    // The relay's request refused, as a fifth relayed list's is.
    const relay = list();
    await answered(relay);
    relay.refuseCreate.push(...all());
    await vi.advanceTimersByTimeAsync(HOUR);
    await flush();
    expect(relay.creates.map((c) => c.transport)).toEqual(['auto', 'relay']);
    expect(relay.conn.snapshot).toMatchObject({ status: 'failed', refused: { code, retryAfter } });
  });

  // Planted: counted by the terminal that lends it its origin, each new one would give it three more.
  it('lost and refused, stays so, and what it spent is counted by its machine', async () => {
    const s = list({ refuse: [] });
    await answered(s);
    s.refuseCreate.push(...Array.from({ length: 9 }, () => problem(503, 'unavailable')));
    s.signalingClosed(1006, true);
    s.signalingOpened();
    await vi.advanceTimersByTimeAsync(AUTO_FALLBACK_MS - 1);
    expect(s.creates).toHaveLength(2);
    expect(s.limiter.left(resourceKey(base.machine_id, base.machine_id))).toBe(RECONNECT_LIMIT - 1);
    expect(s.limiter.left(s.key)).toBe(RECONNECT_LIMIT);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(s.creates).toHaveLength(2);
    expect(s.conn.snapshot).toMatchObject({ status: 'failed', refused: { code: 'unavailable' } });
  });
});
