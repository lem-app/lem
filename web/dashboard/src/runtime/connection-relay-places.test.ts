// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IceServer } from '@/api/types';
import { base, connected, flush } from '@/test-connection';
import { cryptoIdle } from '@/test-crypto';

const STUN = 'stun:turn.example:3478';
const UDP = 'turn:turn.example:3478?transport=udp';
const TLS = 'turns:turn.example:443?transport=tcp';
const ICE: IceServer[] = [{ urls: [STUN] }, { urls: [UDP, TLS], username: '1:h', credential: 'c' }];
const SRFLX = 'candidate:1 1 udp 1 203.0.113.1 5000 typ srflx raddr 0.0.0.0 rport 0';

class FakePC {
  static made: FakePC[] = [];
  onicecandidate: ((e: { candidate: { candidate: string } | null }) => void) | null = null;
  closed = false;
  readonly config: RTCConfiguration;
  constructor(config: RTCConfiguration) {
    this.config = config;
    FakePC.made.push(this);
  }
  createDataChannel(): void {}
  createOffer = () => Promise.resolve({ type: 'offer', sdp: '' });
  setLocalDescription = () => Promise.resolve();
  close(): void {
    this.closed = true;
  }
}

describe('ResourceConnection: the relay servers its frame gathers on', () => {
  beforeEach(() => {
    FakePC.made = [];
    vi.stubGlobal('RTCPeerConnection', FakePC);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function asked() {
    const s = await connected(base, { ice: ICE });
    const question = FakePC.made[0];
    if (question === undefined) throw new Error('nothing was asked');
    vi.useFakeTimers();
    const offer = async () => {
      s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
      await flush();
    };
    const urls = () => s.posted.find((m) => m.t === 'offer')?.ice_servers.flatMap((x) => x.urls);
    // The fake milliseconds until the frame has the offer.
    const passed = async () => {
      const from = Date.now();
      s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
      for (let i = 0; i < 1000 && urls() === undefined; i++) {
        await vi.advanceTimersByTimeAsync(1);
        await cryptoIdle();
      }
      return Date.now() - from;
    };
    return { question, offer, passed, urls, conn: s.conn, close: () => s.conn.close() };
  }
  const answers = (q: FakePC) => q.onicecandidate?.({ candidate: { candidate: SRFLX } });

  it('UDP answered: the relay over UDP alone, which is one allocation', async () => {
    const s = await asked();
    answers(s.question);
    await s.offer();
    expect(s.question.config.iceServers, 'the question allocates nothing').toEqual([{ urls: [STUN] }]);
    expect(s.question.closed).toBe(true);
    expect(s.urls()).toEqual([STUN, UDP]);
    s.close();
  });

  it('an answer just after the offer still counts', async () => {
    const s = await asked();
    await s.offer();
    expect(s.urls()).toBeUndefined();
    answers(s.question);
    await flush();
    expect(s.urls()).toEqual([STUN, UDP]);
    s.close();
  });

  it('no answer: the offer waits 50 ms for it, and takes every server', async () => {
    const refused = await asked();
    refused.question.onicecandidate?.({ candidate: null });
    const unwaited = await refused.passed();
    refused.close();
    vi.useRealTimers();
    FakePC.made = [];
    const s = await asked();
    expect((await s.passed()) - unwaited).toBe(50);
    expect(s.urls()).toEqual([STUN, UDP, TLS]);
    s.close();
  });

  it('a connection replaced while its offer waits: the frame never gets that offer', async () => {
    const s = await asked();
    await s.offer();
    expect(s.urls(), 'precondition: it waits').toBeUndefined();
    void s.conn.reconnect();
    await flush();
    await flush();
    expect(s.urls()).toBeUndefined();
    s.close();
  });

  it('the browser makes no connection to ask with: every server, at once', async () => {
    vi.stubGlobal('RTCPeerConnection', function () {
      throw new DOMException('Cannot create so many PeerConnections', 'UnknownError');
    });
    const s = await connected(base, { ice: ICE });
    s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
    await flush();
    expect(s.posted.find((m) => m.t === 'offer')?.ice_servers).toEqual(ICE);
    s.conn.close();
  });

  it('UDP does not answer: every server, at once', async () => {
    const s = await asked();
    s.question.onicecandidate?.({ candidate: null });
    await s.offer();
    expect(s.urls()).toEqual([STUN, UDP, TLS]);
    s.close();
  });

  it('relay only asks nothing: its frame tries UDP first by itself', async () => {
    const s = await connected(base, { ice: ICE });
    void s.conn.reconnect('relay');
    await flush();
    expect(s.creates.map((c) => c.transport)).toEqual(['auto', 'relay']);
    expect(FakePC.made).toHaveLength(1);
    s.conn.close();
  });
});
