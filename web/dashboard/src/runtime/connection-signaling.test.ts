// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProblemError } from '@/api/client';
import type { FrameOut } from '@/api/types';
import { CHECK_TIMEOUT_MS, LOST_MAX_MS, OPEN_JITTER_MS, RECHECK_MS, ResourceConnection } from './connection';
import type { FrameHostLike } from './frame-host';
import { BUILD, flush, FP, sdpWith, setup, terminal, connected, base } from '@/test-connection';

describe('ResourceConnection: signaling lost', () => {
  beforeEach(() => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const live = async () => {
    const s = await connected(base);
    s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
    await flush();
    s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
    s.frame({ v: 1, t: 'state', cid: base.cid, s: 'open', path: 'direct' });
    await flush();
    expect(s.conn.snapshot.status).toBe('open');
    // The offer check runs on WebCrypto, outside the timers: faked only now.
    vi.useFakeTimers();
    return s;
  };
  const closesPosted = (s: { posted: FrameOut[] }) => s.posted.filter((m) => m.t === 'close');

  it('keeps the frame up, and reconnects once signaling is open and the machine online, spending one reconnect', async () => {
    const s = await live();
    s.machine.online = false;
    s.signalingClosed(4000, true);
    await flush();
    expect(closesPosted(s), 'the frame keeps its connection').toEqual([]);
    expect(s.conn.snapshot).toMatchObject({ status: 'open', path: 'direct', reconnectsLeft: 3 });
    expect(s.conn.snapshot.detail).toMatch(/Signaling lost/);
    s.machine.online = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(s.creates.length, 'no reconnect while signaling is down').toBe(1);
    s.machine.online = false;
    s.signalingOpened();
    await vi.advanceTimersByTimeAsync(OPEN_JITTER_MS);
    expect(s.creates.length, 'no reconnect while the machine is offline').toBe(1);
    s.machine.online = true;
    await vi.advanceTimersByTimeAsync(8_000);
    await flush();
    expect(s.creates.length, 'reconnected without a click').toBe(2);
    expect(closesPosted(s)).toEqual([{ v: 1, t: 'close', cid: base.cid, reason: 'user' }]);
    expect(s.sent.filter((m) => m.type === 'connection.open')).toHaveLength(2);
    expect(s.conn.snapshot.reconnectsLeft).toBe(2);
    const checks = s.listed();
    s.signalingOpened();
    await vi.advanceTimersByTimeAsync(LOST_MAX_MS);
    expect(s.creates.length).toBe(2);
    expect(s.listed(), 'the wait ended with the reconnect').toBe(checks);
  });

  it('4001 (signed out) ends the connection at once and never reconnects', async () => {
    const s = await live();
    s.signalingClosed(4001, false);
    await flush();
    expect(closesPosted(s)).toEqual([{ v: 1, t: 'close', cid: base.cid, reason: 'signout' }]);
    expect(s.conn.snapshot.status).toBe('closed');
    s.signalingOpened();
    await vi.advanceTimersByTimeAsync(LOST_MAX_MS);
    expect(s.creates.length).toBe(1);
  });

  it('a close that is not reopened (4002) ends the connection at once', async () => {
    const s = await live();
    s.signalingClosed(4002, false);
    await flush();
    expect(closesPosted(s)).toEqual([{ v: 1, t: 'close', cid: base.cid, reason: 'error' }]);
    expect(s.conn.snapshot.status).toBe('failed');
    s.signalingOpened();
    await vi.advanceTimersByTimeAsync(LOST_MAX_MS);
    expect(s.creates.length).toBe(1);
  });

  it('signed out while signaling was lost: ends at the first check that reaches the CP', async () => {
    const s = await live();
    s.machine.refuse = new Error('network');
    s.signalingClosed(4000, true);
    await vi.advanceTimersByTimeAsync(RECHECK_MS * 3);
    expect(closesPosted(s), 'the CP unreachable: the frame stays').toEqual([]);
    s.machine.refuse = new ProblemError({
      type: 'about:blank',
      title: 'x',
      status: 401,
      code: 'unauthenticated',
    });
    await vi.advanceTimersByTimeAsync(8_000);
    expect(closesPosted(s)).toEqual([{ v: 1, t: 'close', cid: base.cid, reason: 'signout' }]);
    s.machine.refuse = null;
    s.signalingOpened();
    await vi.advanceTimersByTimeAsync(LOST_MAX_MS);
    expect(s.creates.length).toBe(1);
  });

  it('the machine removed while signaling was lost: ends, no reconnect', async () => {
    const s = await live();
    s.machine.status = 'revoked';
    s.signalingClosed(4000, true);
    s.signalingOpened();
    await vi.advanceTimersByTimeAsync(OPEN_JITTER_MS);
    expect(closesPosted(s)).toEqual([{ v: 1, t: 'close', cid: base.cid, reason: 'revoked' }]);
    expect(s.conn.snapshot).toMatchObject({ status: 'closed', revoked: true });
    await vi.advanceTimersByTimeAsync(LOST_MAX_MS);
    expect(s.creates.length).toBe(1);
  });

  it('stops waiting after a lease, when the host has ended the connection', async () => {
    const s = await live();
    s.machine.refuse = new Error('network');
    s.signalingClosed(4000, true);
    await vi.advanceTimersByTimeAsync(LOST_MAX_MS - 10_000);
    expect(closesPosted(s)).toEqual([]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(closesPosted(s)).toEqual([{ v: 1, t: 'close', cid: base.cid, reason: 'error' }]);
    expect(s.conn.snapshot.status).toBe('closed');
    const checks = s.listed();
    s.machine.refuse = null;
    s.signalingOpened();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.creates.length).toBe(1);
    expect(s.listed()).toBe(checks);
  });

  it('a click while waiting ends the wait: the recovery spends nothing more', async () => {
    const s = await live();
    s.machine.online = false;
    s.signalingClosed(4000, true);
    const clicked = s.conn.reconnect();
    await flush();
    await clicked;
    expect(s.creates.length).toBe(2);
    s.machine.online = true;
    s.signalingOpened();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.creates.length).toBe(2);
  });

  it('closing the tab ends the wait', async () => {
    const s = await live();
    s.signalingClosed(4000, true);
    s.conn.close();
    const checks = s.listed();
    s.signalingOpened();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.creates.length).toBe(1);
    expect(s.listed()).toBe(checks);
  });
});

