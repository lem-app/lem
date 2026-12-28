// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { encodeBase64Url, parseSdpFingerprint } from '@lem/runtime/lem-protocol.js';
import { describe, expect, it } from 'vitest';
import type { HostKey, LockCode } from '@/api/types';
import type { DashboardConfig } from '@/lib/config';
import { LockStop, type Stop } from '@/lock/stop';
import type { ConnectionAsk, ConnectionLock } from '@/lock/tab';
import { base, connected, flush, FP, sdpWith, setup, terminal } from '@/test-connection';
import { fakeLock } from '@/test-lock';
import { CFG } from '@/test-workspace';
import { Workspaces } from './workspace';

type Set = Awaited<ReturnType<typeof connected>>;

/** What stands behind a connection, told by the test what to say and when. */
class Gate implements ConnectionLock {
  readonly named: HostKey[] = [];
  readonly asked: ConnectionAsk[] = [];
  readonly codes: LockCode[] = [];
  before = async () => {};
  verdict: () => Promise<void> = async () => {};
  show: () => Promise<string | undefined> = async () => 'shown';
  again: () => Promise<void> = async () => {};
  /** Who waits for this to be put right, and since when it was what. */
  waits: { was: Stop; fn: () => void } | null = null;
  shuts: (() => void) | null = null;

  check = async (named: HostKey) => {
    this.named.push(named);
    await this.verdict();
  };
  answer = async (ask: ConnectionAsk) => {
    this.asked.push(ask);
    return this.show();
  };
  refused = async (code: LockCode) => {
    this.codes.push(code);
    await this.again();
  };
  changed = (was: Stop, fn: () => void) => {
    this.waits = { was, fn };
    return () => {
      this.waits = null;
    };
  };
  shut = (fn: () => void) => {
    this.shuts = fn;
    return () => {
      this.shuts = null;
    };
  };
}

const offer = (s: Set, sdp = base.offer_sdp, hp = base.proof) =>
  s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp, hp });
const answers = (s: Set) => s.sent.filter((m) => m.type === 'connection.answer');
const ice = (n: number) => `candidate:${n} 1 udp 1 192.0.2.${n} 9 typ host`;

const answered = async (lock: Gate, opts: Parameters<typeof connected>[1] = {}) => {
  const s = await connected(base, { ...opts, lock });
  offer(s);
  await flush();
  s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
  await flush();
  return s;
};
const opened = async (lock: Gate) => {
  const s = await answered(lock, { vectorOn: 0 });
  s.signal(base.cid, { type: 'connection.established', cid: base.cid });
  s.frame({ v: 1, t: 'state', cid: base.cid, s: 'open', path: 'direct' });
  await flush();
  return s;
};
const stopped = (what: Stop) => () => Promise.reject(new LockStop(what));

