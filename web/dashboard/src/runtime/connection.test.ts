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

// The dashboard's half of ADR-0002 §9 / ADR-0003 §5, with a fake frame, API
// and signaling: the offer check (every identity-v1 offer vector) happens
// before the frame sees the offer; the answer must carry fp_b; fp is taken
// only while awaited; a frame state never reconnects; host closes reconnect
// within the cap (O-17); a signaling loss keeps the frame and reconnects
// once signaling and the machine are back (D-1).

import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { encodeBase64Url, encodeHostProof, permitHash } from '@lem/runtime/lem-protocol.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProblemError, type Api } from '@/api/client';
import type { CidMessage, Signaling } from '@/api/signaling';
import type { AppItem, FrameIn, FrameOut, ProblemCode, SignalingOut, TerminalItem } from '@/api/types';
import {
  AUTO_FALLBACK_MS,
  candidateType,
  CHECK_TIMEOUT_MS,
  LOST_MAX_MS,
  NO_PATH,
  OPEN_JITTER_MS,
  RECHECK_MS,
  RELAY_NOTE,
  RELAY_RETRY_MS,
  HINT_MAX_MS,
  RESTART_ACCEPT_MS,
  RESTART_EVERY_MS,
  RESTART_START_MS,
  RESTART_TIMEOUT_MS,
  RESTARTS_MAX,
  GUEST_TEXT,
  guestText,
  offerMode,
  ResourceConnection,
  touchScrollByVersion,
  VIEW_TEXT,
} from './connection';
import type { FrameHostLike } from './frame-host';
import { ProgramCopy } from './program-copy';
import { ReconnectLimiter } from './reconnect';

interface OfferVector {
  id: string;
  cp_origin: string;
  cid: string;
  machine_id: string;
  key_version: number;
  permit: string;
  host_key: string;
  proof: string;
  offer_sdp: string;
  ok: boolean;
}
const identity = JSON.parse(
  readFileSync(resolve(process.cwd(), '../../protocol/identity-v1-vectors.json'), 'utf8'),
) as { offer: OfferVector[] };

// Omit, distributed over the union.
type Bare<T> = T extends unknown ? Omit<T, 'v' | 'id'> : never;

const BUILD = '0123456789ab';
const flush = async () => {
  for (let i = 0; i < 30; i++) {
    // A zero-delay timer set inside a fake tick is due 1 ms later.
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(1);
    else await new Promise((r) => setTimeout(r, 0));
  }
};
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0').toUpperCase()).join(':');
const FP = new Uint8Array(32).fill(0x42);
const sdpWith = (fp: Uint8Array) =>
  `v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=fingerprint:sha-256 ${hex(fp)}\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n`;

