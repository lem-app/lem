// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A connection that died while the page was away: what the pane says until the next one is there.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FrameIn } from '@/api/types';
import { base, BUILD, connected, flush, FP, sdpWith, setup } from '@/test-connection';
import {
  DEVICE_OFFLINE,
  HINT_MAX_MS,
  LOST_MAX_MS,
  OPEN_JITTER_MS,
  RECHECK_MS,
  RESTART_ACCEPT_MS,
  WAKE_MS,
} from './connection';
import { MACHINE_OFFLINE } from './reconnect';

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
    await vi.advanceTimersByTimeAsync(LOST_MAX_MS);
    expect(s.creates, "the frame's word connects nothing").toHaveLength(1);
  });

  /** The control plane knows nothing more of the old connection: a new one is the only way. */
  const signalingBack = async () => {
    s.signalingOpened();
    s.signal(base.cid, { type: 'connection.error', cid: base.cid, code: 'rejected' });
    await vi.advanceTimersByTimeAsync(OPEN_JITTER_MS);
    await flush();
  };

  it('signaling does not come back: it says so at the limit, and connects again once it does', async () => {
    s.signalingClosed(1006, true);
    s.frame(gone('failed'));
    await vi.advanceTimersByTimeAsync(HINT_MAX_MS);
    expect(s.conn.snapshot).toMatchObject(FAILED);
    await vi.advanceTimersByTimeAsync(HINT_MAX_MS);
    expect(s.conn.snapshot, 'the checks behind it change nothing').toMatchObject(FAILED);
    s.signalingOpened();
    await vi.advanceTimersByTimeAsync(OPEN_JITTER_MS);
    await flush();
    expect(s.creates).toHaveLength(2);
    expect(s.conn.snapshot.status).toBe('connecting');
  });

  it('a connect again that never gets through: it says so at the limit, and no try takes that back', async () => {
    s.refuseCreate.push(...Array.from({ length: 100 }, () => new TypeError('Load failed')));
    s.signalingClosed(1006, true);
    s.frame(gone('failed'));
    await signalingBack();
    await vi.advanceTimersByTimeAsync(HINT_MAX_MS);
    expect(s.conn.snapshot).toMatchObject(FAILED);
    const tried = s.creates.length;
    statuses.length = 0;
    await vi.advanceTimersByTimeAsync(HINT_MAX_MS);
    expect(s.creates.length).toBeGreaterThan(tried);
    expect(statuses).not.toContain('connecting');
    s.refuseCreate.length = 0;
    await vi.advanceTimersByTimeAsync(HINT_MAX_MS);
    await flush();
    expect(s.conn.snapshot.status).toBe('connecting');
  });

  it('a failure on screen as signaling is lost: connecting, and the same failure at the limit', async () => {
    s.signalingClosed(1006, true);
    s.frame(gone('failed'));
    // The permit came, and the socket to open it on did not.
    vi.spyOn(s.deps.signaling, 'send').mockRejectedValue(new Error('signaling unavailable'));
    await signalingBack();
    expect(s.conn.snapshot).toMatchObject({ status: 'failed', detail: 'signaling unavailable' });
    s.signalingClosed(1006, true);
    expect(s.conn.snapshot.status).toBe('connecting');
    await vi.advanceTimersByTimeAsync(HINT_MAX_MS);
    expect(s.conn.snapshot).toMatchObject({ status: 'failed', detail: 'signaling unavailable' });
  });

  for (const signaling of ['up', 'lost'] as const)
    it(`the machine is offline, signaling ${signaling}: said as the control plane says it, and connected again once it is back`, async () => {
      s.machine.online = false;
      if (signaling === 'lost') s.signalingClosed(1006, true);
      s.frame(gone('failed'));
      if (signaling === 'lost') s.signalingOpened();
      else shown('visible');
      await vi.advanceTimersByTimeAsync(RESTART_ACCEPT_MS + OPEN_JITTER_MS);
      await flush();
      expect(s.conn.snapshot).toMatchObject({ status: 'offline', detail: MACHINE_OFFLINE });
      await vi.advanceTimersByTimeAsync(2 * HINT_MAX_MS);
      expect(s.conn.snapshot.status).toBe('offline');
      expect(s.creates).toHaveLength(1);
      s.machine.online = true;
      await vi.advanceTimersByTimeAsync(10_000 + RESTART_ACCEPT_MS + OPEN_JITTER_MS);
      await flush();
      expect(s.creates).toHaveLength(2);
      expect(s.conn.snapshot.status).toBe('connecting');
    });

  it('a list that says offline covers no connection that is up, and has the host asked before it is made anew', async () => {
    const asked = () => s.sent.filter((m) => m.type === 'connection.restart').length;
    for (let n = 1; n <= 2; n++) {
      s.machine.online = false;
      shown('visible');
      await vi.advanceTimersByTimeAsync(HINT_MAX_MS);
      expect(s.conn.snapshot.status).toBe('open');
      s.machine.online = true;
      for (let ms = 0; ms < 10_000 && asked() < n; ms += 500) await vi.advanceTimersByTimeAsync(500);
      expect(asked()).toBe(n);
      s.signal(base.cid, { type: 'connection.restarting', cid: base.cid, ice_servers: [] });
      s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
      await vi.waitFor(() => expect(s.posted.filter((m) => m.t === 'restart')).toHaveLength(n));
      s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
      s.signal(base.cid, { type: 'connection.established', cid: base.cid });
      await vi.advanceTimersByTimeAsync(HINT_MAX_MS);
    }
    expect(s.creates).toHaveLength(1);
    expect(new Set(statuses)).toEqual(new Set(['open']));
  });

  it('the machine is offline, and only the frame has said a word: nothing is asked or connected on it', async () => {
    s.machine.online = false;
    s.frame(gone('failed'));
    await vi.advanceTimersByTimeAsync(HINT_MAX_MS);
    s.machine.online = true;
    await vi.advanceTimersByTimeAsync(LOST_MAX_MS);
    expect(s.creates).toHaveLength(1);
  });

  it('this device is offline: said at once, and connected again once it is not', async () => {
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    window.dispatchEvent(new Event('offline'));
    s.signalingClosed(1006, true);
    expect(s.conn.snapshot.status, 'the connection may be up all the same').toBe('open');
    s.frame(gone('failed'));
    expect(s.conn.snapshot).toMatchObject({ status: 'failed', detail: DEVICE_OFFLINE });
    onLine.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    expect(s.conn.snapshot.status).toBe('connecting');
    await signalingBack();
    expect(s.creates).toHaveLength(2);
  });

  it('shown while the radio is not up yet: no word of it for WAKE_MS', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    shown('visible');
    s.signalingClosed(1006, true);
    s.frame(gone('failed'));
    await vi.advanceTimersByTimeAsync(WAKE_MS - 10);
    expect(s.conn.snapshot.status).toBe('connecting');
    await vi.advanceTimersByTimeAsync(10);
    expect(s.conn.snapshot).toMatchObject({ status: 'failed', detail: DEVICE_OFFLINE });
  });

  it('Try again with this device offline: says so, and connects once it is back', async () => {
    const left = s.limiter.left(s.key);
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    s.refuseCreate.push(new TypeError('Load failed'));
    void s.conn.reconnect();
    await flush();
    expect(s.conn.snapshot).toMatchObject({ status: 'failed', detail: DEVICE_OFFLINE, reconnectsLeft: left });
    onLine.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    await flush();
    expect(s.creates).toHaveLength(3);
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
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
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

describe('ResourceConnection: a frame that did not load', () => {
  const NOT_LOADED = { status: 'failed', detail: 'the frame did not load' };
  const LOAD_MS = 15_000;
  // The longest wait between two tries, its jitter included.
  const PAUSE_MS = 8_000 * 1.2;
  let s: ReturnType<typeof setup>;

  beforeEach(async () => {
    vi.useFakeTimers();
    s = setup(base, { kind: 'app' });
    void s.conn.start(document.createElement('div'));
    await vi.advanceTimersByTimeAsync(LOAD_MS);
    expect(s.conn.snapshot).toMatchObject(NOT_LOADED);
  });
  afterEach(() => {
    s.conn.close();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('is loaded again for as long as it takes, behind the words and off the limit, and then connects', async () => {
    const statuses = new Set<string>();
    s.conn.subscribe(() => statuses.add(s.conn.snapshot.status));
    await vi.advanceTimersByTimeAsync(LOST_MAX_MS);
    const tried = s.reloads();
    expect(tried).toBeGreaterThan(5);
    await vi.advanceTimersByTimeAsync(LOAD_MS + PAUSE_MS);
    expect(s.reloads()).toBeGreaterThan(tried);
    expect([...statuses].filter((x) => x !== 'failed')).toEqual([]);
    expect(s.conn.snapshot).toMatchObject({ ...NOT_LOADED, reconnectsLeft: 3 });
    s.machine.refuse = new TypeError('Load failed');
    await vi.advanceTimersByTimeAsync(LOAD_MS);
    s.machine.refuse = null;
    const before = s.reloads();
    await vi.advanceTimersByTimeAsync(PAUSE_MS);
    expect(s.reloads()).toBe(before + 1);
    s.frame({ v: 1, t: 'ready', build: BUILD });
    await flush();
    expect(s.creates).toHaveLength(1);
    expect(s.conn.snapshot).toMatchObject({ status: 'connecting', reconnectsLeft: 3 });
  });

  const signs: [string, () => void][] = [
    ['the browser is online', () => window.dispatchEvent(new Event('online'))],
    ['the page is shown', () => shown('visible')],
    ['signaling is open again', () => s.signalingOpened()],
  ];
  it.each(signs)('is loaded again at once when %s', async (_, sign) => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    s.machine.refuse = new TypeError('Load failed');
    await vi.advanceTimersByTimeAsync(4 * RECHECK_MS);
    s.machine.refuse = null;
    expect(s.reloads()).toBe(0);
    sign();
    await vi.advanceTimersByTimeAsync(1);
    expect(s.reloads()).toBe(1);
  });

  describe('while it is being loaded again', () => {
    beforeEach(async () => {
      await vi.advanceTimersByTimeAsync(2 * RECHECK_MS);
      expect(s.reloads()).toBe(1);
    });

    it('Try again loads it at once, and the words come again only if that fails too', async () => {
      void s.conn.reconnect();
      await vi.advanceTimersByTimeAsync(0);
      expect(s.reloads()).toBe(2);
      expect(s.conn.snapshot).toMatchObject({ status: 'connecting', reconnectsLeft: 2 });
      await vi.advanceTimersByTimeAsync(LOAD_MS - 1);
      expect(s.conn.snapshot.status).toBe('connecting');
      await vi.advanceTimersByTimeAsync(1);
      expect(s.conn.snapshot).toMatchObject(NOT_LOADED);
    });

    it('Try again: the load it takes the place of does not end it when its own time is up', async () => {
      void s.conn.reconnect();
      await vi.advanceTimersByTimeAsync(LOAD_MS - 1);
      s.frame({ v: 1, t: 'ready', build: BUILD });
      await flush();
      expect(s.creates).toHaveLength(1);
    });

    it('the browser is online: that load is given up for another, whatever the backoff had come to', async () => {
      for (let ms = 0; ms < 5 * LOAD_MS && s.reloads() < 4; ms += RECHECK_MS)
        await vi.advanceTimersByTimeAsync(RECHECK_MS);
      expect(s.reloads()).toBe(4);
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(1.2 * RECHECK_MS);
      expect(s.reloads()).toBe(5);
    });

    it('signed out meanwhile: says so, and is not loaded again', async () => {
      s.signalingClosed(4001, false);
      await vi.advanceTimersByTimeAsync(4 * LOAD_MS);
      expect(s.conn.snapshot).toMatchObject({ status: 'closed', detail: 'Signed out.' });
      expect(s.reloads()).toBe(1);
    });
  });

  it('is not loaded again once the page has put its pane away', async () => {
    Object.assign(s.deps, { revive: () => false });
    await vi.advanceTimersByTimeAsync(4 * LOAD_MS);
    expect(s.reloads()).toBe(0);
  });
});

it('a document that loads and is no frame: loaded again within seconds, connecting until the limit', async () => {
  vi.useFakeTimers();
  const s = setup(base, { kind: 'app' });
  void s.conn.start(document.createElement('div'));
  await vi.advanceTimersByTimeAsync(0);
  s.documentLoaded();
  await vi.advanceTimersByTimeAsync(2.2 * RECHECK_MS);
  expect(s.reloads()).toBe(1);
  expect(s.conn.snapshot.status).toBe('connecting');
  await vi.advanceTimersByTimeAsync(HINT_MAX_MS);
  expect(s.conn.snapshot).toMatchObject({ status: 'failed', detail: 'the frame did not load' });
  s.conn.close();
  vi.useRealTimers();
});