describe('ResourceConnection under Lock', () => {
  it('without it, the answer goes out at once and as it always did', async () => {
    const s = await connected(base);
    offer(s);
    await flush();
    s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
    expect(answers(s)).toEqual([{ type: 'connection.answer', cid: base.cid, sdp: sdpWith(FP) }]);
    s.conn.close();
  });

  it('with nothing to show, sends nothing more than without it', async () => {
    const lock = new Gate();
    lock.show = async () => undefined;
    const s = await answered(lock);
    expect(answers(s)).toEqual([{ type: 'connection.answer', cid: base.cid, sdp: sdpWith(FP) }]);
    s.conn.close();
  });

  it('proves this one connection: its permit, its resource and both certificates', async () => {
    const lock = new Gate();
    const s = await answered(lock);
    expect(lock.asked).toEqual([
      {
        cid: base.cid,
        permit: base.permit,
        resource: s.deps.resource.ref.id,
        action: 'terminal.attach',
        hostFingerprint: parseSdpFingerprint(base.offer_sdp),
        browserFingerprint: FP,
      },
    ]);
    expect(answers(s)).toEqual([
      { type: 'connection.answer', cid: base.cid, sdp: sdpWith(FP), lock: 'shown' },
    ]);
    s.conn.close();
  });

  it('a candidate never overtakes the answer it belongs to', async () => {
    const lock = new Gate();
    let release: (v: string) => void = () => {};
    lock.show = () => new Promise((r) => (release = r));
    const s = await answered(lock);
    s.frame({ v: 1, t: 'ice', cid: base.cid, candidate: ice(1) });
    s.frame({ v: 1, t: 'ice', cid: base.cid, candidate: ice(2) });
    expect(s.sent.map((m) => m.type)).toEqual(['connection.open']);
    release('shown');
    await flush();
    s.frame({ v: 1, t: 'ice', cid: base.cid, candidate: ice(3) });
    expect(s.sent.map((m) => ('candidate' in m ? m.candidate : m.type))).toEqual([
      'connection.open',
      'connection.answer',
      ice(1),
      ice(2),
      ice(3),
    ]);
    s.conn.close();
  });

  it('nothing at all goes to a machine named with a key this browser does not hold it to', async () => {
    const lock = new Gate();
    lock.verdict = stopped('identity');
    const s = await connected(base, { lock });
    expect(lock.named).toEqual([{ pub: base.host_key, key_version: base.key_version }]);
    offer(s);
    await flush();
    expect(s.sent).toEqual([]);
    expect(s.posted.some((m) => m.t === 'offer')).toBe(false);
    expect(s.conn.snapshot).toMatchObject({ status: 'failed', lock: 'identity' });
    s.conn.close();
  });

  it('asks for no permit where it is stopped before that', async () => {
    const lock = new Gate();
    lock.before = stopped('unlock');
    const s = await connected(base, { lock });
    expect(s.creates).toEqual([]);
    expect(s.conn.snapshot).toMatchObject({ status: 'failed', lock: 'unlock' });
    s.conn.close();
  });

  it('sends no answer when the proof cannot be made', async () => {
    const lock = new Gate();
    lock.show = stopped('unlock');
    const s = await answered(lock);
    expect(answers(s)).toEqual([]);
    expect(s.conn.snapshot).toMatchObject({ status: 'failed', lock: 'unlock' });
    s.conn.close();
  });

  for (const type of ['connection.error', 'connection.closed'] as const) {
    const refuse = (s: Set) =>
      s.signal(
        base.cid,
        type === 'connection.error'
          ? { type: 'connection.error', cid: base.cid, code: 'rejected', lock: 'pass_required' }
          : { type: 'connection.closed', cid: base.cid, reason: 'revoked', lock: 'pass_required' },
      );

    it(`${type} with a code: asks the machine, tries once more, and then no more`, async () => {
      const lock = new Gate();
      const s = await answered(lock, { vectorOn: 0 });
      refuse(s);
      await flush();
      expect(lock.codes).toEqual(['pass_required']);
      expect(s.creates).toHaveLength(2);
      refuse(s);
      await flush();
      expect(s.creates).toHaveLength(2);
      expect(s.conn.snapshot).toMatchObject({ status: 'failed', lock: 'refused' });
      s.conn.close();
    });

    it(`${type} with a code: what the machine then says decides, not the code`, async () => {
      const lock = new Gate();
      lock.again = stopped('unlock');
      const s = await answered(lock, { vectorOn: 0 });
      refuse(s);
      await flush();
      expect(s.creates).toHaveLength(1);
      expect(s.conn.snapshot).toMatchObject({ status: 'failed', lock: 'unlock' });
      s.conn.close();
    });
  }

  it('the once more is there again after a connection that opened', async () => {
    const lock = new Gate();
    const s = await opened(lock);
    const refuse = () =>
      s.signal(base.cid, { type: 'connection.closed', cid: base.cid, reason: 'revoked', lock: 'pass_ended' });
    refuse();
    await flush();
    expect(s.creates).toHaveLength(2);
    offer(s);
    await flush();
    s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
    s.signal(base.cid, { type: 'connection.established', cid: base.cid });
    s.frame({ v: 1, t: 'state', cid: base.cid, s: 'open', path: 'direct' });
    await flush();
    refuse();
    await flush();
    expect(s.creates).toHaveLength(3);
    s.conn.close();
  });

  it('refusals without end do not have it reconnect without end', async () => {
    const lock = new Gate();
    lock.again = stopped('unlock');
    const s = await answered(lock, { vectorOn: 0 });
    for (let n = 0; n < 20; n++) {
      s.signal(base.cid, {
        type: 'connection.error',
        cid: base.cid,
        code: 'rejected',
        lock: 'pass_required',
      });
      await flush();
      // Put right at once, by what the machine says: a machine that refused is never that.
      if (lock.waits?.was === 'unlock') lock.waits.fn();
      await flush();
    }
    expect(s.creates).toHaveLength(7);
    expect(lock.codes).toHaveLength(6);
    expect(s.conn.snapshot).toMatchObject({ status: 'failed', lock: 'refused' });
    s.conn.close();
  });

  it('a pane that showed the resource shows nothing of it once it is locked, and comes back by itself', async () => {
    const lock = new Gate();
    const s = await opened(lock);
    lock.again = stopped('unlock');
    s.signal(base.cid, { type: 'connection.closed', cid: base.cid, reason: 'revoked', lock: 'pass_ended' });
    await flush();
    expect(s.blanks()).toBe(1);
    expect(s.conn.snapshot).toMatchObject({ status: 'failed', lock: 'unlock' });
    expect(lock.waits?.was).toBe('unlock');
    // As often as it takes: a touch is no reconnect of a connection that keeps dying.
    while (s.limiter.take(s.key));
    lock.waits?.fn();
    await flush();
    expect(s.reloads()).toBe(1);
    expect(s.conn.snapshot.lock).toBeUndefined();
    s.conn.close();
  });

  it('a pane that never showed it keeps its frame, and connects once it is put right', async () => {
    const lock = new Gate();
    lock.verdict = stopped('unlock');
    const s = await connected(base, { lock });
    expect(s.blanks()).toBe(0);
    lock.verdict = async () => {};
    lock.waits?.fn();
    await flush();
    expect(s.creates).toHaveLength(2);
    expect(s.conn.snapshot.lock).toBeUndefined();
    expect(lock.waits).toBeNull();
    s.conn.close();
  });

  it('a closed pane waits for nothing, and what was being asked for it goes nowhere', async () => {
    const lock = new Gate();
    lock.verdict = stopped('unlock');
    const s = await connected(base, { lock });
    s.conn.close();
    expect(lock.waits).toBeNull();

    const slow = new Gate();
    let release: (v: string) => void = () => {};
    slow.show = () => new Promise((r) => (release = r));
    const t = await answered(slow);
    t.conn.close();
    release('shown');
    await flush();
    expect(answers(t)).toEqual([]);
  });

  describe('once this browser has to unlock again', () => {
    const closes = (s: Set) => s.posted.filter((m) => m.t === 'close').length;
    const locked = { status: 'failed', lock: 'unlock' };

    it('an open pane is closed and emptied at once, and comes back after the unlock', async () => {
      const lock = new Gate();
      const s = await opened(lock);
      lock.shuts?.();
      expect(closes(s)).toBe(1);
      expect(s.blanks()).toBe(1);
      expect(s.conn.snapshot).toMatchObject(locked);
      await flush();
      expect(s.creates).toHaveLength(1);
      lock.waits?.fn();
      await flush();
      expect(s.reloads()).toBe(1);
      s.frame({ v: 1, t: 'ready', build: '0123456789ab' });
      await flush();
      expect(s.creates).toHaveLength(2);
      s.conn.close();
      expect(lock.shuts).toBeNull();
    });

    it('what was being shown to the machine is not sent', async () => {
      const lock = new Gate();
      let release: (v: string) => void = () => {};
      lock.show = () => new Promise((r) => (release = r));
      const s = await answered(lock);
      lock.shuts?.();
      release('shown');
      await flush();
      expect(answers(s)).toEqual([]);
      expect(s.conn.snapshot).toMatchObject(locked);
      s.conn.close();
    });

    it('a pane that was making its next connection comes back however soon the unlock is', async () => {
      const lock = new Gate();
      const s = await opened(lock);
      void s.conn.reconnect();
      while (s.posted.filter((m) => m.t === 'prepare').length < 2) await Promise.resolve();
      lock.shuts?.();
      lock.waits?.fn();
      await flush();
      expect(s.reloads()).toBe(1);
      expect(s.conn.snapshot.lock).toBeUndefined();
      s.conn.close();
    });

    it('a pane whose frame still loads asks before it connects', async () => {
      const lock = new Gate();
      const s = setup(base, { lock });
      void s.conn.start(document.createElement('div'));
      lock.before = stopped('unlock');
      lock.shuts?.();
      expect(s.conn.snapshot.lock).toBeUndefined();
      s.frame({ v: 1, t: 'ready', build: '0123456789ab' });
      await flush();
      expect(s.creates).toEqual([]);
      expect(s.conn.snapshot).toMatchObject(locked);
      s.conn.close();
    });

    it('a pane stopped for something else goes on saying so', async () => {
      const lock = new Gate();
      lock.verdict = stopped('identity');
      const s = await connected(base, { lock });
      lock.shuts?.();
      expect(s.conn.snapshot).toMatchObject({ status: 'failed', lock: 'identity' });
      s.conn.close();
    });
  });

  it('a page that knows nothing of Lock takes a code for the refusal it is', async () => {
    const s = await connected(base);
    s.signal(base.cid, { type: 'connection.error', cid: base.cid, code: 'rejected', lock: 'pass_required' });
    await flush();
    expect(s.creates).toHaveLength(1);
    expect(s.conn.snapshot.status).toBe('failed');
    expect(s.conn.snapshot.lock).toBeUndefined();
    s.conn.close();
  });

  it('names an app as an app', async () => {
    const lock = new Gate();
    const s = setup(base, { lock, kind: 'app' });
    void s.conn.start(document.createElement('div'));
    s.frame({ v: 1, t: 'ready', build: '0123456789ab' });
    await flush();
    offer(s);
    await flush();
    s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
    await flush();
    expect(lock.asked[0]).toMatchObject({ resource: s.deps.resource.ref.id, action: 'app.open' });
    expect(encodeBase64Url(lock.asked[0]?.browserFingerprint ?? new Uint8Array())).toBe(encodeBase64Url(FP));
    s.conn.close();
  });
});

