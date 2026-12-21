// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProblemError } from '@/api/client';
import type { FrameIn } from '@/api/types';
import { LOST_MAX_MS, OPEN_JITTER_MS, RECHECK_MS, NO_KEY_TEXT, offerMode } from './connection';
import { BUILD, flush, FP, sdpWith, setup, connected, base, SHARE } from '@/test-connection';

describe('ResourceConnection: a terminal or app shared with the user (guest)', () => {
  // A guest's browser holds no key of the owner's account, and the machine admits nobody without
  // one: the page asks for no permit and says so once, rather than reconnecting for ever.
  for (const kind of ['terminal', 'app'] as const) {
    it(`a guest ${kind} fails closed before any permit request, and stays closed`, async () => {
      vi.useFakeTimers();
      try {
        const s = setup(base, { guest: SHARE, mode: 'control', kind });
        void s.conn.start(document.createElement('div'));
        s.frame({ v: 1, t: 'ready', build: BUILD });
        await flush();
        expect(s.creates, 'a permit was asked for').toHaveLength(0);
        expect(
          s.posted.some((m) => m.t === 'prepare'),
          'a certificate was made',
        ).toBe(false);
        expect(s.conn.snapshot).toMatchObject({ status: 'failed', detail: NO_KEY_TEXT.guest });
        // Signaling dropping and coming back, a host close: nothing asks again by itself.
        s.signalingClosed(1006, true);
        s.signalingOpened();
        await vi.advanceTimersByTimeAsync(LOST_MAX_MS + 10 * RECHECK_MS);
        await s.conn.reconnect();
        await flush();
        expect(s.creates).toHaveLength(0);
        expect(s.conn.snapshot.detail).toBe(NO_KEY_TEXT.guest);
        s.conn.close();
      } finally {
        vi.useRealTimers();
      }
    });
  }

  it("the stream mode the frame is told, by one function: view exactly for a guest's view permit", () => {
    expect(offerMode(false, undefined)).toEqual({});
    expect(offerMode(false, 'view')).toEqual({});
    expect(offerMode(false, 'control')).toEqual({});
    // "control" is not a value the frame takes, so a guest's control is no mode.
    expect(offerMode(true, 'control')).toEqual({});
    expect(offerMode(true, 'view')).toEqual({ mode: 'view' });
    expect(offerMode(true, undefined)).toBeNull();
    expect(offerMode(true, undefined, 'terminal')).toBeNull();
  });

  it("a guest's app permit has no mode (Can use); one that names a mode is not used", () => {
    expect(offerMode(true, undefined, 'app')).toEqual({});
    expect(offerMode(true, 'view', 'app')).toBeNull();
    expect(offerMode(true, 'control', 'app')).toBeNull();
    expect(offerMode(false, 'view', 'app')).toEqual({});
  });

  it('an owner connection never offers a mode, whatever its permit says', async () => {
    const s = await connected(base, { mode: 'view' });
    s.signal(base.cid, {
      type: 'connection.offer',
      cid: base.cid,
      sdp: base.offer_sdp,
      hp: base.proof,
      rs: base.roster_seq,
      rh: base.roster_head,
    });
    await flush();
    const offer = s.posted.find((x) => x.t === 'offer');
    expect(offer).toBeDefined();
    expect(offer).not.toHaveProperty('mode');
    expect(s.conn.snapshot.view).toBeUndefined();
    s.conn.close();
  });

  it('an owner connection never names a share', async () => {
    const s = await connected(base);
    expect(s.creates[0]).not.toHaveProperty('share_id');
    s.conn.close();
  });
});
describe('ResourceConnection: the user the page was built for (3)', () => {
  beforeEach(() => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const mismatch = () =>
    new ProblemError({ type: 'about:blank', title: 'Not this user', status: 403, code: 'user_mismatch' });
  const live = async () => {
    const s = await connected(base);
    s.signal(base.cid, {
      type: 'connection.offer',
      cid: base.cid,
      sdp: base.offer_sdp,
      hp: base.proof,
      rs: base.roster_seq,
      rh: base.roster_head,
    });
    await flush();
    s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
    s.frame({ v: 1, t: 'state', cid: base.cid, s: 'open', path: 'direct' });
    await flush();
    expect(s.conn.snapshot.status).toBe('open');
    // The offer check runs on WebCrypto, outside the timers: faked only now.
    vi.useFakeTimers();
    return s;
  };
  /** The page itself is ended by the API client's handler; here nothing may be asked for again. */
  const endedHere = async (s: ReturnType<typeof setup>, creates: number) => {
    expect(s.conn.snapshot).toMatchObject({
      status: 'closed',
      path: null,
      detail: 'Signed in as someone else.',
    });
    const checks = s.listed();
    s.signalingClosed(1006, true);
    s.signalingOpened();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(LOST_MAX_MS + 10 * RECHECK_MS);
    await flush();
    expect(s.creates.length, 'a permit was asked for again').toBe(creates);
    expect(s.listed(), 'the machine was checked again').toBe(checks);
  };

  it("every permit request names the page's user, bound when the page was built, never read when sent", async () => {
    const s = await connected(base);
    // Even if the browser's session is another user's by now, the page's user is named.
    await s.conn.reconnect('relay');
    await flush();
    expect(s.creates.map((c) => c.user_id)).toEqual(['u_1', 'u_1']);
    expect(s.meCalls(), 'the user was read when the request was sent').toBe(0);
  });

  it('the first permit refused as for another user (user_mismatch) ends the connection, with no retry', async () => {
    const s = setup(base);
    s.refuseCreate.push(mismatch());
    void s.conn.start(document.createElement('div'));
    s.frame({ v: 1, t: 'ready', build: BUILD });
    await flush();
    vi.useFakeTimers();
    expect(s.creates).toHaveLength(1);
    expect(
      s.sent.filter((m) => m.type === 'connection.open'),
      'a refused cid was opened',
    ).toHaveLength(0);
    await endedHere(s, 1);
  });

  it('a host-close reconnect refused as for another user ends the connection, with no retry', async () => {
    const s = await live();
    s.refuseCreate.push(mismatch());
    s.signal(base.cid, { type: 'connection.closed', cid: base.cid, reason: 'peer' });
    await flush();
    expect(s.creates).toHaveLength(2);
    await endedHere(s, 2);
  });

  // Under another user's session the CP refuses the machine check (Lem-User); that refusal
  // must not read as revoked.
  it('signaling lost, then the machine check refused as for another user: ended, never "revoked", no permit asked', async () => {
    const s = await live();
    const details: (string | undefined)[] = [];
    s.conn.subscribe(() => details.push(s.conn.snapshot.detail));
    s.machine.refuse = mismatch();
    s.signalingClosed(1006, true);
    s.signalingOpened();
    await vi.advanceTimersByTimeAsync(OPEN_JITTER_MS);
    await flush();
    expect(s.listed()).toBeGreaterThan(0);
    expect(details, 'the user was told access was revoked').not.toContain('Access was revoked.');
    await endedHere(s, 1);
  });

  it('signaling closed 4003 (the upgrade named another user): ended, never reconnected', async () => {
    const s = await live();
    s.signalingClosed(4003, false);
    await flush();
    expect(s.listed(), 'the machine was checked').toBe(0);
    await endedHere(s, 1);
  });
});

describe("ResourceConnection: an app frame's content word (display only) and Reload", () => {
  const openApp = async () => {
    const s = await connected(base, { kind: 'app' });
    s.signal(base.cid, {
      type: 'connection.offer',
      cid: base.cid,
      sdp: base.offer_sdp,
      hp: base.proof,
      rs: base.roster_seq,
      rh: base.roster_head,
    });
    await flush();
    s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
    s.frame({ v: 1, t: 'state', cid: base.cid, s: 'open', path: 'relay' });
    await flush();
    expect(s.conn.snapshot.status).toBe('open');
    return s;
  };

  it('a forged or flapping content word only shows or hides the hint: no reload, request, signaling, close or reconnect spent', async () => {
    const s = await openApp();
    const posted = s.posted.length;
    const sent = s.sent.length;
    const left = s.limiter.left(s.key);
    for (let i = 0; i < 50; i++) {
      for (const w of ['failed', 'loading', 'loaded'] as const) s.frame({ v: 1, t: 'content', s: w });
      // Not in the contract: never taken either.
      s.frame({ v: 1, t: 'content', s: 'reload' } as unknown as FrameIn);
    }
    await flush();
    expect(s.conn.snapshot.content).toBe('loaded');
    expect(s.reloads()).toBe(0);
    expect(s.creates.length).toBe(1);
    expect(s.posted.length).toBe(posted);
    expect(s.sent.length).toBe(sent);
    expect(s.limiter.left(s.key)).toBe(left);
    expect(s.conn.snapshot.status).toBe('open');
  });

  it("Reload (the user's): the frame loaded again, init again, a new permit; counted by the limiter", async () => {
    const s = await openApp();
    s.frame({ v: 1, t: 'content', s: 'failed' });
    const left = s.limiter.left(s.key);
    const inits = s.posted.filter((m) => m.t === 'init').length;
    const reloaded = s.conn.reloadFrame();
    await flush();
    expect(s.reloads()).toBe(1);
    expect(s.conn.snapshot.status).toBe('connecting');
    expect(s.conn.snapshot.content).toBeUndefined();
    expect(s.posted.some((m) => m.t === 'close' && m.cid === base.cid)).toBe(true);
    s.frame({ v: 1, t: 'ready', build: BUILD });
    await reloaded;
    await flush();
    expect(s.posted.filter((m) => m.t === 'init').length).toBe(inits + 1);
    expect(s.creates.length).toBe(2);
    expect(s.limiter.left(s.key)).toBe(left - 1);
  });

  it("Reload and the Connection dialog's Reconnect do not fight: one token each, one permit for the reload", async () => {
    const s = await openApp();
    const left = s.limiter.left(s.key);
    const reloaded = s.conn.reloadFrame();
    await flush();
    expect(s.reloads()).toBe(1);
    // The frame is loading again: nothing to prepare yet, so nothing spent or posted.
    const posted = s.posted.length;
    await s.conn.reconnect('relay');
    expect(s.limiter.left(s.key)).toBe(left - 1);
    expect(s.posted.length).toBe(posted);
    expect(s.conn.snapshot.status).toBe('connecting');
    s.frame({ v: 1, t: 'ready', build: BUILD });
    await reloaded;
    await flush();
    // The reload's own connect, on the transport chosen meanwhile.
    expect(s.creates.length).toBe(2);
    expect(s.creates[1]?.transport).toBe('relay');
    expect(s.limiter.left(s.key)).toBe(left - 1);
  });

  it('Reload over the cap (another tab took the last) does nothing, and leaves the live connection be', async () => {
    const s = await openApp();
    while (s.limiter.left(s.key) > 0) s.limiter.take(s.key);
    const posted = s.posted.length;
    await s.conn.reloadFrame();
    expect(s.reloads()).toBe(0);
    expect(s.posted.length).toBe(posted);
    expect(s.conn.snapshot.status).toBe('open');
  });
});
