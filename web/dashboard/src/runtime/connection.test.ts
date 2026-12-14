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

// The dashboard's half of a connection, with a fake frame, API
// and signaling: the offer check (every identity-v1 offer vector) happens
// before the frame sees the offer; the answer must carry fp_b; fp is taken
// only while awaited; a frame state never reconnects; host closes reconnect
// within the cap; a signaling loss keeps the frame and reconnects
// once signaling and the machine are back.

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it } from 'vitest';
import { ResourceConnection, touchScrollByVersion } from './connection';
import type { FrameHostLike } from './frame-host';
import { ProgramCopy } from './program-copy';
import { identity, BUILD, flush, FP, sdpWith, terminal, setup, connected, base } from '@/test-connection';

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
    // A frame's copy_ask grants nothing: it shows the question.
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

  it("program copy Off: init says copy_off; the frame's copy_supported only shows the setting", async () => {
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

  it('ICE from the frame goes out only after the answer, and is capped', async () => {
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
    expect(iceOut(), 'the ICE cap toward signaling').toBe(100);
  });

  it('an answer before the offer was sent is ignored', async () => {
    const s = await connected(base);
    s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
    await flush();
    expect(s.sent.some((m) => m.type === 'connection.answer')).toBe(false);
  });

  it('a frame state of closed never reconnects', async () => {
    const s = await connected(base);
    s.frame({ v: 1, t: 'state', cid: base.cid, s: 'closed' });
    s.frame({ v: 1, t: 'state', cid: base.cid, s: 'failed' });
    await flush();
    expect(s.creates.length).toBe(1);
    expect(s.conn.snapshot.status).toBe('failed');
  });

  it('host closes reconnect at most 3 times per 5 minutes', async () => {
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