describe('The connection for what a machine itself is asked, under Lock', () => {
  // Driven over the harness's own frame: under test is what the connection is given.
  const underLock = async (pinned: string) => {
    const lock = fakeLock();
    lock.answer('machine', async (_: string, named: HostKey | null) => {
      if (named !== null && named.pub !== pinned) throw new LockStop('identity');
      return null;
    });
    lock.answer('connection', async () => 'shown');
    const signaling = { onOpen: () => () => {}, onClose: () => () => {} };
    const ws = new Workspaces(
      CFG as unknown as DashboardConfig,
      {} as never,
      signaling as never,
      'u_1',
      undefined,
      { panes: false, lock },
    );
    const made = await ws.machineConnection(base.machine_id, terminal, () => true);
    const given = (made?.conn as unknown as { d: { lock?: ConnectionLock } }).d.lock;
    // What a stopped one waits by.
    expect(made?.lock).toBe(given);
    return connected(base, given === undefined ? {} : { lock: given });
  };

  // Planted: a control plane that names another key than the machine's.
  it('sends nothing to a machine named with another key than the one this browser knows', async () => {
    const s = await underLock('another');
    expect(s.sent).toEqual([]);
    expect(s.conn.snapshot).toMatchObject({ status: 'failed', lock: 'identity' });
    s.conn.close();
  });

  it("shows a locked machine this browser's proof", async () => {
    const s = await underLock(base.host_key);
    s.signal(base.cid, { type: 'connection.offer', cid: base.cid, sdp: base.offer_sdp, hp: base.proof });
    await flush();
    s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
    await flush();
    expect(s.sent.at(-1)).toMatchObject({ type: 'connection.answer', lock: 'shown' });
    s.conn.close();
  });
});
