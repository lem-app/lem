// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A connection that died while the page was away: what the pane says until the next one is there.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FrameIn } from '@/api/types';
import { base, connected, flush, FP, sdpWith } from '@/test-connection';
import { HINT_MAX_MS, OPEN_JITTER_MS, RECHECK_MS } from './connection';

const gone = (s: 'failed' | 'closed'): FrameIn => ({ v: 1, t: 'state', cid: base.cid, s });
const FAILED = { status: 'failed', detail: 'The connection failed.' };

function shown(v: DocumentVisibilityState): void {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(v);
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('ResourceConnection: a page that comes back', () => {
  let s: Awaited<ReturnType<typeof connected>>;
  let statuses: string[];

  beforeEach(async () => {
    s = await connected(base);
    s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
    await vi.waitFor(() => expect(s.posted.some((m) => m.t === 'offer')).toBe(true));
    s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
    s.signal(base.cid, { type: 'connection.established', cid: base.cid });
    s.frame({ v: 1, t: 'state', cid: base.cid, s: 'open', path: 'direct' });
    vi.useFakeTimers();
    statuses = [];
    s.conn.subscribe(() => statuses.push(s.conn.snapshot.status));
  });
  afterEach(() => {
    s.conn.close();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  for (const word of ['failed', 'closed'] as const)
    for (const first of ['the frame', 'signaling'] as const)
      it(`${word}, heard of from ${first} first: connecting, never failed, until it has connected again`, async () => {
        if (first === 'the frame') s.frame(gone(word));
        s.signalingClosed(1006, true);
        if (first === 'signaling') s.frame(gone(word));
        expect(s.conn.snapshot).toMatchObject({ status: 'connecting', detail: '' });
        s.signalingOpened();
        s.signal(base.cid, { type: 'connection.error', cid: base.cid, code: 'rejected' });
        await vi.advanceTimersByTimeAsync(OPEN_JITTER_MS);
        await flush();
        expect(s.creates).toHaveLength(2);
        expect(statuses.filter((x) => x !== 'open' && x !== 'connecting')).toEqual([]);
      });

  it('nothing connects it again: it says so after HINT_MAX_MS, however often the frame repeats itself', async () => {
    s.frame(gone('failed'));
    await vi.advanceTimersByTimeAsync(HINT_MAX_MS - 10);
    expect(s.conn.snapshot.status).toBe('connecting');
    s.frame(gone('failed'));
    await vi.advanceTimersByTimeAsync(10);
    expect(s.conn.snapshot).toMatchObject(FAILED);
    s.frame(gone('failed'));
    expect(s.conn.snapshot).toMatchObject(FAILED);
    expect(s.creates, "the frame's word connects nothing").toHaveLength(1);

    s.signalingClosed(1006, true);
    expect(s.conn.snapshot.status, 'a retry is pending again').toBe('connecting');
  });

  it('the time the page is hidden does not count', async () => {
    shown('hidden');
    s.frame(gone('failed'));
    await vi.advanceTimersByTimeAsync(10 * HINT_MAX_MS);
    shown('visible');
    expect(s.conn.snapshot.status).toBe('connecting');
    await vi.advanceTimersByTimeAsync(HINT_MAX_MS);
    expect(s.conn.snapshot).toMatchObject(FAILED);
  });

  it('no reconnect left: failed at once', () => {
    while (s.limiter.left(s.key) > 0) s.limiter.take(s.key);
    s.frame(gone('failed'));
    expect(s.conn.snapshot).toMatchObject(FAILED);
  });

  it('access that ended is said at once', () => {
    s.frame(gone('failed'));
    s.signal(base.cid, { type: 'connection.closed', cid: base.cid, reason: 'revoked' });
    expect(s.conn.snapshot).toMatchObject({ status: 'closed', detail: 'Access was revoked.' });
  });

  it('shown with signaling lost: the socket is asked for now, and its opening waits for no jitter', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
    const ready = vi.spyOn(s.deps.signaling, 'ready');
    shown('hidden');
    s.signalingClosed(1006, true);
    expect(ready).not.toHaveBeenCalled();
    shown('visible');
    expect(ready).toHaveBeenCalledOnce();
    s.frame(gone('failed'));
    s.signalingOpened();
    s.signal(base.cid, { type: 'connection.error', cid: base.cid, code: 'rejected' });
    await flush();
    expect(s.creates).toHaveLength(2);
  });

  it('a network not back yet as it connects again: waits and asks again, spending nothing on it', async () => {
    const left = s.limiter.left(s.key);
    s.signalingClosed(1006, true);
    s.frame(gone('failed'));
    s.signalingOpened();
    s.signal(base.cid, { type: 'connection.error', cid: base.cid, code: 'rejected' });
    s.refuseCreate.push(new TypeError('Load failed'));
    await vi.advanceTimersByTimeAsync(OPEN_JITTER_MS);
    await flush();
    expect(s.creates).toHaveLength(2);
    expect(s.conn.snapshot).toMatchObject({ status: 'connecting', reconnectsLeft: left });
    await vi.advanceTimersByTimeAsync(4 * RECHECK_MS);
    await flush();
    expect(s.creates).toHaveLength(3);
    expect(statuses).not.toContain('failed');
  });
});
