// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it } from 'vitest';
import type { FrameHostLike } from './frame-host';
import { ProgramCopy } from './program-copy';
import { identity, BUILD, flush, FP, sdpWith, terminal, setup, connected, base } from '@/test-connection';

describe('ResourceConnection', () => {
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

  it("a terminal's init says rows: true only while this device has the new terminal renderer on, read as the frame starts", async () => {
    const init = async (rows?: () => boolean) => {
      const s = setup(base, rows === undefined ? {} : { rows });
      void s.conn.start(document.createElement('div'));
      s.frame({ v: 1, t: 'ready', build: BUILD });
      await flush();
      const m = s.posted.find((x) => x.t === 'init');
      s.conn.close();
      return m;
    };
    expect(await init(() => true)).toMatchObject({ kind: 'terminal', rows: true });
    expect(await init(() => false)).not.toHaveProperty('rows');
    expect(await init()).not.toHaveProperty('rows');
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
    // v0.1.3 drops tag 5, so the frame must say what it needs.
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
    copy.set(base.machine_id, 'allow');
    expect(s.posted.filter((m) => m.t === 'copy').at(-1)).toEqual({ v: 1, t: 'copy', allow: true });
    copy.set(base.machine_id, 'ask');
    expect(s.posted.filter((m) => m.t === 'copy').at(-1)).toEqual({ v: 1, t: 'copy', allow: false });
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

  it('kept: a terminal still on its last screen, for its own document only; an app cannot say it', async () => {
    const s = await connected(base);
    s.frame({ v: 1, t: 'state', cid: base.cid, s: 'open' });
    s.frame({ v: 1, t: 'kept', on: true });
    expect(s.conn.snapshot).toMatchObject({ status: 'open', kept: true });
    s.frame({ v: 1, t: 'kept', on: false });
    expect(s.conn.snapshot.kept).toBeUndefined();
    s.frame({ v: 1, t: 'kept', on: true });
    void s.conn.reloadFrame();
    expect(s.conn.snapshot.kept, 'outlived its document').toBeUndefined();
    s.frame({ v: 1, t: 'kept', on: true });
    expect(s.conn.snapshot.kept, 'taken from a document not begun').toBeUndefined();
    s.conn.close();

    const app = await connected(base, { kind: 'app' });
    app.frame({ v: 1, t: 'kept', on: true });
    expect(app.conn.snapshot.kept).toBeUndefined();
    app.conn.close();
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
    // Its schema is another: an init with a member it does not know would be refused.
    expect(s.posted.map((m) => m.t)).not.toContain('init');
  });

  it('an app’s frame is named its page’s key at each load, and the page the user chose at the first alone', async () => {
    const pageKey = 'AAAAAAAAAAAAAAAAAAAAAA';
    const s = await connected(base, { kind: 'app', page: { path: '/chosen', hash: '#a', pageKey } });
    void s.conn.reloadFrame();
    await flush();
    s.frame({ v: 1, t: 'ready', build: BUILD });
    await flush();
    const inits = s.posted.filter((m) => m.t === 'init');
    expect(inits).toMatchObject([{ path: '/chosen', hash: '#a', page_key: pageKey }, { page_key: pageKey }]);
    expect(inits[1]).not.toHaveProperty('path');
    s.conn.close();

    const none = await connected(base, { kind: 'app' });
    expect(none.posted.find((m) => m.t === 'init')).not.toHaveProperty('page_key');
    none.conn.close();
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

  // The frame makes a new certificate per prepare and reports only its latest
  // fp, which does not say which prepare it answers. A permit for an earlier
  // fp fails on the answer's certificate.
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
    // The first fp is posted but not yet delivered when "Relay only" is clicked.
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
    const left = s.limiter.left(s.key);
    void s.conn.start(document.createElement('div'));
    void s.conn.reconnect('relay');
    await flush();
    expect(s.posted.length).toBe(0);
    s.frame({ v: 1, t: 'ready', build: BUILD });
    await flush();
    expect(s.posted.map((m) => m.t)).toEqual(['init', 'prepare']);
    expect(s.creates.map((c) => c.transport)).toEqual(['relay']);
    expect(s.limiter.left(s.key), 'no reconnect spent').toBe(left);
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

  it('a revoked close does not reconnect', async () => {
    const s = await connected(base);
    s.signal(base.cid, { type: 'connection.closed', cid: base.cid, reason: 'revoked' });
    await flush();
    expect(s.creates.length).toBe(1);
    expect(s.conn.snapshot).toMatchObject({ status: 'closed', revoked: true });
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
