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
// within the cap (O-17).

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it } from 'vitest';
import type { Api } from '@/api/client';
import type { CidMessage, Signaling } from '@/api/signaling';
import type { FrameIn, FrameOut, SignalingOut, TerminalItem } from '@/api/types';
import { ResourceConnection } from './connection';
import type { FrameHostLike } from './frame-host';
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
  for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 0));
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

function setup(v: OfferVector, { autoFp = true }: { autoFp?: boolean } = {}) {
  const posted: FrameOut[] = [];
  const host: FrameHostLike = {
    onMessage: null,
    mount: () => {},
    reload: () => {},
    unmount: () => {},
    post: (m) => {
      posted.push(m);
      if (m.t === 'prepare' && autoFp)
        setTimeout(() => host.onMessage?.({ v: 1, t: 'fp', fp_b: encodeBase64Url(FP) }), 0);
    },
  };
  const sent: SignalingOut[] = [];
  const handlers = new Map<string, (m: CidMessage) => void>();
  const signaling: Signaling = {
    send: async (m) => {
      sent.push(m);
    },
    onCid: (cid, fn) => {
      handlers.set(cid, fn);
      return () => handlers.delete(cid);
    },
    onOperation: () => () => {},
    onOpen: () => () => {},
    ready: async () => {},
  };
  const creates: { fp_b: string; transport: string }[] = [];
  let n = 0;
  const api = {
    createConnection: async (req: { fp_b: string; transport: string }) => {
      creates.push(req);
      n++;
      return {
        cid: n === 1 ? v.cid : encodeBase64Url(new Uint8Array(16).fill(n)),
        permit: v.permit,
        host_key: { pub: v.host_key, key_version: v.key_version },
        ice_servers: [],
      };
    },
  } as unknown as Api;
  const conn = new ResourceConnection({
    cpOrigin: v.cp_origin,
    build: BUILD,
    userId: 'u_1',
    machineId: v.machine_id,
    resource: terminal,
    api,
    signaling,
    host,
    limiter: new ReconnectLimiter(),
  });
  const frame = (m: FrameIn) => host.onMessage?.(m);
  const signal = (cid: string, m: Bare<CidMessage>) =>
    handlers.get(cid)?.({ v: 1, id: '01JDX5Q0Z8K3M4N5P6R7S8T9AB', ...m } as CidMessage);
  return { conn, posted, sent, creates, frame, signal, handlers };
}

async function connected(v: OfferVector) {
  const s = setup(v);
  void s.conn.start(document.createElement('div'));
  s.frame({ v: 1, t: 'ready', build: BUILD });
  await flush();
  return s;
}

const base = identity.offer.find((o) => o.id === 'offer-ok');
if (base === undefined) throw new Error('no offer-ok vector');

describe('ResourceConnection', () => {
  it('ready, init, prepare, fp, then the permit request and connection.open', async () => {
    const s = await connected(base);
    expect(s.posted.map((m) => m.t)).toEqual(['init', 'prepare']);
    expect(s.creates).toEqual([
      {
        machine_id: base.machine_id,
        resource: terminal.ref.id,
        fp_b: encodeBase64Url(FP),
        transport: 'auto',
      },
    ]);
    expect(s.sent).toEqual([{ type: 'connection.open', cid: base.cid }]);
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
