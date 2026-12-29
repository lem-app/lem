// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProblemError } from '@/api/client';
import type { FrameIn, ProblemCode } from '@/api/types';
import {
  AUTO_FALLBACK_MS,
  CHECK_TIMEOUT_MS,
  LOST_MAX_MS,
  OPEN_JITTER_MS,
  RECHECK_MS,
  RELAY_RETRY_MS,
  GUEST_TEXT,
  offerMode,
  VIEW_TEXT,
} from './connection';
import { BUILD, flush, FP, sdpWith, setup, connected, base, SHARE, refusal } from '@/test-connection';

describe('ResourceConnection: a terminal shared with the user (guest)', () => {
  it('names the share on the permit request, and the frame says program copy is Off', async () => {
    const s = await connected(base, { guest: SHARE, mode: 'control' });
    expect(s.creates[0]).toMatchObject({ share_id: SHARE, machine_id: base.machine_id });
    expect(s.posted.find((m) => m.t === 'init')).toMatchObject({ kind: 'terminal', copy_off: true });
    expect(s.posted.find((m) => m.t === 'init')).not.toHaveProperty('copy');
    expect(s.sent).toEqual([{ type: 'connection.open', cid: base.cid }]);
    s.conn.close();
  });

  it('a view permit opens a view: the frame\'s offer says mode "view", and the tab is view only', async () => {
    const s = await connected(base, { guest: SHARE, mode: 'view' });
    expect(s.sent).toEqual([{ type: 'connection.open', cid: base.cid }]);
    s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
    await flush();
    const offers = s.posted.filter((x) => x.t === 'offer');
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ t: 'offer', cid: base.cid, mode: 'view' });
    expect(s.conn.snapshot.view).toBe(true);
    s.conn.close();
  });

  it("a view permit's reconnect is a view too: no offer of a view permit ever lacks the mode", async () => {
    // Without it the frame opens a control stream, which the engine refuses for a view permit;
    // the dashboard must not rely on that refusal.
    const s = await connected(base, { guest: SHARE, mode: 'view', vectorOn: 2 });
    await s.conn.reconnect();
    await flush();
    expect(s.creates).toHaveLength(2);
    s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
    await flush();
    const offers = s.posted.filter((x) => x.t === 'offer');
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ cid: base.cid, mode: 'view' });
    s.conn.close();
  });

  it('a guest permit that does not say its mode is not used', async () => {
    const s = await connected(base, { guest: SHARE });
    expect(s.sent).toEqual([]);
    expect(s.conn.snapshot.detail).toBe(GUEST_TEXT.mode);
    s.conn.close();
  });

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
    s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
    await flush();
    const offer = s.posted.find((x) => x.t === 'offer');
    expect(offer).toBeDefined();
    expect(offer).not.toHaveProperty('mode');
    expect(s.conn.snapshot.view).toBeUndefined();
    s.conn.close();
  });

  it("a guest's control permit: the frame's offer says no mode, and the tab is not view only", async () => {
    const s = await connected(base, { guest: SHARE, mode: 'control' });
    s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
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

  it('refusals: gone, a sign-in needed (offered), the limit', async () => {
    const cases: [ProblemCode, number, string, string][] = [
      ['not_found', 404, 'closed', GUEST_TEXT.gone],
      ['reauth_required', 401, 'failed', GUEST_TEXT.reauth],
      ['limit_reached', 429, 'failed', GUEST_TEXT.limit],
    ];
    for (const [code, status, want, detail] of cases) {
      const s = setup(base, { guest: SHARE, mode: 'control' });
      s.refuseCreate.push(refusal(status, code));
      void s.conn.start(document.createElement('div'));
      s.frame({ v: 1, t: 'ready', build: BUILD });
      await flush();
      expect(s.conn.snapshot.status, code).toBe(want);
      expect(s.conn.snapshot.detail, code).toBe(detail);
      expect(s.conn.snapshot.reauth === true, code).toBe(code === 'reauth_required');
      s.conn.close();
    }
  });

  it('revoked by the host: "Your access ended", and no reconnect', async () => {
    const s = await connected(base, { guest: SHARE, mode: 'control' });
    s.signal(base.cid, { type: 'connection.closed', cid: base.cid, reason: 'revoked' });
    await flush();
    expect(s.conn.snapshot.detail).toBe(GUEST_TEXT.ended);
    expect(s.creates).toHaveLength(1);
    s.conn.close();
  });

  it('signaling lost: the share, not the machine list, says whether to wait; gone ends it', async () => {
    vi.useFakeTimers();
    try {
      const s = await connected(base, { guest: SHARE, mode: 'control' });
      s.machine.refuse = refusal(404, 'not_found');
      s.signalingClosed(1006, true);
      await vi.advanceTimersByTimeAsync(RECHECK_MS * 2);
      await flush();
      expect(s.listed()).toBeGreaterThan(0);
      expect(s.conn.snapshot.status).toBe('closed');
      expect(s.conn.snapshot.detail).toBe(GUEST_TEXT.ended);
      s.conn.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ResourceConnection: a guest's view (view_size, stream_end: display only)", () => {
  const viewing = async (opts: { relay?: boolean } = {}) => {
    const s = await connected(base, { guest: SHARE, mode: 'view', ...opts });
    s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
    await flush();
    s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
    s.frame({ v: 1, t: 'state', cid: base.cid, s: 'open', path: 'direct' });
    await flush();
    expect(s.conn.snapshot.status).toBe('open');
    return s;
  };

  /** Watches everything that leaves the dashboard: API, signaling, frame, fetch, WebSocket. */
  function watch(s: Awaited<ReturnType<typeof viewing>>) {
    const fetches = vi.spyOn(globalThis, 'fetch');
    const sockets = vi.fn();
    const Real = globalThis.WebSocket;
    globalThis.WebSocket = new Proxy(Real, {
      construct(...args) {
        sockets(...args);
        return Reflect.construct(...args);
      },
    });
    const at = {
      creates: s.creates.length,
      sent: s.sent.length,
      posted: s.posted.length,
      listed: s.listed(),
    };
    return {
      /** Only the local close of each cid in `closed` may leave: a view's end ends its attempt. */
      nothing(closed: string[] = []) {
        expect(s.creates.length, 'a permit was requested').toBe(at.creates);
        expect(s.listed(), 'the machine list or presence was read').toBe(at.listed);
        expect(s.sent.slice(at.sent), 'signaling was sent').toEqual([]);
        expect(s.posted.slice(at.posted), 'the frame was posted something other than one close').toEqual(
          closed.map((cid) => ({ v: 1, t: 'close', cid, reason: 'host' })),
        );
        expect(s.meCalls(), 'GET /v1/me').toBe(0);
        expect(fetches).not.toHaveBeenCalled();
        expect(sockets).not.toHaveBeenCalled();
      },
      restore() {
        fetches.mockRestore();
        globalThis.WebSocket = Real;
      },
    };
  }

  it('view_size: the size for the tab, for this cid only, in range only', async () => {
    const s = await viewing();
    s.frame({ v: 1, t: 'view_size', cid: base.cid, cols: 132, rows: 50 });
    expect(s.conn.snapshot.viewSize).toEqual({ cols: 132, rows: 50 });
    const other = encodeBase64Url(new Uint8Array(16).fill(9));
    s.frame({ v: 1, t: 'view_size', cid: other, cols: 80, rows: 24 });
    for (const [cols, rows] of [
      [1, 24],
      [80, 1001],
      [80.5, 24],
      [Number.NaN, 24],
    ] as const)
      s.frame({ v: 1, t: 'view_size', cid: base.cid, cols, rows });
    expect(s.conn.snapshot.viewSize).toEqual({ cols: 132, rows: 50 });
    s.conn.close();
  });

  it("view_size and stream_end are ignored on a connection that is not a view (the owner's, a control permit's)", async () => {
    for (const opts of [{}, { guest: SHARE, mode: 'control' as const }]) {
      const s = await connected(base, opts);
      s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
      await flush();
      s.frame({ v: 1, t: 'state', cid: base.cid, s: 'open' });
      s.frame({ v: 1, t: 'view_size', cid: base.cid, cols: 132, rows: 50 });
      s.frame({ v: 1, t: 'stream_end', cid: base.cid, reason: 'ended' });
      expect(s.conn.snapshot.viewSize).toBeUndefined();
      expect(s.conn.snapshot.viewEnd).toBeUndefined();
      expect(s.conn.snapshot.status).toBe('open');
      s.conn.close();
    }
  });

  it("stream_end for another cid is not this tab's", async () => {
    const s = await viewing();
    s.frame({ v: 1, t: 'stream_end', cid: encodeBase64Url(new Uint8Array(16).fill(9)), reason: 'ended' });
    expect(s.conn.snapshot.viewEnd).toBeUndefined();
    expect(s.conn.snapshot.status).toBe('open');
    s.conn.close();
  });

  it("neither message sends anything but the end's one local close: no request, no signaling, no reconnect", async () => {
    vi.useFakeTimers();
    const s = await viewing({ relay: true });
    const w = watch(s);
    try {
      // A hostile engine's worst: floods of sizes and of ends.
      for (let i = 0; i < 500; i++)
        s.frame({ v: 1, t: 'view_size', cid: base.cid, cols: i % 2 === 0 ? 1000 : 2, rows: 2 + (i % 999) });
      for (let i = 0; i < 50; i++)
        s.frame({ v: 1, t: 'stream_end', cid: base.cid, reason: i % 2 === 0 ? 'ended' : 'refused' });
      // Past the relay fallback, the relay retry and a lease.
      await vi.advanceTimersByTimeAsync(LOST_MAX_MS + AUTO_FALLBACK_MS + RELAY_RETRY_MS);
      w.nothing([base.cid]);
      expect(s.conn.snapshot.viewEnd, 'the first end is the one shown').toBe('ended');
      expect(s.conn.snapshot.status).toBe('closed');
      expect(s.conn.snapshot.detail).toBe(VIEW_TEXT.ended);
    } finally {
      w.restore();
      s.conn.close();
      vi.useRealTimers();
    }
  });

  it('after a view ends, a host close and a signaling loss reconnect nothing either', async () => {
    vi.useFakeTimers();
    const s = await viewing();
    const w = watch(s);
    s.frame({ v: 1, t: 'stream_end', cid: base.cid, reason: 'ended' });
    try {
      s.signalingClosed(1006, true);
      s.signalingOpened();
      await vi.advanceTimersByTimeAsync(OPEN_JITTER_MS + RECHECK_MS * 8 + CHECK_TIMEOUT_MS);
      w.nothing([base.cid]);
      s.signal(base.cid, { type: 'connection.closed', cid: base.cid, reason: 'peer' });
      await vi.advanceTimersByTimeAsync(RELAY_RETRY_MS);
      w.nothing([base.cid]);
      expect(s.creates).toHaveLength(1);
      expect(s.sent.filter((m) => m.type === 'connection.open')).toHaveLength(1);
      expect(s.conn.snapshot.viewEnd).toBe('ended');
      expect(s.conn.snapshot.detail).toBe(VIEW_TEXT.ended);
    } finally {
      w.restore();
      s.conn.close();
      vi.useRealTimers();
    }
  });

  it('the end ends the attempt here: one close to the frame, the cid let go, the card kept', async () => {
    const s = await viewing();
    const w = watch(s);
    try {
      s.frame({ v: 1, t: 'stream_end', cid: base.cid, reason: 'refused' });
      w.nothing([base.cid]);
      // The cid is no longer listened to, so a late revoke changes nothing.
      s.signal(base.cid, { type: 'connection.closed', cid: base.cid, reason: 'revoked' });
      await flush();
      w.nothing([base.cid]);
      expect(s.conn.snapshot).toMatchObject({
        status: 'failed',
        viewEnd: 'refused',
        detail: `${VIEW_TEXT.refused} ${VIEW_TEXT.refusedWhy}`,
      });
    } finally {
      w.restore();
      s.conn.close();
    }
  });

  it('signaling lost, then the view ends: signaling back reconnects nothing', async () => {
    vi.useFakeTimers();
    const s = await viewing();
    const w = watch(s);
    try {
      // The view ends during the signaling wait, which keeps the attempt.
      s.signalingClosed(1006, true);
      s.frame({ v: 1, t: 'stream_end', cid: base.cid, reason: 'ended' });
      s.signalingOpened();
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(OPEN_JITTER_MS + RECHECK_MS * 8 + CHECK_TIMEOUT_MS + LOST_MAX_MS);
      w.nothing([base.cid]);
      expect(s.conn.snapshot).toMatchObject({ status: 'closed', viewEnd: 'ended', detail: VIEW_TEXT.ended });
    } finally {
      w.restore();
      s.conn.close();
      vi.useRealTimers();
    }
  });

  it('a relay-only Try again whose view ends, then refused by its host: not tried again by itself (10)', async () => {
    const s = await viewing();
    vi.useFakeTimers();
    try {
      void s.conn.reconnect('relay');
      await flush();
      expect(s.creates.map((c) => c.transport)).toEqual(['auto', 'relay']);
      const open = s.sent.filter((m) => m.type === 'connection.open').at(-1);
      if (open?.type !== 'connection.open') throw new Error('no connection.open');
      s.frame({ v: 1, t: 'stream_end', cid: open.cid, reason: 'refused' });
      s.signal(open.cid, { type: 'connection.error', cid: open.cid, code: 'rejected' });
      await flush();
      await vi.advanceTimersByTimeAsync(10 * RELAY_RETRY_MS);
      expect(s.creates, 'a permit was requested after the end').toHaveLength(2);
      expect(s.conn.snapshot).toMatchObject({ viewEnd: 'refused', status: 'failed' });
    } finally {
      s.conn.close();
      vi.useRealTimers();
    }
  });

  it('a frame state after the end does not bring the tab back to open', async () => {
    const s = await viewing();
    s.frame({ v: 1, t: 'stream_end', cid: base.cid, reason: 'refused' });
    s.frame({ v: 1, t: 'state', cid: base.cid, s: 'open', path: 'relay' });
    s.frame({ v: 1, t: 'view_size', cid: base.cid, cols: 80, rows: 24 });
    expect(s.conn.snapshot.status).toBe('failed');
    expect(s.conn.snapshot.viewEnd).toBe('refused');
    expect(s.conn.snapshot.detail).toBe(`${VIEW_TEXT.refused} ${VIEW_TEXT.refusedWhy}`);
    expect(s.conn.snapshot.viewSize).toBeUndefined();
    s.conn.close();
  });

  it('access removed: the frame that showed the terminal is emptied, whichever word comes first', async () => {
    const revoked = { type: 'connection.closed', cid: base.cid, reason: 'revoked' } as const;
    const ended = await viewing();
    ended.frame({ v: 1, t: 'stream_end', cid: base.cid, reason: 'ended' });
    expect(ended.blanks(), 'a view that only ended keeps its last words').toBe(0);
    ended.conn.close();

    const told = await viewing();
    told.frame({ v: 1, t: 'kept', on: true });
    expect(told.conn.snapshot.kept).toBe(true);
    told.signal(base.cid, revoked);
    await flush();
    expect(told.blanks()).toBe(1);
    expect(told.conn.snapshot.kept).toBeUndefined();
    told.conn.close();

    const gone = await viewing();
    gone.refuseCreate.push(refusal(404, 'not_found'));
    void gone.conn.reconnect();
    await flush();
    await flush();
    expect(gone.conn.snapshot.detail).toBe(GUEST_TEXT.gone);
    expect(gone.blanks()).toBe(1);
    gone.conn.close();
  });

  it("revoked: the view ended, the access too; and Try again (the user's) starts over", async () => {
    const s = await viewing();
    s.frame({ v: 1, t: 'view_size', cid: base.cid, cols: 100, rows: 30 });
    s.signal(base.cid, { type: 'connection.closed', cid: base.cid, reason: 'revoked' });
    await flush();
    expect(s.conn.snapshot).toMatchObject({
      status: 'closed',
      viewEnd: 'ended',
      revoked: true,
      detail: GUEST_TEXT.ended,
    });
    expect(s.creates).toHaveLength(1);
    void s.conn.reconnect();
    await flush();
    s.frame({ v: 1, t: 'ready', build: BUILD });
    await flush();
    expect(s.creates).toHaveLength(2);
    expect(s.conn.snapshot.viewEnd).toBeUndefined();
    expect(s.conn.snapshot.viewSize).toBeUndefined();
    expect(s.conn.snapshot.revoked).toBeUndefined();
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
    s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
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
