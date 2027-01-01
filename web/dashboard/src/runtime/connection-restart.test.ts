// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { createPrivateKey, sign } from 'node:crypto';
import { encodeBase64Url, encodeHostProof, permitHash } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it, vi } from 'vitest';
import type { SignalingOut } from '@/api/types';
import { ProblemError } from '@/api/client';
import {
  AUTO_FALLBACK_MS,
  LOST_MAX_MS,
  MINT_WAIT_TEXT,
  MINT_WAIT_MAX_MS,
  LIMITED_TEXT,
  OPEN_JITTER_MS,
  HINT_MAX_MS,
  RESTART_ACCEPT_MS,
  RESTART_EVERY_MS,
  RESTART_START_MS,
  RESTART_TIMEOUT_MS,
  RESTARTS_MAX,
} from './connection';
import { identity, flush, FP, sdpWith, connected, base } from '@/test-connection';

describe('ResourceConnection: an ICE restart (17)', () => {
  const FRESH = [{ urls: ['turn:turn.example:3478'], username: '2:h', credential: 'c2' }];
  const types = (s: { sent: SignalingOut[] }) => s.sent.map((m) => m.type);
  const restarts = (s: { sent: SignalingOut[] }) => s.sent.filter((m) => m.type === 'connection.restart');

  // The offer's check is WebCrypto's, which completes on the real event
  // loop: a fake timer's tick does not wait for it.
  const realTimeout = globalThis.setTimeout;
  const settle = async () => {
    for (let i = 0; i < 5; i++) {
      await flush();
      await new Promise((r) => realTimeout(r, 2));
    }
    await flush();
  };
  /** The restart asked for last, as far as the frame's answer. */
  const answered = async (s: Awaited<ReturnType<typeof established>>) => {
    s.signal(base.cid, { type: 'connection.restarting', cid: base.cid, ice_servers: FRESH });
    s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
    await settle();
    s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
  };

  const established = async () => {
    const s = await connected(base);
    s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
    await settle();
    s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
    s.signal(base.cid, { type: 'connection.established', cid: base.cid });
    s.frame({ v: 1, t: 'state', cid: base.cid, s: 'open', path: 'direct' });
    await settle();
    return s;
  };

  // A genuine HP by the vector's host key over another fp_H: the real host
  // with another certificate.
  const signedOffer = async (fpH: Uint8Array): Promise<{ sdp: string; hp: string }> => {
    const keys = identity as unknown as { keys: { device: { seed_hex: string } } };
    const der = Buffer.concat([
      Buffer.from('302e020100300506032b657004220420', 'hex'),
      Buffer.from(keys.keys.device.seed_hex, 'hex'),
    ]);
    const key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    const msg = encodeHostProof({
      cpOrigin: base.cp_origin,
      cid: base.cid,
      machineId: base.machine_id,
      keyVersion: base.key_version,
      permitHash: await permitHash(base.permit),
      hostFingerprint: fpH,
    });
    return { sdp: sdpWith(fpH), hp: encodeBase64Url(new Uint8Array(sign(null, msg, key))) };
  };

  it('signaling back within the bound: a restart on the same connection, no permit, the frame kept', async () => {
    vi.useFakeTimers();
    const s = await established();
    try {
      s.signalingClosed(1006, true);
      s.signalingOpened();
      await flush();
      expect(restarts(s)).toEqual([{ type: 'connection.restart', cid: base.cid }]);
      expect(s.conn.snapshot).toMatchObject({ status: 'open', reconnecting: true });
      s.signal(base.cid, { type: 'connection.restarting', cid: base.cid, ice_servers: FRESH });
      s.signal(base.cid, {
        type: 'connection.ice',
        cid: base.cid,
        candidate: 'candidate:1 1 udp 1 192.0.2.7 9 typ host',
      });
      s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
      await settle();
      const restart = s.posted.filter((m) => m.t === 'restart');
      expect(restart).toEqual([
        { v: 1, t: 'restart', cid: base.cid, sdp: base.offer_sdp, ice_servers: FRESH },
      ]);
      // The candidate that came before the offer follows it.
      expect(s.posted.at(-1)).toEqual({
        v: 1,
        t: 'ice',
        cid: base.cid,
        candidate: 'candidate:1 1 udp 1 192.0.2.7 9 typ host',
      });
      s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
      s.frame({ v: 1, t: 'ice', cid: base.cid, candidate: 'candidate:2 1 udp 1 192.0.2.8 9 typ host' });
      expect(s.sent.filter((m) => m.type === 'connection.answer')).toHaveLength(2);
      expect(s.sent.at(-1)).toEqual({
        type: 'connection.ice',
        cid: base.cid,
        candidate: 'candidate:2 1 udp 1 192.0.2.8 9 typ host',
      });
      s.signal(base.cid, { type: 'connection.established', cid: base.cid });
      await flush();
      expect(s.conn.snapshot.status).toBe('open');
      expect(s.conn.snapshot.reconnecting).toBeUndefined();
      await vi.advanceTimersByTimeAsync(RESTART_TIMEOUT_MS + OPEN_JITTER_MS + LOST_MAX_MS);
      expect(s.creates).toHaveLength(1);
      expect(s.posted.filter((m) => m.t === 'close' || m.t === 'prepare')).toHaveLength(1); // the first prepare
      expect(restarts(s)).toHaveLength(1);
      expect(s.conn.snapshot.status).toBe('open');
    } finally {
      s.conn.close();
      vi.useRealTimers();
    }
  });

  it('a restart offer with another fp_H, even with a genuine HP, is refused: a fresh connection instead', async () => {
    for (const forged of [true, false]) {
      vi.useFakeTimers();
      const s = await established();
      try {
        // forged: signaling swapped fp_H, so HP fails. Else HP passes and
        // only the pin to the first certificate refuses it.
        const other = forged
          ? { sdp: sdpWith(new Uint8Array(32).fill(0x77)), hp: base.proof }
          : await signedOffer(new Uint8Array(32).fill(0x77));
        s.signal(base.cid, { type: 'connection.disconnected', cid: base.cid });
        s.signal(base.cid, { type: 'connection.restarting', cid: base.cid, ice_servers: FRESH });
        s.signal(base.cid, { type: 'connection.offer', cid: base.cid, ...other });
        await settle();
        expect(
          s.posted.filter((m) => m.t === 'restart'),
          'the frame never sees it',
        ).toHaveLength(0);
        expect(s.sent).toContainEqual({
          type: 'connection.client_error',
          cid: base.cid,
          code: 'host_identity_check_failed',
        });
        expect(s.creates).toHaveLength(2);
        expect(s.creates[1]).toMatchObject({ replaces: base.cid });
        expect(s.posted.filter((m) => m.t === 'close').at(-1)).toMatchObject({ cid: base.cid });
      } finally {
        s.conn.close();
        vi.useRealTimers();
      }
    }
  });

  it('a restart answer with another certificate is never sent: a fresh connection instead', async () => {
    const s = await established();
    s.signal(base.cid, { type: 'connection.disconnected', cid: base.cid });
    s.signal(base.cid, { type: 'connection.restarting', cid: base.cid, ice_servers: FRESH });
    s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
    await settle();
    s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(new Uint8Array(32).fill(9)) });
    s.frame({ v: 1, t: 'ice', cid: base.cid, candidate: 'candidate:2 1 udp 1 192.0.2.8 9 typ host' });
    await flush();
    expect(
      s.sent.filter((m) => m.type === 'connection.answer'),
      'only the first round',
    ).toHaveLength(1);
    expect(s.sent.filter((m) => m.type === 'connection.ice')).toHaveLength(0);
    expect(s.sent).toContainEqual({
      type: 'connection.client_error',
      cid: base.cid,
      code: 'answer_fingerprint_mismatch',
    });
    expect(s.creates).toHaveLength(2);
    s.conn.close();
  });

  it('refused (an engine below the restart, another tab, the budget): the full reconnect, never asked again', async () => {
    const s = await established();
    s.signal(base.cid, { type: 'connection.disconnected', cid: base.cid });
    s.signal(base.cid, { type: 'connection.error', cid: base.cid, code: 'rejected' });
    await flush();
    expect(s.creates).toHaveLength(2);
    expect(s.creates[1]).toMatchObject({ replaces: base.cid });
    expect(restarts(s)).toHaveLength(1);
    s.conn.close();
  });

  it('refused at the relay credential limit: waits as long as the control plane says, spending no reconnect', async () => {
    vi.useFakeTimers();
    const s = await established();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const left = s.conn.snapshot.reconnectsLeft;
      const limited = {
        type: 'about:blank',
        title: 'Too many requests',
        status: 429,
        code: 'rate_limited',
      } as const;
      s.refuseCreate.push(new ProblemError(limited, 240));
      s.signal(base.cid, { type: 'connection.disconnected', cid: base.cid });
      s.signal(base.cid, { type: 'connection.error', cid: base.cid, code: 'rejected' });
      await flush();
      expect(s.creates, 'the refused reconnect').toHaveLength(2);
      expect(s.conn.snapshot).toMatchObject({
        status: 'connecting',
        detail: MINT_WAIT_TEXT,
        reconnectsLeft: left,
      });
      await vi.advanceTimersByTimeAsync(239_000);
      expect(s.creates, 'nothing asked before the limit allows').toHaveLength(2);
      expect(s.conn.snapshot).toMatchObject({ status: 'connecting', detail: MINT_WAIT_TEXT });
      await vi.advanceTimersByTimeAsync(1_000);
      await flush();
      expect(s.creates, 'asked again once it may').toHaveLength(3);
      expect(s.conn.snapshot.reconnectsLeft, 'one reconnect spent in all').toBe(left - 1);
    } finally {
      random.mockRestore();
      s.conn.close();
      vi.useRealTimers();
    }
  });

  it('a relay credential limit that never clears: the pane stops waiting and says so', async () => {
    vi.useFakeTimers();
    const s = await established();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const limited = {
        type: 'about:blank',
        title: 'Too many requests',
        status: 429,
        code: 'rate_limited',
      } as const;
      for (let i = 0; i < 10; i++) s.refuseCreate.push(new ProblemError(limited, 600));
      s.signal(base.cid, { type: 'connection.disconnected', cid: base.cid });
      s.signal(base.cid, { type: 'connection.error', cid: base.cid, code: 'rejected' });
      await flush();
      expect(s.conn.snapshot).toMatchObject({ status: 'connecting', detail: MINT_WAIT_TEXT });
      await vi.advanceTimersByTimeAsync(600_000);
      await flush();
      expect(s.creates, 'asked once more after the wait').toHaveLength(3);
      expect(s.conn.snapshot).toMatchObject({ status: 'failed', detail: LIMITED_TEXT });
      await vi.advanceTimersByTimeAsync(MINT_WAIT_MAX_MS);
      expect(s.creates, 'never asked again by itself').toHaveLength(3);
    } finally {
      random.mockRestore();
      s.conn.close();
      vi.useRealTimers();
    }
  });

  it('an engine that never answers (v0.1.10): no connection.restarting in time is a refusal', async () => {
    vi.useFakeTimers();
    const s = await established();
    // Zero jitter, so the check after the refusal runs at once.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      s.signalingClosed(1006, true);
      s.signalingOpened();
      const asked = Date.now();
      await flush();
      expect(restarts(s)).toHaveLength(1);
      // flush moved the clock too: the deadline counts from the ask.
      await vi.advanceTimersByTimeAsync(asked + RESTART_ACCEPT_MS - 10 - Date.now());
      expect(s.creates).toHaveLength(1);
      // Then the usual path: the machine list, then the reconnect.
      await vi.advanceTimersByTimeAsync(10 + OPEN_JITTER_MS + 10);
      expect(s.creates).toHaveLength(2);
      expect(s.creates[1]).toMatchObject({ replaces: base.cid });
      expect(restarts(s)).toHaveLength(1);
    } finally {
      random.mockRestore();
      s.conn.close();
      vi.useRealTimers();
    }
  });

  it('accepted but never established in RESTART_TIMEOUT_MS: the full reconnect', async () => {
    vi.useFakeTimers();
    const s = await established();
    try {
      s.signal(base.cid, { type: 'connection.disconnected', cid: base.cid });
      await vi.advanceTimersByTimeAsync(RESTART_ACCEPT_MS - 100);
      s.signal(base.cid, { type: 'connection.restarting', cid: base.cid, ice_servers: FRESH });
      // The completion deadline counts from connection.restarting.
      await vi.advanceTimersByTimeAsync(RESTART_EVERY_MS);
      s.signal(base.cid, { type: 'connection.disconnected', cid: base.cid });
      await vi.advanceTimersByTimeAsync(RESTART_TIMEOUT_MS - RESTART_EVERY_MS - 10);
      expect(restarts(s), 'not answered, so no other takes its place').toHaveLength(1);
      expect(s.creates).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(20);
      expect(s.creates).toHaveLength(2);
      s.signal(base.cid, { type: 'connection.established', cid: base.cid });
      expect(s.conn.snapshot.status).toBe('connecting');
    } finally {
      s.conn.close();
      vi.useRealTimers();
    }
  });

  it('past RESTART_START_MS from the first sign no restart is asked: the reconnect of 9', async () => {
    vi.useFakeTimers();
    const s = await established();
    try {
      s.signalingClosed(1006, true);
      await vi.advanceTimersByTimeAsync(RESTART_START_MS + 1);
      s.signalingOpened();
      await vi.advanceTimersByTimeAsync(OPEN_JITTER_MS + 10);
      expect(restarts(s)).toHaveLength(0);
      expect(s.creates).toHaveLength(2);
    } finally {
      s.conn.close();
      vi.useRealTimers();
    }
  });

  it('bounded: one in flight, one per RESTART_EVERY_MS, RESTARTS_MAX that did not complete in the window', async () => {
    vi.useFakeTimers();
    const s = await established();
    const done = async () => {
      await answered(s);
      s.signal(base.cid, { type: 'connection.established', cid: base.cid });
      await flush();
    };
    try {
      const word = () => s.signal(base.cid, { type: 'connection.disconnected', cid: base.cid });
      word();
      word(); // one in flight
      expect(restarts(s)).toHaveLength(1);
      await done();
      word(); // within RESTART_EVERY_MS of the last
      expect(restarts(s)).toHaveLength(1);
      for (let i = 2; i <= RESTARTS_MAX + 2; i++) {
        await vi.advanceTimersByTimeAsync(RESTART_EVERY_MS);
        word();
        await done();
      }
      expect(restarts(s), 'those that complete are given back').toHaveLength(RESTARTS_MAX + 2);
      const before = restarts(s).length;
      for (let i = 1; i <= RESTARTS_MAX; i++) {
        await vi.advanceTimersByTimeAsync(RESTART_EVERY_MS);
        word();
        await flush();
        expect(restarts(s), 'the path is lost again before the last one completed').toHaveLength(before + i);
        await answered(s);
      }
      await vi.advanceTimersByTimeAsync(RESTART_EVERY_MS);
      word();
      await flush();
      expect(restarts(s)).toHaveLength(before + RESTARTS_MAX);
      expect(s.creates).toHaveLength(1);
      expect(types(s).filter((t) => t === 'connection.client_error')).toHaveLength(0);
    } finally {
      s.conn.close();
      vi.useRealTimers();
    }
  });

  it('the word that the first restart is done, come after the second began, completes nothing', async () => {
    vi.useFakeTimers();
    const s = await established();
    try {
      s.signal(base.cid, { type: 'connection.disconnected', cid: base.cid });
      await answered(s);
      await vi.advanceTimersByTimeAsync(RESTART_EVERY_MS);
      s.signal(base.cid, { type: 'connection.disconnected', cid: base.cid });
      await flush();
      s.signal(base.cid, { type: 'connection.restarting', cid: base.cid, ice_servers: FRESH });
      s.signal(base.cid, { type: 'connection.established', cid: base.cid });
      await flush();
      expect(s.conn.snapshot.reconnecting).toBe(true);
      s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
      await settle();
      expect(s.posted.filter((m) => m.t === 'restart')).toHaveLength(2);
      s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
      s.signal(base.cid, { type: 'connection.established', cid: base.cid });
      await flush();
      expect(s.conn.snapshot.reconnecting).toBeUndefined();
      expect(s.creates).toHaveLength(1);
    } finally {
      s.conn.close();
      vi.useRealTimers();
    }
  });

  it('a frame never asks: its disconnected shows reconnecting and sends a heartbeat, at most one in 5 s', async () => {
    const s = await established();
    for (let i = 0; i < 5; i++) s.frame({ v: 1, t: 'state', cid: base.cid, s: 'disconnected' });
    await flush();
    expect(restarts(s)).toHaveLength(0);
    expect(types(s).filter((t) => t === 'heartbeat')).toHaveLength(1);
    expect(s.conn.snapshot).toMatchObject({ status: 'open', reconnecting: true });
    s.frame({ v: 1, t: 'state', cid: base.cid, s: 'open', path: 'direct' });
    expect(s.conn.snapshot.reconnecting).toBeUndefined();
    expect(s.creates).toHaveLength(1);
    s.conn.close();
  });

  it('online: asks on the socket it has, saying nothing until the CP takes it', async () => {
    const s = await established();
    window.dispatchEvent(new Event('offline'));
    window.dispatchEvent(new Event('online'));
    await flush();
    expect(restarts(s)).toEqual([{ type: 'connection.restart', cid: base.cid }]);
    expect(s.conn.snapshot.reconnecting).toBeUndefined();
    s.signal(base.cid, { type: 'connection.restarting', cid: base.cid, ice_servers: FRESH });
    expect(s.conn.snapshot.reconnecting).toBe(true);
    s.conn.close();
  });

  it('online against an engine that cannot restart (v0.1.10) changes nothing: no reconnect, no cap spent', async () => {
    for (const answer of ['refused', 'none'] as const) {
      vi.useFakeTimers();
      const s = await established();
      try {
        const left = s.limiter.left(s.key);
        const posted = s.posted.length;
        window.dispatchEvent(new Event('offline'));
        window.dispatchEvent(new Event('online'));
        await flush();
        expect(restarts(s)).toHaveLength(1);
        if (answer === 'refused')
          s.signal(base.cid, { type: 'connection.error', cid: base.cid, code: 'rejected' });
        await vi.advanceTimersByTimeAsync(RESTART_ACCEPT_MS + OPEN_JITTER_MS + LOST_MAX_MS);
        expect(s.creates, answer).toHaveLength(1);
        expect(s.limiter.left(s.key), answer).toBe(left);
        expect(s.posted.length, `${answer}: nothing posted to the frame`).toBe(posted);
        expect(s.conn.snapshot, answer).toMatchObject({ status: 'open' });
        expect(s.conn.snapshot.reconnecting, answer).toBeUndefined();
      } finally {
        s.conn.close();
        vi.useRealTimers();
      }
    }
  });

  it('online, taken, then never established: the fallback, as for any taken restart', async () => {
    vi.useFakeTimers();
    const s = await established();
    try {
      window.dispatchEvent(new Event('online'));
      await flush();
      s.signal(base.cid, { type: 'connection.restarting', cid: base.cid, ice_servers: FRESH });
      await vi.advanceTimersByTimeAsync(RESTART_TIMEOUT_MS + 10);
      expect(s.creates).toHaveLength(2);
      expect(s.creates[1]).toMatchObject({ replaces: base.cid });
    } finally {
      s.conn.close();
      vi.useRealTimers();
    }
  });

  it("a frame cannot move the start bound: its disconnected and open leave D's first sign alone", async () => {
    vi.useFakeTimers();
    const s = await established();
    try {
      // Only the frame's word, which must not start the bound.
      s.frame({ v: 1, t: 'state', cid: base.cid, s: 'disconnected' });
      await vi.advanceTimersByTimeAsync(RESTART_START_MS + 1000);
      s.signal(base.cid, { type: 'connection.disconnected', cid: base.cid });
      expect(restarts(s), "the bound counts from the host's word").toHaveLength(1);
    } finally {
      s.conn.close();
      vi.useRealTimers();
    }
    vi.useFakeTimers();
    const t = await established();
    try {
      // D's own sign; the frame's open does not clear it.
      window.dispatchEvent(new Event('offline'));
      t.frame({ v: 1, t: 'state', cid: base.cid, s: 'open', path: 'direct' });
      await vi.advanceTimersByTimeAsync(RESTART_START_MS + 1000);
      t.signal(base.cid, { type: 'connection.disconnected', cid: base.cid });
      expect(restarts(t), 'past the bound from offline').toHaveLength(0);
    } finally {
      t.conn.close();
      vi.useRealTimers();
    }
  });

  it('a frame holds "Reconnecting" HINT_MAX_MS at most', async () => {
    vi.useFakeTimers();
    const s = await established();
    try {
      s.frame({ v: 1, t: 'state', cid: base.cid, s: 'disconnected' });
      expect(s.conn.snapshot.reconnecting).toBe(true);
      await vi.advanceTimersByTimeAsync(HINT_MAX_MS + 10);
      expect(s.conn.snapshot.reconnecting).toBeUndefined();
      expect(s.conn.snapshot.status).toBe('open');
    } finally {
      s.conn.close();
      vi.useRealTimers();
    }
  });

  it('a restart that fails over the reconnect cap ends the old attempt, as limited', async () => {
    const s = await established();
    while (s.limiter.left(s.key) > 0) s.limiter.take(s.key);
    s.signal(base.cid, { type: 'connection.disconnected', cid: base.cid });
    s.signal(base.cid, { type: 'connection.error', cid: base.cid, code: 'rejected' });
    await flush();
    expect(s.creates).toHaveLength(1);
    expect(s.posted.at(-1)).toMatchObject({ t: 'close', cid: base.cid });
    expect(s.conn.snapshot.status).toBe('limited');
    s.frame({ v: 1, t: 'state', cid: base.cid, s: 'open', path: 'direct' });
    expect(s.conn.snapshot.status).toBe('limited');
    s.conn.close();
  });

  it("a restart given up while signaling is lost sends nothing more of the frame's for it", async () => {
    vi.useFakeTimers();
    const s = await established();
    try {
      s.signalingClosed(1006, true);
      s.signalingOpened();
      await flush();
      s.signal(base.cid, { type: 'connection.restarting', cid: base.cid, ice_servers: FRESH });
      s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
      await settle();
      s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(new Uint8Array(32).fill(9)) });
      const sent = s.sent.length;
      s.frame({ v: 1, t: 'ice', cid: base.cid, candidate: 'candidate:2 1 udp 1 192.0.2.8 9 typ host' });
      s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
      expect(s.sent.length).toBe(sent);
    } finally {
      s.conn.close();
      vi.useRealTimers();
    }
  });

  it('a connection not yet established, or a view that ended, is never asked about', async () => {
    const s = await connected(base);
    s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
    await settle();
    s.signal(base.cid, { type: 'connection.disconnected', cid: base.cid });
    s.signalingClosed(1006, true);
    s.signalingOpened();
    window.dispatchEvent(new Event('online'));
    await flush();
    expect(restarts(s)).toHaveLength(0);
    s.conn.close();
  });

  // 11 and 17 together: an 'auto' attempt with a relay keeps its fallback
  // until the host said established and the frame open; a restart begun
  // before the frame's open must not lose that open.
  describe('the fallback across a restart', () => {
    /** Connected with a relay handed out, its offer answered and the host's
     * established in, the frame not yet open. */
    const establishedNotOpen = async () => {
      const s = await connected(base, { relay: true });
      s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
      await settle();
      s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
      s.signal(base.cid, { type: 'connection.established', cid: base.cid });
      await flush();
      return s;
    };
    const open = (s: Awaited<ReturnType<typeof establishedNotOpen>>) =>
      s.frame({ v: 1, t: 'state', cid: base.cid, s: 'open', path: 'direct' });

    it('hard: the frame opens during the restart, which then completes: no fallback, one permit, open', async () => {
      vi.useFakeTimers();
      const s = await establishedNotOpen();
      try {
        s.signalingClosed(1006, true);
        s.signalingOpened();
        await flush();
        expect(restarts(s)).toHaveLength(1);
        open(s);
        await answered(s);
        s.signal(base.cid, { type: 'connection.established', cid: base.cid });
        await vi.advanceTimersByTimeAsync(2 * AUTO_FALLBACK_MS);
        expect(s.creates).toHaveLength(1);
        expect(s.conn.snapshot.status).toBe('open');
      } finally {
        s.conn.close();
        vi.useRealTimers();
      }
    });

    it('soft: the frame opens while the ask waits, which is then refused: no fallback, one permit, open', async () => {
      for (const answer of ['refused', 'none'] as const) {
        vi.useFakeTimers();
        const s = await establishedNotOpen();
        try {
          window.dispatchEvent(new Event('offline'));
          window.dispatchEvent(new Event('online'));
          await flush();
          expect(restarts(s), answer).toHaveLength(1);
          open(s);
          if (answer === 'refused')
            s.signal(base.cid, { type: 'connection.error', cid: base.cid, code: 'rejected' });
          await vi.advanceTimersByTimeAsync(2 * AUTO_FALLBACK_MS);
          expect(s.creates, answer).toHaveLength(1);
          expect(s.conn.snapshot.status, answer).toBe('open');
        } finally {
          s.conn.close();
          vi.useRealTimers();
        }
      }
    });

    it('open first, then a restart, then its established: no fallback, one permit, open', async () => {
      vi.useFakeTimers();
      const s = await connected(base, { relay: true });
      try {
        s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
        await settle();
        s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
        open(s as Awaited<ReturnType<typeof establishedNotOpen>>);
        s.signal(base.cid, { type: 'connection.established', cid: base.cid });
        s.signalingClosed(1006, true);
        s.signalingOpened();
        await flush();
        expect(restarts(s)).toHaveLength(1);
        await answered(s);
        s.signal(base.cid, { type: 'connection.established', cid: base.cid });
        await vi.advanceTimersByTimeAsync(2 * AUTO_FALLBACK_MS);
        expect(s.creates).toHaveLength(1);
        expect(s.conn.snapshot.status).toBe('open');
      } finally {
        s.conn.close();
        vi.useRealTimers();
      }
    });
  });
});