describe('ResourceConnection: signaling lost, over the cap and refused', () => {
  beforeEach(() => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const live = async () => {
    const s = await connected(base);
    s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
    await flush();
    s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
    s.frame({ v: 1, t: 'state', cid: base.cid, s: 'open', path: 'direct' });
    await flush();
    vi.useFakeTimers();
    return s;
  };
  const closesPosted = (s: { posted: FrameOut[] }) => s.posted.filter((m) => m.t === 'close');
  const unauthenticated = () =>
    new ProblemError({ type: 'about:blank', title: 'x', status: 401, code: 'unauthenticated' });

  for (const gone of ['signed out', 'machine removed'] as const) {
    it(`over the reconnect cap the kept connection is still watched: ${gone} ends it at the next check`, async () => {
      const s = await live();
      for (let i = 0; i < 3; i++) s.limiter.take(s.key);
      s.signalingClosed(4000, true);
      s.signalingOpened();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(s.creates.length, 'no reconnect over the cap').toBe(1);
      expect(closesPosted(s), 'the frame is kept while it may live').toEqual([]);
      expect(s.conn.snapshot.detail).toMatch(/reconnect limit/);
      if (gone === 'signed out') s.machine.refuse = unauthenticated();
      else s.machine.status = 'revoked';
      await vi.advanceTimersByTimeAsync(8_000 * 1.2 + 100);
      expect(closesPosted(s)).toEqual([
        { v: 1, t: 'close', cid: base.cid, reason: gone === 'signed out' ? 'signout' : 'revoked' },
      ]);
    });
  }

  it('a machine-list request that never answers does not stop the checks', async () => {
    const s = await live();
    s.machine.hang = true;
    s.signalingClosed(1006, true);
    await vi.advanceTimersByTimeAsync(RECHECK_MS * 1.2);
    expect(s.listed(), 'the first check hangs').toBe(1);
    s.machine.hang = false;
    s.machine.status = 'revoked';
    s.signalingOpened();
    await vi.advanceTimersByTimeAsync(CHECK_TIMEOUT_MS + 2_000 * 1.2 + 100);
    expect(closesPosted(s)).toEqual([{ v: 1, t: 'close', cid: base.cid, reason: 'revoked' }]);
  });

  for (const read of ['answered', 'still asked for'] as const) {
    it(`a machine removed while signaling was down is not asked for on a list ${read} before it came back`, async () => {
      const s = await live();
      const machines = s.deps.api.machines;
      let answer = () => {};
      const held = new Promise<void>((r) => (answer = r));
      s.deps.api.machines = async (o) => {
        const list = await machines(o);
        if (read === 'still asked for' && s.listed() === 1) await held;
        return list;
      };
      s.signalingClosed(4000, true);
      await vi.advanceTimersByTimeAsync(RECHECK_MS + 100);
      expect(s.listed(), 'precondition: read while signaling is down').toBe(1);
      s.machine.status = 'revoked';
      vi.spyOn(Math, 'random').mockReturnValue(0);
      s.signalingOpened();
      answer();
      await vi.advanceTimersByTimeAsync(100);
      await flush();
      expect(s.creates.length, 'a permit was asked for the removed machine').toBe(1);
      expect(s.conn.snapshot).toMatchObject({ status: 'closed', revoked: true });
    });
  }

  it('the lease bound is its own timer: it ends the wait on time, whatever the checks do', async () => {
    const s = await live();
    s.machine.hang = true;
    s.signalingClosed(4000, true);
    await vi.advanceTimersByTimeAsync(LOST_MAX_MS - 1);
    expect(closesPosted(s)).toEqual([]);
    await vi.advanceTimersByTimeAsync(2);
    expect(closesPosted(s)).toEqual([{ v: 1, t: 'close', cid: base.cid, reason: 'error' }]);
  });

  for (const code of ['rate_limited', 'unavailable'] as const) {
    it(`a reconnect refused ${code} waits and tries again, without spending the reconnect`, async () => {
      const s = await live();
      s.refuseCreate.push(new ProblemError({ type: 'about:blank', title: code, status: 429, code }));
      s.signalingClosed(4000, true);
      s.signalingOpened();
      await vi.advanceTimersByTimeAsync(OPEN_JITTER_MS);
      await flush();
      expect(s.creates.length, 'the refused permit request').toBe(2);
      expect(s.conn.snapshot).toMatchObject({ status: 'connecting', reconnectsLeft: 3 });
      await vi.advanceTimersByTimeAsync(8_000 * 1.2);
      await flush();
      expect(s.creates.length, 'tried again').toBe(3);
      expect(s.sent.filter((m) => m.type === 'connection.open')).toHaveLength(2);
      expect(s.conn.snapshot.reconnectsLeft, 'one reconnect spent in all').toBe(2);
    });
  }

  it('the check after a socket opens is jittered, so that tabs spread out', async () => {
    const s = await live();
    s.signalingClosed(4000, true);
    await vi.advanceTimersByTimeAsync(30_000);
    const before = s.listed();
    vi.spyOn(Math, 'random').mockReturnValue(0.9);
    s.signalingOpened();
    await vi.advanceTimersByTimeAsync(0.9 * OPEN_JITTER_MS - 100);
    expect(s.listed(), 'not at once').toBe(before);
    await vi.advanceTimersByTimeAsync(200);
    expect(s.listed()).toBe(before + 1);
  });

  it("a page's connections share one machine-list request", async () => {
    const s = await live();
    const host2: FrameHostLike = {
      onMessage: null,
      onLoad: null,
      mount: () => {},
      load: () => {},
      reload: () => {},
      blank: () => {},
      unmount: () => {},
      post: (m) => {
        if (m.t === 'prepare')
          setTimeout(() => host2.onMessage?.({ v: 1, t: 'fp', fp_b: encodeBase64Url(FP) }), 0);
      },
    };
    const other = new ResourceConnection({
      ...s.deps,
      host: host2,
      resource: { ...terminal, ref: { kind: 'terminal', id: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9VX' } },
    });
    void other.start(document.createElement('div'));
    host2.onMessage?.({ v: 1, t: 'ready', build: BUILD });
    await flush();
    expect(s.creates.length, 'precondition: the second connection has its permit').toBe(2);
    s.signalingClosed(4000, true);
    await vi.advanceTimersByTimeAsync(RECHECK_MS * 1.2);
    expect(s.listed(), 'one request for both').toBe(1);
  });

  it('a tab shown again checks at once (its timers were throttled)', async () => {
    const s = await live();
    s.signalingClosed(4000, true);
    await vi.advanceTimersByTimeAsync(30_000);
    const before = s.listed();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(1);
    expect(s.listed()).toBe(before + 1);
  });
});

describe('ResourceConnection: signaling opens with the pane', () => {
  const starting = (ready: () => Promise<void>) => {
    const s = setup(base);
    const asked = vi.fn(ready);
    s.deps.signaling.ready = asked;
    void s.conn.start(document.createElement('div'));
    return { s, asked };
  };

  it('while the frame loads, before anything is asked of the control plane', async () => {
    const { s, asked } = starting(async () => {});
    await flush();
    expect(asked).toHaveBeenCalledOnce();
    expect(s.posted, 'the frame has not loaded').toEqual([]);
    expect(s.creates).toEqual([]);
    s.conn.close();
  });

  it('a socket that would not open then leaves the opening to the send', async () => {
    const { s } = starting(() => Promise.reject(new Error('no socket')));
    s.frame({ v: 1, t: 'ready', build: BUILD });
    await flush();
    expect(s.sent.map((m) => m.type)).toEqual(['connection.open']);
    s.conn.close();
  });
});
