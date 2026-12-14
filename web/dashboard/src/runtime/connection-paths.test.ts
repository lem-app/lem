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

// The dashboard's half of a connection choosing its path: a relay-only
// reconnect refused, the auto fallback to the relay, no network path, and
// the relay allowance. The harness: test-connection.ts.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProblemError } from '@/api/client';
import type { FrameOut, SignalingOut } from '@/api/types';
import {
  AUTO_FALLBACK_MS,
  candidateType,
  NO_PATH,
  RECHECK_MS,
  RELAY_NOTE,
  RELAY_RETRY_MS,
} from './connection';
import { flush, FP, sdpWith, connected, base, SHARE } from '@/test-connection';

describe('ResourceConnection: a relay-only reconnect its host refuses (10)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const lastOpen = (s: { sent: SignalingOut[] }) => {
    const m = s.sent.filter((x) => x.type === 'connection.open').at(-1);
    if (m?.type !== 'connection.open') throw new Error('no connection.open');
    return m.cid;
  };
  const refuse = (s: Awaited<ReturnType<typeof connected>>) =>
    s.signal(lastOpen(s), { type: 'connection.error', cid: lastOpen(s), code: 'rejected' });

  it('is tried once more after RELAY_RETRY_MS, spending no reconnect, then fails', async () => {
    const s = await connected(base);
    vi.useFakeTimers();
    void s.conn.reconnect('relay');
    await flush();
    expect(s.creates.map((c) => c.transport)).toEqual(['auto', 'relay']);
    expect(s.conn.snapshot.reconnectsLeft).toBe(2);
    refuse(s);
    await flush();
    expect(s.conn.snapshot).toMatchObject({ status: 'connecting' });
    await vi.advanceTimersByTimeAsync(RELAY_RETRY_MS - 100);
    expect(s.creates.length, 'not before the wait').toBe(2);
    await vi.advanceTimersByTimeAsync(200);
    await flush();
    expect(s.creates.map((c) => c.transport)).toEqual(['auto', 'relay', 'relay']);
    expect(s.conn.snapshot.reconnectsLeft, 'the retry spends nothing').toBe(2);
    // Refused again: failed, and no third try.
    refuse(s);
    await flush();
    await vi.advanceTimersByTimeAsync(10 * RELAY_RETRY_MS);
    expect(s.creates.length).toBe(3);
    expect(s.conn.snapshot.status).toBe('failed');
  });

  it('an auto reconnect, or the first connection, refused: failed, not retried', async () => {
    const first = await connected(base);
    vi.useFakeTimers();
    refuse(first);
    await vi.advanceTimersByTimeAsync(10 * RELAY_RETRY_MS);
    expect(first.creates.length).toBe(1);
    expect(first.conn.snapshot.status).toBe('failed');
    vi.useRealTimers();
    const auto = await connected(base);
    vi.useFakeTimers();
    void auto.conn.reconnect();
    await flush();
    refuse(auto);
    await vi.advanceTimersByTimeAsync(10 * RELAY_RETRY_MS);
    expect(auto.creates.map((c) => c.transport)).toEqual(['auto', 'auto']);
    expect(auto.conn.snapshot.status).toBe('failed');
  });

  it('a frame state of failed never causes the retry', async () => {
    const s = await connected(base);
    vi.useFakeTimers();
    void s.conn.reconnect('relay');
    await flush();
    s.frame({ v: 1, t: 'state', cid: lastOpen(s), s: 'failed' });
    s.frame({ v: 1, t: 'state', cid: lastOpen(s), s: 'closed' });
    await vi.advanceTimersByTimeAsync(10 * RELAY_RETRY_MS);
    expect(s.creates.length).toBe(2);
  });

  it('a click during the wait wins: no retry on top of it', async () => {
    const s = await connected(base);
    vi.useFakeTimers();
    void s.conn.reconnect('relay');
    await flush();
    refuse(s);
    await flush();
    void s.conn.reconnect('relay');
    await flush();
    await vi.advanceTimersByTimeAsync(10 * RELAY_RETRY_MS);
    expect(s.creates.length).toBe(3);
  });

  it("a retry's permit refused as rate_limited waits as 9 does, then reconnects", async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const s = await connected(base);
    vi.useFakeTimers();
    void s.conn.reconnect('relay');
    await flush();
    expect(s.conn.snapshot.reconnectsLeft).toBe(2);
    refuse(s);
    await flush();
    s.refuseCreate.push(
      new ProblemError({ type: 'about:blank', title: 'rate_limited', status: 429, code: 'rate_limited' }),
    );
    await vi.advanceTimersByTimeAsync(RELAY_RETRY_MS + 100);
    await flush();
    expect(s.creates.length, 'the retry asked for its permit').toBe(3);
    expect(s.conn.snapshot).toMatchObject({
      status: 'connecting',
      detail: 'Waiting to reconnect.',
      reconnectsLeft: 2,
    });
    // The wait's check finds the machine online and reconnects (step 9).
    await vi.advanceTimersByTimeAsync(2 * RECHECK_MS);
    await flush();
    expect(s.creates.map((c) => c.transport)).toEqual(['auto', 'relay', 'relay', 'relay']);
    expect(s.sent.filter((m) => m.type === 'connection.open')).toHaveLength(3);
    expect(s.conn.snapshot.status).toBe('connecting');
    vi.restoreAllMocks();
  });
});

