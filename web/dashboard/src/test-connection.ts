// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

/** The fake frame, API and signaling the ResourceConnection tests drive
 * (runtime/connection*.test.ts): one harness, so the tests can be split over
 * files that run at once. */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { vi } from 'vitest';
import { ProblemError } from '@/api/client';
import type { CidMessage, Signaling } from '@/api/signaling';
import type {
  AppItem,
  FrameIn,
  FrameOut,
  IceServer,
  ProblemCode,
  SignalingOut,
  TerminalItem,
} from '@/api/types';
import type { ConnectionLock } from '@/lock/tab';
import { ResourceConnection, type ConnectionApi } from '@/runtime/connection';
import type { FrameHostLike } from '@/runtime/frame-host';
import { ProgramCopy } from '@/runtime/program-copy';
import { ReconnectLimiter, resourceKey } from '@/runtime/reconnect';
import type { TerminalScreen } from '@/runtime/saved-screens';
import { cryptoIdle } from '@/test-crypto';

export interface OfferVector {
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
export const identity = JSON.parse(
  readFileSync(resolve(process.cwd(), '../../protocol/identity-v1-vectors.json'), 'utf8'),
) as { offer: OfferVector[] };

// Omit, distributed over the union.
export type Bare<T> = T extends unknown ? Omit<T, 'v' | 'id'> : never;

export const BUILD = '0123456789ab';
// The fake clock moves exactly 30 ticks, as ever; between them, real time for WebCrypto to finish.
export const flush = async () => {
  for (let i = 0; i < 30; i++) {
    // A zero-delay timer set inside a fake tick is due 1 ms later.
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(1);
    else await new Promise((r) => setTimeout(r, 0));
    await cryptoIdle();
  }
};
export const hex = (b: Uint8Array) =>
  [...b].map((x) => x.toString(16).padStart(2, '0').toUpperCase()).join(':');
export const FP = new Uint8Array(32).fill(0x42);
export const sdpWith = (fp: Uint8Array) =>
  `v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=fingerprint:sha-256 ${hex(fp)}\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n`;

export const terminal: TerminalItem = {
  ref: { kind: 'terminal', id: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW' },
  label: 'shell',
  created_at: 1,
  updated_at: 1,
  state: 'running',
  attached: 0,
};

export const app: AppItem = {
  ref: { kind: 'app', id: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9VW' },
  label: 'grafana',
  created_at: 1,
  updated_at: 1,
  upstream: { kind: 'loopback', port: 3000, family: 'v4' },
  published: false,
  reachability: 'reachable',
};

export function setup(
  v: OfferVector,
  {
    autoFp = true,
    autoReady = false,
    relay = false,
    ice,
    vectorOn = 1,
    note,
    engineVersion,
    copy,
    rows,
    guest,
    mode,
    kind = 'terminal',
    liveness = false,
    lock,
    screen,
    page,
  }: {
    /** What is connected to: a terminal, or an app. */
    kind?: 'terminal' | 'app';
    autoFp?: boolean;
    /** The frame says it is ready whenever it is loaded. */
    autoReady?: boolean;
    relay?: boolean;
    /** The ICE servers the CP hands out, in place of relay's. */
    ice?: IceServer[];
    vectorOn?: number;
    note?: 'exhausted' | 'unavailable';
    engineVersion?: string;
    copy?: ProgramCopy;
    /** Whether this device has the new terminal renderer on. */
    rows?: () => boolean;
    /** A guest connection, through this share. */
    guest?: string;
    /** The stream mode the CP answers a guest connection with. */
    mode?: 'control' | 'view';
    /** The connection pings its frame, as a pane's does. */
    liveness?: boolean;
    /** What this page knows of Lock; without it, nothing. */
    lock?: ConnectionLock;
    /** The terminal's last screen, kept for a page loaded again. */
    screen?: TerminalScreen;
    /** An app's first page, and the key its frame keeps its page under. */
    page?: { path?: string; hash?: string; pageKey?: string };
  } = {},
) {
  const posted: FrameOut[] = [];
  let mounts = 0;
  let loads = 0;
  let reloads = 0;
  let blanks = 0;
  const loaded = () => {
    if (autoReady) host.onMessage?.({ v: 1, t: 'ready', build: BUILD });
  };
  const host: FrameHostLike = {
    onMessage: null,
    onLoad: null,
    mount: () => {
      mounts++;
    },
    load: () => {
      loads++;
      loaded();
    },
    reload: () => {
      reloads++;
      loaded();
    },
    unmount: () => {},
    blank: () => {
      blanks++;
    },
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
    onSecret: () => () => {},
    onLock: () => () => {},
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
  const api: ConnectionApi = {
    createConnection: async (req: { user_id: string; fp_b: string; transport: string }) => {
      creates.push(req);
      const refused = refuseCreate.shift();
      if (refused !== undefined) throw refused;
      n++;
      return {
        // vectorOn: which permit gets the vector's cid, so that its offer verifies; 0: every one.
        cid: vectorOn === 0 || n === vectorOn ? v.cid : encodeBase64Url(new Uint8Array(16).fill(n)),
        permit: v.permit,
        host_key: { pub: v.host_key, key_version: v.key_version },
        // relay: the CP handed out a relay, as the hosted service does.
        ice_servers:
          ice ??
          (relay
            ? [
                { urls: ['stun:turn.example:3478'] },
                { urls: ['turns:turn.example:443?transport=tcp'], username: '1:h', credential: 'c' },
              ]
            : []),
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
  } as unknown as ConnectionApi;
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
    ...(rows !== undefined ? { rows } : {}),
    ...(guest !== undefined ? { guest: { shareId: guest } } : {}),
    ...(liveness ? { liveness: true as const } : {}),
    ...(lock !== undefined ? { lock } : {}),
    ...(screen !== undefined ? { screen } : {}),
    ...page,
  };
  const conn = new ResourceConnection(deps);
  const documentLoaded = () => host.onLoad?.();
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
    documentLoaded,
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
    mounts: () => mounts,
    loads: () => loads,
    reloads: () => reloads,
    // What the limiter counts this connection's resource under.
    key: resourceKey(v.machine_id, (kind === 'app' ? app : terminal).ref.id),
    blanks: () => blanks,
  };
}

export async function connected(
  v: OfferVector,
  opts: {
    relay?: boolean;
    ice?: IceServer[];
    vectorOn?: number;
    note?: 'exhausted' | 'unavailable';
    guest?: string;
    mode?: 'control' | 'view';
    kind?: 'terminal' | 'app';
    liveness?: boolean;
    lock?: ConnectionLock;
    screen?: TerminalScreen;
    page?: { path?: string; hash?: string; pageKey?: string };
  } = {},
) {
  const s = setup(v, opts);
  void s.conn.start(document.createElement('div'));
  s.frame({ v: 1, t: 'ready', build: BUILD });
  await flush();
  return s;
}

const offerOk = identity.offer.find((o) => o.id === 'offer-ok');
if (offerOk === undefined) throw new Error('no offer-ok vector');
export const base: OfferVector = offerOk;

export const SHARE = 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9VW';
export const refusal = (status: number, code: ProblemCode) =>
  new ProblemError({ type: 'about:blank', title: 'Refused', status, code });