const terminal: TerminalItem = {
  ref: { kind: 'terminal', id: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW' },
  label: 'shell',
  created_at: 1,
  updated_at: 1,
  state: 'running',
  attached: 0,
};

const app: AppItem = {
  ref: { kind: 'app', id: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9VW' },
  label: 'grafana',
  created_at: 1,
  updated_at: 1,
  upstream: { kind: 'loopback', port: 3000, family: 'v4' },
  published: false,
  reachability: 'reachable',
};

function setup(
  v: OfferVector,
  {
    autoFp = true,
    relay = false,
    vectorOn = 1,
    note,
    engineVersion,
    copy,
    guest,
    mode,
    kind = 'terminal',
  }: {
    /** What is connected to: a terminal, or an app. */
    kind?: 'terminal' | 'app';
    autoFp?: boolean;
    relay?: boolean;
    vectorOn?: number;
    note?: 'exhausted' | 'unavailable';
    engineVersion?: string;
    copy?: ProgramCopy;
    /** A guest connection, through this share. */
    guest?: string;
    /** The stream mode the CP answers a guest connection with. */
    mode?: 'control' | 'view';
  } = {},
) {
  const posted: FrameOut[] = [];
  let reloads = 0;
  const host: FrameHostLike = {
    onMessage: null,
    mount: () => {},
    reload: () => {
      reloads++;
    },
    unmount: () => {},
    post: (m) => {
      posted.push(m);
      if (m.t === 'prepare' && autoFp)
        setTimeout(() => host.onMessage?.({ v: 1, t: 'fp', fp_b: encodeBase64Url(FP) }), 0);
    },
  };
  const sent: SignalingOut[] = [];
  const handlers = new Map<string, (m: CidMessage) => void>();
  const opens = new Set<() => void>();
  const closes = new Set<(code: number, reopens: boolean) => void>();
  const signaling: Signaling = {
    send: async (m) => {
      sent.push(m);
    },
    onCid: (cid, fn) => {
      handlers.set(cid, fn);
      return () => handlers.delete(cid);
    },
    onOperation: () => () => {},
    onOpen: (fn) => {
      opens.add(fn);
      return () => opens.delete(fn);
    },
    onClose: (fn) => {
      closes.add(fn);
      return () => closes.delete(fn);
    },
    ready: async () => {},
  };
  // The machine list the connection reads while signaling is lost.
  // hang: a request that never answers (a half-open TCP connection).
  const machine = {
    status: 'active' as 'active' | 'revoked',
    online: true,
    refuse: null as Error | null,
    hang: false,
  };
  let listed = 0;
  const creates: { user_id: string; fp_b: string; transport: string }[] = [];
  // Refusals of the next permit requests, in order.
  const refuseCreate: Error[] = [];
  let n = 0;
  let meCalls = 0;
  const api = {
    createConnection: async (req: { user_id: string; fp_b: string; transport: string }) => {
      creates.push(req);
      const refused = refuseCreate.shift();
      if (refused !== undefined) throw refused;
      n++;
      return {
        // vectorOn: which permit gets the vector's cid, so that its offer verifies.
        cid: n === vectorOn ? v.cid : encodeBase64Url(new Uint8Array(16).fill(n)),
        permit: v.permit,
        host_key: { pub: v.host_key, key_version: v.key_version },
        // relay: the CP handed out a relay, as the hosted service does.
        ice_servers: relay
          ? [
              { urls: ['stun:turn.example:3478'] },
              { urls: ['turns:turn.example:443?transport=tcp'], username: '1:h', credential: 'c' },
            ]
          : [],
        // note: the CP handed out no relay, and says why (12).
        ...(note !== undefined ? { relay: note } : {}),
        ...(mode !== undefined ? { mode } : {}),
      };
    },
    // A guest's check while signaling is lost: the share's presence.
    sharedPresence: async () => {
      listed++;
      if (machine.refuse !== null) throw machine.refuse;
      return { online: machine.online, attached_by: [] };
    },
    machines: async () => {
      listed++;
      if (machine.hang) return new Promise<never>(() => {});
      if (machine.refuse !== null) throw machine.refuse;
      return {
        machines: [
          {
            machine_id: v.machine_id,
            alias: 'box',
            status: machine.status,
            online: machine.online,
            key_version: 1,
          },
        ],
      };
    },
    // Who is signed in now: another user than the page's. A connection
    // never asks (it names the user the page was built for).
    me: async () => {
      meCalls++;
      return { user: { id: 'u_2' } };
    },
  } as unknown as Api;
  const limiter = new ReconnectLimiter();
  const deps = {
    cpOrigin: v.cp_origin,
    build: BUILD,
    userId: 'u_1',
    machineId: v.machine_id,
    engineVersion,
    resource: kind === 'app' ? app : terminal,
    api,
    signaling,
    host,
    limiter,
    copy,
    ...(guest !== undefined ? { guest: { shareId: guest } } : {}),
  };
  const conn = new ResourceConnection(deps);
  const frame = (m: FrameIn) => host.onMessage?.(m);
  const signal = (cid: string, m: Bare<CidMessage>) =>
    handlers.get(cid)?.({ v: 1, id: '01JDX5Q0Z8K3M4N5P6R7S8T9AB', ...m } as CidMessage);
  const signalingClosed = (code: number, reopens: boolean) => {
    for (const fn of [...closes]) fn(code, reopens);
  };
  const signalingOpened = () => {
    for (const fn of [...opens]) fn();
  };
  return {
    conn,
    posted,
    sent,
    creates,
    frame,
    signal,
    handlers,
    machine,
    listed: () => listed,
    signalingClosed,
    signalingOpened,
    limiter,
    refuseCreate,
    deps,
    meCalls: () => meCalls,
    reloads: () => reloads,
  };
}

async function connected(
  v: OfferVector,
  opts: {
    relay?: boolean;
    vectorOn?: number;
    note?: 'exhausted' | 'unavailable';
    guest?: string;
    mode?: 'control' | 'view';
    kind?: 'terminal' | 'app';
  } = {},
) {
  const s = setup(v, opts);
  void s.conn.start(document.createElement('div'));
  s.frame({ v: 1, t: 'ready', build: BUILD });
  await flush();
  return s;
}

const base = identity.offer.find((o) => o.id === 'offer-ok');
if (base === undefined) throw new Error('no offer-ok vector');

const SHARE = 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9VW';
const refusal = (status: number, code: ProblemCode) =>
  new ProblemError({ type: 'about:blank', title: 'Refused', status, code });

describe('ResourceConnection: a terminal shared with the user (guest)', () => {
  it('names the share on the permit request, and the frame says program copy is Off', async () => {
    const s = await connected(base, { guest: SHARE, mode: 'control' });
    expect(s.creates[0]).toMatchObject({ share_id: SHARE, machine_id: base.machine_id });
    expect(s.posted.find((m) => m.t === 'init')).toMatchObject({ kind: 'terminal', copy_off: true });
    expect(s.posted.find((m) => m.t === 'init')).not.toHaveProperty('copy');
    expect(s.sent).toEqual([{ type: 'connection.open', cid: base.cid }]);
    s.conn.close();
  });

  it('[secure] a view permit opens a view: the frame\'s offer says mode "view", and the tab is view only', async () => {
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

  it("[secure] a view permit's reconnect is a view too: no offer of a view permit ever lacks the mode", async () => {
    // Without it the frame would open a control stream, which the engine
    // refuses for a view permit (ADR-0010 §16 item 19's table: "[session
    // ended]"); the dashboard never relies on that.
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

  it('[secure] a guest permit that does not say its mode is not used', async () => {
    const s = await connected(base, { guest: SHARE });
    expect(s.sent).toEqual([]);
    expect(s.conn.snapshot.detail).toBe(GUEST_TEXT.mode);
    s.conn.close();
  });

  it("[secure] the stream mode the frame is told, by one function: view exactly for a guest's view permit", () => {
    // The owner's own connections control, whatever a permit says.
    expect(offerMode(false, undefined)).toEqual({});
    expect(offerMode(false, 'view')).toEqual({});
    expect(offerMode(false, 'control')).toEqual({});
    // A guest's: control as said (no mode: "control" is no value of the
    // frame's), view as said; a permit that does not say, never used.
    expect(offerMode(true, 'control')).toEqual({});
    expect(offerMode(true, 'view')).toEqual({ mode: 'view' });
    expect(offerMode(true, undefined)).toBeNull();
    expect(offerMode(true, undefined, 'terminal')).toBeNull();
  });

  it("[secure] a guest's app permit has no mode (Can use); one that names a mode is not used", () => {
    expect(offerMode(true, undefined, 'app')).toEqual({});
    expect(offerMode(true, 'view', 'app')).toBeNull();
    expect(offerMode(true, 'control', 'app')).toBeNull();
    // The owner's own app: no mode, whatever.
    expect(offerMode(false, 'view', 'app')).toEqual({});
  });

  it("a guest's refusals in an app's words", () => {
    expect(guestText('app')).toEqual({
      gone: "You can't open this app right now. It may no longer be shared with you.",
      ended: 'Your access to this app ended.',
      reauth: 'Sign in again to use this app.',
      limit: 'This app has as many people connected as its owner allows. Try again later.',
      perPerson: 'You already have this app open in two places.',
      mode: "Lem couldn't open this app.",
    });
    expect(guestText('terminal').limit).toBe(
      'This terminal has as many people connected as its owner allows. Try again later.',
    );
  });

  it('[secure] an owner connection never offers a mode, whatever its permit says', async () => {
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

  it("the guest's own two connections used: said as theirs, not the owner's limit", async () => {
    const s = setup(base, { guest: SHARE, mode: 'control' });
    s.refuseCreate.push(
      new ProblemError({
        type: 'about:blank',
        title: 'Limit',
        status: 429,
        code: 'limit_reached',
        limit: 'guest_connections_per_person',
      }),
    );
    void s.conn.start(document.createElement('div'));
    s.frame({ v: 1, t: 'ready', build: BUILD });
    await flush();
    expect(s.conn.snapshot.status).toBe('failed');
    expect(s.conn.snapshot.detail).toBe(GUEST_TEXT.perPerson);
    s.conn.close();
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
  /** A live view: the offer passed to the frame, the frame's answer sent. */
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

  /** Everything that leaves the dashboard, watched from here on: the API
   * (permits, checks), signaling, the frame, and any fetch or WebSocket. */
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
      /** Nothing left since watch() but, to the frame, the local close of
       * each cid in `closed` (a view's end ends its attempt). */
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
    // Another connection's cid, or numbers outside the rules: nothing.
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

  it("[secure] view_size and stream_end are ignored on a connection that is not a view (the owner's, a control permit's)", async () => {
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

  it("[secure] stream_end for another cid is not this tab's", async () => {
    const s = await viewing();
    s.frame({ v: 1, t: 'stream_end', cid: encodeBase64Url(new Uint8Array(16).fill(9)), reason: 'ended' });
    expect(s.conn.snapshot.viewEnd).toBeUndefined();
    expect(s.conn.snapshot.status).toBe('open');
    s.conn.close();
  });

  it("[secure] neither message sends anything but the end's one local close: no request, no signaling, no reconnect", async () => {
    vi.useFakeTimers();
    const s = await viewing({ relay: true });
    const w = watch(s);
    try {
      // A hostile engine's worst: a flood of sizes, then ends, refused and
      // ended, again and again.
      for (let i = 0; i < 500; i++)
        s.frame({ v: 1, t: 'view_size', cid: base.cid, cols: i % 2 === 0 ? 1000 : 2, rows: 2 + (i % 999) });
      for (let i = 0; i < 50; i++)
        s.frame({ v: 1, t: 'stream_end', cid: base.cid, reason: i % 2 === 0 ? 'ended' : 'refused' });
      // Past the relay fallback (11), the retry (10) and a lease.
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

  it('[secure] after a view ends, a host close and a signaling loss reconnect nothing either', async () => {
    vi.useFakeTimers();
    const s = await viewing();
    const w = watch(s);
    s.frame({ v: 1, t: 'stream_end', cid: base.cid, reason: 'ended' });
    try {
      s.signalingClosed(1006, true);
      s.signalingOpened();
      await vi.advanceTimersByTimeAsync(OPEN_JITTER_MS + RECHECK_MS * 8 + CHECK_TIMEOUT_MS);
      w.nothing([base.cid]);
      // The host's close, late: the attempt is gone already, and no permit
      // is asked for.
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

  it('[secure] the end ends the attempt here: one close to the frame, the cid let go, the card kept', async () => {
    const s = await viewing();
    const w = watch(s);
    try {
      s.frame({ v: 1, t: 'stream_end', cid: base.cid, reason: 'refused' });
      w.nothing([base.cid]);
      // The cid's signaling is no longer listened to: a late revoke or close
      // for it changes nothing.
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

  it('[secure] signaling lost, then the view ends: signaling back reconnects nothing', async () => {
    vi.useFakeTimers();
    const s = await viewing();
    const w = watch(s);
    try {
      // The wait of 9 starts with the attempt kept; the view ends during it.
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

  it('[secure] a relay-only Try again whose view ends, then refused by its host: not tried again by itself (10)', async () => {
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

  it('[secure] a frame state after the end does not bring the tab back to open', async () => {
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
    await s.conn.reconnect();
    await flush();
    expect(s.creates).toHaveLength(2);
    expect(s.conn.snapshot.viewEnd).toBeUndefined();
    expect(s.conn.snapshot.viewSize).toBeUndefined();
    expect(s.conn.snapshot.revoked).toBeUndefined();
    s.conn.close();
  });
});

describe('ResourceConnection', () => {
  it('two tabs of one resource share its reconnects, and each shows what is left', () => {
    const s = setup(base);
    const host2: FrameHostLike = {
      onMessage: null,
      mount: () => {},
      reload: () => {},
      unmount: () => {},
      post: () => {},
    };
    const other = new ResourceConnection({ ...s.deps, host: host2 });
    const left = other.snapshot.reconnectsLeft;
    const seen: number[] = [];
    other.subscribe(() => seen.push(other.snapshot.reconnectsLeft));
    // The first tab reconnects: the second says one fewer, as it is.
    expect(s.limiter.take(terminal.ref.id)).toBe(true);
    expect(other.snapshot.reconnectsLeft).toBe(left - 1);
    expect(s.conn.snapshot.reconnectsLeft).toBe(left - 1);
    s.limiter.refund(terminal.ref.id);
    expect(other.snapshot.reconnectsLeft).toBe(left);
    expect(seen).toEqual([left - 1, left]);
    // Another resource's reconnects are not its.
    s.limiter.take('trm_01JDX5Q0Z8K3M4N5P6R7S8T9VX');
    expect(seen).toEqual([left - 1, left]);
    other.close();
    s.conn.close();
  });

  it('ready, init, prepare, fp, then the permit request and connection.open', async () => {
    const s = await connected(base);
    expect(s.posted.map((m) => m.t)).toEqual(['init', 'prepare']);
    expect(s.creates).toEqual([
      {
        user_id: 'u_1',
        machine_id: base.machine_id,
        resource: terminal.ref.id,
        fp_b: encodeBase64Url(FP),
        transport: 'auto',
      },
    ]);
    expect(s.sent).toEqual([{ type: 'connection.open', cid: base.cid }]);
  });

  it("a terminal's init says whether its engine takes touch scroll, by the engine's version", async () => {
    const init = async (engineVersion?: string) => {
      const s = setup(base, engineVersion === undefined ? {} : { engineVersion });
      void s.conn.start(document.createElement('div'));
      s.frame({ v: 1, t: 'ready', build: BUILD });
      await flush();
      s.conn.close();
      return s.posted.find((m) => m.t === 'init');
    };
    // v0.1.3 drops tag 5: the frame says what it needs instead.
    expect(await init('lem-0.1.3')).toMatchObject({ kind: 'terminal', scroll: false });
    // The released v0.1.4 takes it without saying so in its SYN reply.
    expect(await init('lem-0.1.4')).toMatchObject({ scroll: true });
    expect(await init('lem-0.1.4-rc.1')).toMatchObject({ scroll: true });
    // A version that cannot tell sends no scroll member: the frame scrolls.
    for (const v of [undefined, 'lem-dev', '3049d06'])
      expect(await init(v), String(v)).not.toHaveProperty('scroll');
  });

  it("program copy: init carries this browser's decision; the frame's copy_ask only asks, and the answer reaches it", async () => {
    localStorage.clear();
    const copy = new ProgramCopy(localStorage, 'u_1');
    const s = setup(base, { copy });
    void s.conn.start(document.createElement('div'));
    s.frame({ v: 1, t: 'ready', build: BUILD });
    await flush();
    expect(s.posted.find((m) => m.t === 'init')).toMatchObject({ kind: 'terminal', copy: false });
    // [secure] a frame's copy_ask grants nothing: it shows the question.
    s.frame({ v: 1, t: 'copy_ask' });
    expect(copy.asking(s.conn)).toBe(true);
    expect(copy.allowed(base.machine_id)).toBe(false);
    expect(s.posted.filter((m) => m.t === 'copy')).toEqual([]);
    // Not now: the frame drops what it holds, and no question again here.
    copy.notNow(base.machine_id);
    expect(copy.asking(s.conn)).toBe(false);
    expect(s.posted.filter((m) => m.t === 'copy')).toEqual([{ v: 1, t: 'copy', allow: false }]);
    s.frame({ v: 1, t: 'copy_ask' });
    expect(copy.asking(s.conn)).toBe(false);
    // Allow (the machine's page): the frame is told; Ask first: told again.
    copy.set(base.machine_id, 'allow');
    expect(s.posted.filter((m) => m.t === 'copy').at(-1)).toEqual({ v: 1, t: 'copy', allow: true });
    copy.set(base.machine_id, 'ask');
    expect(s.posted.filter((m) => m.t === 'copy').at(-1)).toEqual({ v: 1, t: 'copy', allow: false });
    // Another machine's decision is not this frame's.
    const n = s.posted.length;
    copy.set('m_other', 'allow');
    expect(s.posted.length).toBe(n);
    // Off: the frame is told, so its next SYN declines copies.
    copy.set(base.machine_id, 'off');
    expect(s.posted.filter((m) => m.t === 'copy').at(-1)).toEqual({
      v: 1,
      t: 'copy',
      allow: false,
      off: true,
    });
    s.conn.close();
    copy.close();
  });

  it("a tab's Program copy switch: the frame is told paused over the mode, and the mode alone once on again", async () => {
    const copy = new ProgramCopy(null, 'u_1');
    copy.set(base.machine_id, 'allow');
    // Paused before init went: init says the mode, the pause follows it.
    copy.pause(base.machine_id, true);
    const s = setup(base, { copy });
    void s.conn.start(document.createElement('div'));
    s.frame({ v: 1, t: 'ready', build: BUILD });
    await flush();
    const after = s.posted.slice(s.posted.findIndex((m) => m.t === 'init'));
    expect(after[0]).toMatchObject({ t: 'init', copy: true });
    expect(after[0]).not.toHaveProperty('copy_off');
    expect(after[1]).toEqual({ v: 1, t: 'copy', allow: true, paused: true });
    // A frame asking while paused gets no question.
    s.frame({ v: 1, t: 'copy_ask' });
    expect(copy.asking(s.conn)).toBe(false);
    copy.pause(base.machine_id, false);
    expect(s.posted.filter((m) => m.t === 'copy').at(-1)).toEqual({ v: 1, t: 'copy', allow: true });
    copy.pause(base.machine_id, true);
    copy.lower(base.machine_id, 'off');
    expect(s.posted.filter((m) => m.t === 'copy').at(-1)).toEqual({
      v: 1,
      t: 'copy',
      allow: false,
      off: true,
      paused: true,
    });
    copy.pause(base.machine_id, false);
    expect(s.posted.filter((m) => m.t === 'copy').at(-1)).toEqual({
      v: 1,
      t: 'copy',
      allow: false,
      off: true,
    });
    s.conn.close();
    copy.close();
  });

  it("[secure] program copy Off: init says copy_off; the frame's copy_supported only shows the setting", async () => {
    localStorage.clear();
    const copy = new ProgramCopy(localStorage, 'u_1');
    const s = setup(base, { copy });
    expect(copy.known(base.machine_id)).toBe(false);
    copy.set(base.machine_id, 'off');
    void s.conn.start(document.createElement('div'));
    s.frame({ v: 1, t: 'ready', build: BUILD });
    await flush();
    expect(s.posted.find((m) => m.t === 'init')).toMatchObject({
      kind: 'terminal',
      copy: false,
      copy_off: true,
    });
    s.frame({ v: 1, t: 'copy_supported' });
    expect(copy.off(base.machine_id)).toBe(true);
    copy.set(base.machine_id, 'ask');
    s.conn.close();
    copy.close();
    // Not Off: no copy_off member; copy_supported shows the setting and grants nothing.
    localStorage.clear();
    const copy2 = new ProgramCopy(localStorage, 'u_1');
    const s2 = setup(base, { copy: copy2 });
    void s2.conn.start(document.createElement('div'));
    s2.frame({ v: 1, t: 'ready', build: BUILD });
    await flush();
    expect(s2.posted.find((m) => m.t === 'init')).not.toHaveProperty('copy_off');
    s2.frame({ v: 1, t: 'copy_supported' });
    expect(copy2.known(base.machine_id)).toBe(true);
    expect(copy2.allowed(base.machine_id)).toBe(false);
    expect(copy2.asking(s2.conn)).toBe(false);
    s2.conn.close();
    copy2.close();
  });

  it('touch scroll by version: from v0.1.4 on, not before, null when it cannot tell', () => {
    expect(touchScrollByVersion('lem-0.1.3')).toBe(false);
    expect(touchScrollByVersion('lem-0.0.9')).toBe(false);
    expect(touchScrollByVersion('lem-0.1.4')).toBe(true);
    expect(touchScrollByVersion('lem-0.2.0')).toBe(true);
    for (const v of [undefined, '', 'lem-dev']) expect(touchScrollByVersion(v), String(v)).toBeNull();
  });

  it('a frame build mismatch reloads the frame once, then refuses', async () => {
    const s = setup(base);
    let reloads = 0;
    const host = (s.conn as unknown as { d: { host: FrameHostLike } }).d.host;
    host.reload = () => reloads++;
    void s.conn.start(document.createElement('div'));
    s.frame({ v: 1, t: 'ready', build: 'ffffffffffff' });
    await flush();
    s.frame({ v: 1, t: 'ready', build: 'ffffffffffff' });
    await flush();
    expect(reloads).toBe(1);
    expect(s.conn.snapshot.status).toBe('stale');
    expect(s.creates.length).toBe(0);
  });

  it('an fp that was not asked for causes no permit request', async () => {
    const s = setup(base, { autoFp: false });
    s.frame({ v: 1, t: 'fp', fp_b: encodeBase64Url(FP) });
    void s.conn.start(document.createElement('div'));
    s.frame({ v: 1, t: 'fp', fp_b: encodeBase64Url(FP) });
    s.frame({ v: 1, t: 'ready', build: BUILD });
    await flush();
    expect(s.creates.length).toBe(0);
  });

  for (const v of identity.offer) {
    it(`offer vector ${v.id}: the frame gets the offer only if the host proof verifies`, async () => {
      const s = await connected(v);
      s.signal(v.cid, { type: 'connection.offer', cid: v.cid, sdp: v.offer_sdp, hp: v.proof });
      await flush();
      const offered = s.posted.some((m) => m.t === 'offer');
      expect(offered).toBe(v.ok);
      if (!v.ok) {
        expect(s.sent).toContainEqual({
          type: 'connection.client_error',
          cid: v.cid,
          code: 'host_identity_check_failed',
        });
        expect(s.conn.snapshot.status).toBe('identity_failed');
      }
    });
  }

  it('ICE from the host waits for the offer to be sent, and is capped', async () => {
    const s = await connected(base);
    s.signal(base.cid, {
      type: 'connection.ice',
      cid: base.cid,
      candidate: 'candidate:1 1 udp 1 10.0.0.1 1 typ host',
    });
    expect(s.posted.some((m) => m.t === 'ice')).toBe(false);
    s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
    await flush();
    expect(s.posted.map((m) => m.t).slice(-2)).toEqual(['offer', 'ice']);
    for (let i = 0; i < 150; i++)
      s.signal(base.cid, { type: 'connection.ice', cid: base.cid, candidate: '' });
    expect(s.posted.filter((m) => m.t === 'ice').length).toBe(100);
  });

  it('the answer must carry fp_b', async () => {
    const good = await connected(base);
    good.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
    await flush();
    good.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
    await flush();
    expect(good.sent).toContainEqual({ type: 'connection.answer', cid: base.cid, sdp: sdpWith(FP) });

    const bad = await connected(base);
    bad.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
    await flush();
    bad.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(new Uint8Array(32).fill(9)) });
    await flush();
    expect(bad.sent.some((m) => m.type === 'connection.answer')).toBe(false);
    expect(bad.sent).toContainEqual({
      type: 'connection.client_error',
      cid: base.cid,
      code: 'answer_fingerprint_mismatch',
    });
  });

  // The frame (lem-frame.js onPrepare) makes a new certificate per prepare
  // and reports the fp of its latest prepare only; an fp does not say which
  // prepare it answers. "Relay only" clicked while the first prepare's fp
  // was on its way (e2e nat.spec.ts, chromium under load) got a permit for
  // that fp, then the frame answered with the second certificate: "The
  // frame answered with another certificate."
  it('a reconnect while a prepare is in flight takes its fp: the permit names the certificate the frame holds', async () => {
    const s = setup(base, { autoFp: false });
    // The frame's certificates, one per prepare it took; it holds the last.
    const made: Uint8Array[] = [];
    const prepare = () => made.push(new Uint8Array(32).fill(0x10 + made.length));
    const held = () => made[made.length - 1] ?? FP;
    void s.conn.start(document.createElement('div'));
    s.frame({ v: 1, t: 'ready', build: BUILD });
    await flush();
    expect(s.posted.map((m) => m.t)).toEqual(['init', 'prepare']);
    // The frame has made the first certificate; its fp is posted but not
    // yet delivered when the user clicks "Relay only".
    prepare();
    const first = held();
    void s.conn.reconnect('relay');
    await flush();
    // The frame takes any later prepare in turn, and reports its fp only.
    const prepares = s.posted.filter((m) => m.t === 'prepare').length;
    for (let i = 1; i < prepares; i++) prepare();
    s.frame({ v: 1, t: 'fp', fp_b: encodeBase64Url(first) });
    await flush();
    if (held() !== first) s.frame({ v: 1, t: 'fp', fp_b: encodeBase64Url(held()) });
    await flush();
    expect(s.creates.map((c) => c.transport)).toEqual(['relay']);
    expect(s.creates[0]?.fp_b, 'the permit names the certificate the frame holds').toBe(
      encodeBase64Url(held()),
    );
    s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
    await flush();
    s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(held()) });
    await flush();
    expect(s.sent.some((m) => m.type === 'connection.client_error')).toBe(false);
    expect(s.sent).toContainEqual({ type: 'connection.answer', cid: base.cid, sdp: sdpWith(held()) });
    expect(s.conn.snapshot.status).toBe('connecting');
  });

  it('a reconnect before the frame is initialised waits for it: the first connection uses the transport chosen', async () => {
    const s = setup(base);
    const left = s.limiter.left(terminal.ref.id);
    void s.conn.start(document.createElement('div'));
    void s.conn.reconnect('relay');
    await flush();
    expect(s.posted.length).toBe(0);
    s.frame({ v: 1, t: 'ready', build: BUILD });
    await flush();
    expect(s.posted.map((m) => m.t)).toEqual(['init', 'prepare']);
    expect(s.creates.map((c) => c.transport)).toEqual(['relay']);
    expect(s.limiter.left(terminal.ref.id), 'no reconnect spent').toBe(left);
  });

  it('ICE from the frame goes out only after the answer, and is capped (O-06)', async () => {
    const s = await connected(base);
    const iceOut = () => s.sent.filter((m) => m.type === 'connection.ice').length;
    s.frame({ v: 1, t: 'ice', cid: base.cid, candidate: '' });
    s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
    await flush();
    s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
    await flush();
    expect(iceOut(), 'before the answer').toBe(0);
    for (let i = 0; i < 150; i++) s.frame({ v: 1, t: 'ice', cid: base.cid, candidate: '' });
    await flush();
    expect(iceOut(), '[secure] the ICE cap toward signaling').toBe(100);
  });

  it('an answer before the offer was sent is ignored', async () => {
    const s = await connected(base);
    s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
    await flush();
    expect(s.sent.some((m) => m.type === 'connection.answer')).toBe(false);
  });

  it('a frame state of closed never reconnects (O-17)', async () => {
    const s = await connected(base);
    s.frame({ v: 1, t: 'state', cid: base.cid, s: 'closed' });
    s.frame({ v: 1, t: 'state', cid: base.cid, s: 'failed' });
    await flush();
    expect(s.creates.length).toBe(1);
    expect(s.conn.snapshot.status).toBe('failed');
  });

  it('host closes reconnect at most 3 times per 5 minutes (O-17)', async () => {
    const s = await connected(base);
    for (let i = 0; i < 10; i++) {
      const cid = s.sent.filter((m) => m.type === 'connection.open').at(-1);
      if (cid?.type !== 'connection.open') break;
      s.signal(cid.cid, { type: 'connection.closed', cid: cid.cid, reason: 'peer' });
      await flush();
    }
    expect(s.creates.length).toBe(4);
    expect(s.conn.snapshot.status).toBe('limited');
  });

  it('a revoked close does not reconnect', async () => {
    const s = await connected(base);
    s.signal(base.cid, { type: 'connection.closed', cid: base.cid, reason: 'revoked' });
    await flush();
    expect(s.creates.length).toBe(1);
    expect(s.posted.at(-1)).toEqual({ v: 1, t: 'close', cid: base.cid, reason: 'revoked' });
  });

  it('open shows the path the frame reports', async () => {
    const s = await connected(base);
    s.frame({ v: 1, t: 'state', cid: base.cid, s: 'open', path: 'relay' });
    expect(s.conn.snapshot).toMatchObject({ status: 'open', path: 'relay' });
    s.frame({ v: 1, t: 'state', cid: 'AAAAAAAAAAAAAAAAAAAAAA', s: 'failed' });
    expect(s.conn.snapshot.status).toBe('open');
  });
});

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

  it('[secure] a frame state of failed never causes the retry (O-17)', async () => {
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

  it('an attempt its host reports established in time is kept', async () => {
    vi.useFakeTimers();
    const s = await connected(base, { relay: true });
    await vi.advanceTimersByTimeAsync(AUTO_FALLBACK_MS - 1_000);
    s.signal(lastOpen(s), { type: 'connection.established', cid: lastOpen(s) });
    await vi.advanceTimersByTimeAsync(10 * AUTO_FALLBACK_MS);
    expect(s.creates.map((c) => c.transport)).toEqual(['auto']);
  });

  it('[secure] a frame state never hastens or causes it (O-17)', async () => {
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

  it('[secure] a refusal before any offer reads as it always did: only what this page saw decides', async () => {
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

  it('a guest connection names the pool used up: what is shared with you (ADR-0015 §8.4)', async () => {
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

describe('ResourceConnection: signaling lost (D-1)', () => {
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
    // The machine is back first: signaling is still down, so no permit.
    s.machine.online = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(s.creates.length, 'no reconnect while signaling is down').toBe(1);
    // Signaling is back but the machine is not yet (its engine reconnects).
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
    // Once only: later opens and checks spend nothing.
    const checks = s.listed();
    s.signalingOpened();
    await vi.advanceTimersByTimeAsync(LOST_MAX_MS);
    expect(s.creates.length).toBe(2);
    expect(s.listed(), 'the wait ended with the reconnect').toBe(checks);
  });

  it('a signaling open with the machine online reconnects within the open jitter', async () => {
    const s = await live();
    s.signalingClosed(1006, true);
    s.signalingOpened();
    await vi.advanceTimersByTimeAsync(OPEN_JITTER_MS);
    await flush();
    expect(s.creates.length).toBe(2);
  });

  it('[secure] 4001 (signed out) ends the connection at once and never reconnects', async () => {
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

  it('[secure] signed out while signaling was lost: ends at the first check that reaches the CP', async () => {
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

  it('[secure] the machine removed while signaling was lost: ends, no reconnect', async () => {
    const s = await live();
    s.machine.status = 'revoked';
    s.signalingClosed(4000, true);
    s.signalingOpened();
    await vi.advanceTimersByTimeAsync(OPEN_JITTER_MS);
    expect(closesPosted(s)).toEqual([{ v: 1, t: 'close', cid: base.cid, reason: 'revoked' }]);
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

describe('ResourceConnection: signaling lost, review 1 (M1, S1, S2)', () => {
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
    it(`[secure] over the reconnect cap the kept connection is still watched: ${gone} ends it at the next check`, async () => {
      const s = await live();
      for (let i = 0; i < 3; i++) s.limiter.take(terminal.ref.id);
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

  it('[secure] a machine-list request that never answers does not stop the checks', async () => {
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

  it('[secure] the lease bound is its own timer: it ends the wait on time, whatever the checks do', async () => {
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
      mount: () => {},
      reload: () => {},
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
  /** Ended for good: the connection closed as signed in as someone else
   * (the page itself is ended by the API's one handler: api/client.ts), and
   * nothing asked for again, whatever comes next. */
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
    expect(s.creates.length, '[secure] a permit was asked for again').toBe(creates);
    expect(s.listed(), 'the machine was checked again').toBe(checks);
  };

  it("[secure] every permit request names the page's user, bound when the page was built, never read when sent", async () => {
    const s = await connected(base);
    // The browser's session is another user's by now (me() would say
    // u_2): the reconnect still names the user the page was built for.
    await s.conn.reconnect('relay');
    await flush();
    expect(s.creates.map((c) => c.user_id)).toEqual(['u_1', 'u_1']);
    expect(s.meCalls(), '[secure] the user was read when the request was sent').toBe(0);
  });

  it('[secure] the first permit refused as for another user (user_mismatch) ends the connection, with no retry', async () => {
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

  it('[secure] a host-close reconnect refused as for another user ends the connection, with no retry', async () => {
    const s = await live();
    s.refuseCreate.push(mismatch());
    s.signal(base.cid, { type: 'connection.closed', cid: base.cid, reason: 'peer' });
    await flush();
    expect(s.creates).toHaveLength(2);
    await endedHere(s, 2);
  });

  // Under another user's session the machine list is that user's, which
  // lacks this page's machine: the control plane refuses the check itself
  // (Lem-User), and the connection must not read the refusal as revoked.
  it('[secure] signaling lost, then the machine check refused as for another user: ended, never "revoked", no permit asked', async () => {
    const s = await live();
    const details: (string | undefined)[] = [];
    s.conn.subscribe(() => details.push(s.conn.snapshot.detail));
    s.machine.refuse = mismatch();
    s.signalingClosed(1006, true);
    s.signalingOpened();
    await vi.advanceTimersByTimeAsync(OPEN_JITTER_MS);
    await flush();
    expect(s.listed()).toBeGreaterThan(0);
    expect(details, '[secure] the user was told access was revoked').not.toContain('Access was revoked.');
    await endedHere(s, 1);
  });

  it('[secure] signaling closed 4003 (the upgrade named another user): ended, never reconnected', async () => {
    const s = await live();
    s.signalingClosed(4003, false);
    await flush();
    expect(s.listed(), 'the machine was checked').toBe(0);
    await endedHere(s, 1);
  });
});

describe("ResourceConnection: an app frame's content word (display only) and Reload", () => {
  /** An app connected: the offer passed to the frame, its answer sent, its
   * state open. */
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

  it('keeps what the frame says, for display', async () => {
    const s = await openApp();
    expect(s.conn.snapshot.content).toBeUndefined();
    s.frame({ v: 1, t: 'content', s: 'loading' });
    expect(s.conn.snapshot.content).toBe('loading');
    s.frame({ v: 1, t: 'content', s: 'loaded' });
    expect(s.conn.snapshot.content).toBe('loaded');
  });

  it('[secure] a forged or flapping content word only shows or hides the hint: no reload, request, signaling, close or reconnect spent', async () => {
    const s = await openApp();
    const posted = s.posted.length;
    const sent = s.sent.length;
    const left = s.limiter.left(app.ref.id);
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
    expect(s.limiter.left(app.ref.id)).toBe(left);
    expect(s.conn.snapshot.status).toBe('open');
  });

  it("[secure] a terminal's frame has no content word", async () => {
    const s = await connected(base);
    s.frame({ v: 1, t: 'content', s: 'failed' });
    expect(s.conn.snapshot.content).toBeUndefined();
  });

  it("Reload (the user's): the frame loaded again, init again, a new permit; counted by the limiter", async () => {
    const s = await openApp();
    s.frame({ v: 1, t: 'content', s: 'failed' });
    const left = s.limiter.left(app.ref.id);
    const inits = s.posted.filter((m) => m.t === 'init').length;
    const reloaded = s.conn.reloadFrame();
    await flush();
    expect(s.reloads()).toBe(1);
    expect(s.conn.snapshot.status).toBe('connecting');
    expect(s.conn.snapshot.content).toBeUndefined();
    // The old connection is told to close.
    expect(s.posted.some((m) => m.t === 'close' && m.cid === base.cid)).toBe(true);
    s.frame({ v: 1, t: 'ready', build: BUILD });
    await reloaded;
    await flush();
    expect(s.posted.filter((m) => m.t === 'init').length).toBe(inits + 1);
    expect(s.creates.length).toBe(2);
    expect(s.limiter.left(app.ref.id)).toBe(left - 1);
  });

  it("Reload and the Connection dialog's Reconnect do not fight: one token each, one permit for the reload", async () => {
    const s = await openApp();
    const left = s.limiter.left(app.ref.id);
    const reloaded = s.conn.reloadFrame();
    await flush();
    expect(s.reloads()).toBe(1);
    // The dialog's Reconnect, while the frame is loading again: nothing to
    // prepare yet, so nothing spent and nothing posted.
    const posted = s.posted.length;
    await s.conn.reconnect('relay');
    expect(s.limiter.left(app.ref.id)).toBe(left - 1);
    expect(s.posted.length).toBe(posted);
    expect(s.conn.snapshot.status).toBe('connecting');
    s.frame({ v: 1, t: 'ready', build: BUILD });
    await reloaded;
    await flush();
    // The reload's own connect, on the transport chosen meanwhile.
    expect(s.creates.length).toBe(2);
    expect(s.creates[1]?.transport).toBe('relay');
    expect(s.limiter.left(app.ref.id)).toBe(left - 1);
  });

  it('Reload over the cap (another tab took the last) does nothing, and leaves the live connection be', async () => {
    const s = await openApp();
    while (s.limiter.left(app.ref.id) > 0) s.limiter.take(app.ref.id);
    const posted = s.posted.length;
    await s.conn.reloadFrame();
    expect(s.reloads()).toBe(0);
    expect(s.posted.length).toBe(posted);
    expect(s.conn.snapshot.status).toBe('open');
  });
});

describe('ResourceConnection: an ICE restart (17, ADR-0017)', () => {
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

  /** Connected, its offer verified, answered and established. */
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

  /** A genuine HP, by the vector's host key, over another fp_H: the host
   * itself with another certificate. */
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
      // Nothing else: no permit, no close to the frame, no recheck after.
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

  it('[secure] R1: a restart offer with another fp_H, even with a genuine HP, is refused: a fresh connection instead', async () => {
    for (const forged of [true, false]) {
      vi.useFakeTimers();
      const s = await established();
      try {
        // forged: signaling swapped fp_H (HP fails); else the host's key
        // signed another certificate (HP passes, the pin does not).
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
        // The fallback: a new permit for a new certificate, naming the cid.
        expect(s.creates).toHaveLength(2);
        expect(s.creates[1]).toMatchObject({ replaces: base.cid });
        expect(s.posted.filter((m) => m.t === 'close').at(-1)).toMatchObject({ cid: base.cid });
      } finally {
        s.conn.close();
        vi.useRealTimers();
      }
    }
  });

  it('[secure] R2: a restart answer with another certificate is never sent: a fresh connection instead', async () => {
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

  it('an engine that never answers (v0.1.10): no connection.restarting in time is a refusal', async () => {
    vi.useFakeTimers();
    const s = await established();
    try {
      s.signalingClosed(1006, true);
      s.signalingOpened();
      await flush();
      expect(restarts(s)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(RESTART_ACCEPT_MS - 10);
      expect(s.creates).toHaveLength(1);
      // Then 9 as before: the machine list, then the reconnect.
      await vi.advanceTimersByTimeAsync(10 + OPEN_JITTER_MS + 10);
      expect(s.creates).toHaveLength(2);
      expect(s.creates[1]).toMatchObject({ replaces: base.cid });
      expect(restarts(s)).toHaveLength(1);
    } finally {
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
      await vi.advanceTimersByTimeAsync(RESTART_TIMEOUT_MS - 10);
      expect(s.creates).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(20);
      expect(s.creates).toHaveLength(2);
      // A late established for the old cid changes nothing.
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

  it('bounded: one in flight, one per RESTART_EVERY_MS, RESTARTS_MAX in the window', async () => {
    vi.useFakeTimers();
    const s = await established();
    const done = async () => {
      s.signal(base.cid, { type: 'connection.restarting', cid: base.cid, ice_servers: FRESH });
      s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
      await settle();
      s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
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
        if (s.sent.at(-1)?.type === 'connection.restart') await done();
      }
      expect(restarts(s)).toHaveLength(RESTARTS_MAX);
      expect(s.creates).toHaveLength(1);
      expect(types(s).filter((t) => t === 'connection.client_error')).toHaveLength(0);
    } finally {
      s.conn.close();
      vi.useRealTimers();
    }
  });

  it('[secure] a frame never asks: its disconnected shows reconnecting and sends a heartbeat, at most one in 5 s', async () => {
    const s = await established();
    for (let i = 0; i < 5; i++) s.frame({ v: 1, t: 'state', cid: base.cid, s: 'disconnected' });
    await flush();
    expect(restarts(s)).toHaveLength(0);
    expect(types(s).filter((t) => t === 'heartbeat')).toHaveLength(1);
    expect(s.conn.snapshot).toMatchObject({ status: 'open', reconnecting: true });
    // Back by itself: reconnecting no more.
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

  it('S2-2: online against an engine that cannot restart (v0.1.10) changes nothing: no reconnect, no cap spent', async () => {
    for (const answer of ['refused', 'none'] as const) {
      vi.useFakeTimers();
      const s = await established();
      try {
        const left = s.limiter.left(terminal.ref.id);
        const posted = s.posted.length;
        window.dispatchEvent(new Event('offline'));
        window.dispatchEvent(new Event('online'));
        await flush();
        expect(restarts(s)).toHaveLength(1);
        if (answer === 'refused')
          s.signal(base.cid, { type: 'connection.error', cid: base.cid, code: 'rejected' });
        await vi.advanceTimersByTimeAsync(RESTART_ACCEPT_MS + OPEN_JITTER_MS + LOST_MAX_MS);
        expect(s.creates, answer).toHaveLength(1);
        expect(s.limiter.left(terminal.ref.id), answer).toBe(left);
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

  it("[secure] a frame cannot move the start bound: its disconnected and open leave D's first sign alone", async () => {
    vi.useFakeTimers();
    const s = await established();
    try {
      // The frame's word long before: no sign of D's.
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

  it('[secure] a frame holds "Reconnecting" HINT_MAX_MS at most', async () => {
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
    while (s.limiter.left(terminal.ref.id) > 0) s.limiter.take(terminal.ref.id);
    s.signal(base.cid, { type: 'connection.disconnected', cid: base.cid });
    s.signal(base.cid, { type: 'connection.error', cid: base.cid, code: 'rejected' });
    await flush();
    expect(s.creates).toHaveLength(1);
    expect(s.posted.at(-1)).toMatchObject({ t: 'close', cid: base.cid });
    expect(s.conn.snapshot.status).toBe('limited');
    // The frame's late open does not bring it back.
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

  it('[secure] a connection not yet established, or a view that ended, is never asked about', async () => {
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
});