describe("ResourceConnection: an 'auto' attempt not established falls back to the relay (11)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const lastOpen = (s: { sent: SignalingOut[] }) => {
    const m = s.sent.filter((x) => x.type === 'connection.open').at(-1);
    if (m?.type !== 'connection.open') throw new Error('no connection.open');
    return m.cid;
  };
  const offered = (s: { posted: FrameOut[] }) =>
    s.posted.flatMap((m) => (m.t === 'offer' ? [m.transport] : []));
  const offer = async (s: Awaited<ReturnType<typeof connected>>) => {
    const cid = lastOpen(s);
    s.signal(cid, { type: 'connection.offer', cid, sdp: base.offer_sdp, hp: base.proof });
    await flush();
  };

  it('after AUTO_FALLBACK_MS a relay-only attempt replaces it once, spending no reconnect', async () => {
    vi.useFakeTimers();
    const s = await connected(base, { relay: true, vectorOn: 2 });
    const first = lastOpen(s);
    await vi.advanceTimersByTimeAsync(AUTO_FALLBACK_MS - 100);
    expect(s.creates.length, 'not before the time').toBe(1);
    await vi.advanceTimersByTimeAsync(200);
    await flush();
    expect(s.creates.map((c) => c.transport)).toEqual(['auto', 'relay']);
    expect(s.posted).toContainEqual({ v: 1, t: 'close', cid: first, reason: 'user' });
    expect(s.conn.snapshot).toMatchObject({
      status: 'connecting',
      transport: 'auto',
      reconnectsLeft: 3,
      detail: 'No direct path; trying the relay.',
    });
    // The frame is told to gather relay candidates only (the offer check's
    // WebCrypto runs on real time).
    vi.useRealTimers();
    await offer(s);
    expect(offered(s)).toEqual(['relay']);
    vi.useFakeTimers();
    s.frame({ v: 1, t: 'state', cid: lastOpen(s), s: 'open', path: 'relay' });
    expect(s.conn.snapshot).toMatchObject({
      status: 'open',
      path: 'relay',
      detail: 'No direct path; relayed.',
    });
    // Once: the relay-only attempt has no fallback of its own.
    await vi.advanceTimersByTimeAsync(10 * AUTO_FALLBACK_MS);
    expect(s.creates.length).toBe(2);
  });

  it('14: the fallback names the attempt it gives up (replaces), so the CP stops counting it', async () => {
    vi.useFakeTimers();
    const s = await connected(base, { relay: true });
    const first = lastOpen(s);
    await vi.advanceTimersByTimeAsync(AUTO_FALLBACK_MS + 100);
    await flush();
    expect(s.creates[0], 'the first request replaces nothing').not.toHaveProperty('replaces');
    expect(s.creates[1]).toMatchObject({ transport: 'relay', replaces: first });
    // The user's reconnect of the relay-only attempt, never established:
    // that one is named in turn, and only once.
    const second = lastOpen(s);
    void s.conn.reconnect();
    await flush();
    expect(s.creates[2]).toMatchObject({ replaces: second });
    s.signal(lastOpen(s), { type: 'connection.established', cid: lastOpen(s) });
    void s.conn.reconnect();
    await flush();
    expect(s.creates[3], 'an established attempt is never named').not.toHaveProperty('replaces');
  });

  it('14: an attempt its host already ended is not named', async () => {
    vi.useFakeTimers();
    const s = await connected(base, { relay: true });
    s.signal(lastOpen(s), { type: 'connection.error', cid: lastOpen(s), code: 'rejected' });
    await flush();
    void s.conn.reconnect();
    await flush();
    expect(s.creates.length).toBe(2);
    expect(s.creates[1]).not.toHaveProperty('replaces');
  });

  it('an attempt its host reports established and its frame open in time is kept, in either order', async () => {
    for (const hostFirst of [true, false]) {
      vi.useFakeTimers();
      const s = await connected(base, { relay: true });
      await vi.advanceTimersByTimeAsync(AUTO_FALLBACK_MS - 1_000);
      const established = () => s.signal(lastOpen(s), { type: 'connection.established', cid: lastOpen(s) });
      const open = () => s.frame({ v: 1, t: 'state', cid: lastOpen(s), s: 'open', path: 'direct' });
      if (hostFirst) {
        established();
        open();
      } else {
        open();
        established();
      }
      await vi.advanceTimersByTimeAsync(10 * AUTO_FALLBACK_MS);
      expect(s.creates.map((c) => c.transport)).toEqual(['auto']);
      s.conn.close();
      vi.useRealTimers();
    }
  });

  it('an attempt established whose frame never says open falls back all the same', async () => {
    vi.useFakeTimers();
    const s = await connected(base, { relay: true });
    s.signal(lastOpen(s), { type: 'connection.established', cid: lastOpen(s) });
    await vi.advanceTimersByTimeAsync(AUTO_FALLBACK_MS - 1_000);
    expect(s.creates.map((c) => c.transport)).toEqual(['auto']);
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(s.creates.map((c) => c.transport)).toEqual(['auto', 'relay']);
  });

  it('a frame state never hastens or causes it', async () => {
    vi.useFakeTimers();
    const s = await connected(base, { relay: true });
    s.frame({ v: 1, t: 'state', cid: lastOpen(s), s: 'failed' });
    await flush();
    expect(s.creates.length).toBe(1);
    expect(s.conn.snapshot).toMatchObject({
      status: 'connecting',
      detail: 'No direct path yet; the relay is tried next.',
    });
    // A frame claiming open does not cancel it either: only the host's word does.
    s.frame({ v: 1, t: 'state', cid: lastOpen(s), s: 'open', path: 'direct' });
    await vi.advanceTimersByTimeAsync(AUTO_FALLBACK_MS + 100);
    await flush();
    expect(s.creates.map((c) => c.transport)).toEqual(['auto', 'relay']);
  });

  it('none without a relay, none for relay only, none while signaling is lost', async () => {
    vi.useFakeTimers();
    const none = await connected(base);
    await vi.advanceTimersByTimeAsync(10 * AUTO_FALLBACK_MS);
    expect(
      none.creates.map((c) => c.transport),
      'the CP handed out no relay',
    ).toEqual(['auto']);

    const relayOnly = await connected(base, { relay: true });
    void relayOnly.conn.reconnect('relay');
    await flush();
    await vi.advanceTimersByTimeAsync(10 * AUTO_FALLBACK_MS);
    expect(relayOnly.creates.map((c) => c.transport)).toEqual(['auto', 'relay']);

    const lost = await connected(base, { relay: true });
    lost.machine.online = false;
    lost.signalingClosed(1006, true);
    await vi.advanceTimersByTimeAsync(AUTO_FALLBACK_MS + 100);
    expect(lost.creates.length, 'step 9 reconnects instead').toBe(1);
  });

  it("after it, a host close reconnects relay-only at once; the user's reconnect tries auto again", async () => {
    vi.useFakeTimers();
    const s = await connected(base, { relay: true });
    await vi.advanceTimersByTimeAsync(AUTO_FALLBACK_MS + 100);
    await flush();
    s.signal(lastOpen(s), { type: 'connection.closed', cid: lastOpen(s), reason: 'peer' });
    await flush();
    expect(s.creates.map((c) => c.transport)).toEqual(['auto', 'relay', 'relay']);
    void s.conn.reconnect();
    await flush();
    expect(s.creates.map((c) => c.transport)).toEqual(['auto', 'relay', 'relay', 'auto']);
  });
});

describe('ResourceConnection: no network path (16)', () => {
  const HOST = 'candidate:1 1 udp 2130706431 9b36eaac.local 50000 typ host';
  const SRFLX = 'candidate:2 1 udp 1694498815 198.51.100.4 50000 typ srflx raddr 0.0.0.0 rport 0';
  const RELAY = 'candidate:3 1 udp 16777215 203.0.113.9 50000 typ relay raddr 0.0.0.0 rport 0';
  /** An attempt that got its offer and answered, then the candidates each
   * side sent ('' ends a side's). */
  const handshake = async (local: string[], remote: string[]) => {
    const s = await connected(base);
    s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
    await flush();
    s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
    await flush();
    for (const c of local) s.frame({ v: 1, t: 'ice', cid: base.cid, candidate: c });
    for (const c of remote) s.signal(base.cid, { type: 'connection.ice', cid: base.cid, candidate: c });
    await flush();
    return s;
  };
  const refuse = (s: Awaited<ReturnType<typeof connected>>) =>
    s.signal(base.cid, { type: 'connection.error', cid: base.cid, code: 'rejected' });

  it('the staging case: host candidates only on both sides, both ended, then the host gives up', async () => {
    const s = await handshake([HOST, ''], [HOST, '']);
    refuse(s);
    await flush();
    expect(s.conn.snapshot).toMatchObject({ status: 'failed', detail: NO_PATH });
  });

  it('the same seen by the frame first: its failure says it too', async () => {
    const s = await handshake([''], ['']);
    s.frame({ v: 1, t: 'state', cid: base.cid, s: 'failed' });
    expect(s.conn.snapshot).toMatchObject({ status: 'failed', detail: NO_PATH });
  });

  it('a STUN or relay candidate on either side, or a side not yet ended: the words as before', async () => {
    const cases: [string[], string[]][] = [
      [
        [HOST, SRFLX, ''],
        [HOST, ''],
      ],
      [
        [HOST, ''],
        [RELAY, ''],
      ],
      [[HOST], [HOST, '']],
      [[HOST, ''], [HOST]],
    ];
    for (const [local, remote] of cases) {
      const s = await handshake(local, remote);
      refuse(s);
      await flush();
      expect(s.conn.snapshot, JSON.stringify([local, remote])).toMatchObject({
        status: 'failed',
        detail: 'The machine refused the connection.',
      });
      const f = await handshake(local, remote);
      f.frame({ v: 1, t: 'state', cid: base.cid, s: 'failed' });
      expect(f.conn.snapshot.detail).toBe('The connection failed.');
    }
  });

  it('a refusal before any offer reads as it always did: only what this page saw decides', async () => {
    // A permit the host refuses is refused before it offers, so no candidate
    // exists on either side; the words never depend on the CP or the host.
    const s = await connected(base);
    s.signal(base.cid, { type: 'connection.ice', cid: base.cid, candidate: '' });
    refuse(s);
    await flush();
    expect(s.conn.snapshot).toMatchObject({
      status: 'failed',
      detail: 'The machine refused the connection.',
    });
  });

  it('candidateType reads the type of each kind of line', () => {
    const prflx = 'candidate:4 1 tcp 1 192.0.2.1 9 typ prflx tcptype active';
    const lines = [HOST, SRFLX, RELAY, prflx, 'nonsense', ''];
    expect(lines.map(candidateType)).toEqual(['host', 'srflx', 'relay', 'prflx', '', '']);
  });
});

describe('ResourceConnection: the relay allowance (12)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('over the allowance: direct only, said while connecting and once open, and no fallback to the relay', async () => {
    vi.useFakeTimers();
    const s = await connected(base, { note: 'exhausted' });
    expect(s.conn.snapshot).toMatchObject({ status: 'connecting', detail: RELAY_NOTE.exhausted });
    const cid = s.sent.filter((x) => x.type === 'connection.open').at(-1);
    if (cid?.type !== 'connection.open') throw new Error('no connection.open');
    s.frame({ v: 1, t: 'state', cid: cid.cid, s: 'open', path: 'direct' });
    expect(s.conn.snapshot).toMatchObject({ status: 'open', path: 'direct', detail: RELAY_NOTE.exhausted });
    await vi.advanceTimersByTimeAsync(10 * AUTO_FALLBACK_MS);
    expect(s.creates.map((c) => c.transport)).toEqual(['auto']);
    s.frame({ v: 1, t: 'state', cid: cid.cid, s: 'failed' });
    expect(s.conn.snapshot.detail).toBe(`The connection failed. ${RELAY_NOTE.exhausted}`);
  });

  it('the meter not reporting: direct only, said so', async () => {
    const s = await connected(base, { note: 'unavailable' });
    expect(s.conn.snapshot.detail).toBe(RELAY_NOTE.unavailable);
  });

  it('relay only refused relay_exhausted: failed, saying so, and not tried again', async () => {
    const s = await connected(base);
    vi.useFakeTimers();
    s.refuseCreate.push(
      new ProblemError({
        type: 'about:blank',
        title: 'Relay allowance used up',
        status: 403,
        code: 'relay_exhausted',
      }),
    );
    void s.conn.reconnect('relay');
    await flush();
    await vi.advanceTimersByTimeAsync(10 * RELAY_RETRY_MS);
    expect(s.creates.map((c) => c.transport)).toEqual(['auto', 'relay']);
    expect(s.conn.snapshot).toMatchObject({
      status: 'failed',
      transport: 'relay',
      detail: RELAY_NOTE.exhausted,
    });
  });

  it('a guest connection names the pool used up: what is shared with you', async () => {
    const s = await connected(base, { note: 'exhausted', guest: SHARE, mode: 'control' });
    expect(s.conn.snapshot).toMatchObject({ status: 'connecting', detail: RELAY_NOTE.sharedExhausted });
    expect(RELAY_NOTE.sharedExhausted).not.toBe(RELAY_NOTE.exhausted);
    s.refuseCreate.push(
      new ProblemError({
        type: 'about:blank',
        title: 'Relay allowance used up',
        status: 403,
        code: 'relay_exhausted',
      }),
    );
    void s.conn.reconnect('relay');
    await flush();
    expect(s.conn.snapshot).toMatchObject({ status: 'failed', detail: RELAY_NOTE.sharedExhausted });
  });
});
