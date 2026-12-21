// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import {
  decodeBase64Url,
  encodeBase64Url,
  encodeHostProof,
  parseSdpFingerprint,
  permitHash,
} from '@lem/runtime/lem-protocol.js';
import { describe, expect, it, vi } from 'vitest';
import type { SignalingOut } from '@/api/types';
import { deviceProofMessage } from '@/device/codec';
import { SIG } from '@/device/device';
import { Device } from '@/device/device';
import { MemoryDeviceStore } from '@/device/store';
import {
  ALTERED_TEXT,
  NO_KEY_TEXT,
  OUTDATED_TEXT,
  ResourceConnection,
  ROSTER_TEXT,
  UNLINKED_TEXT,
} from './connection';
import { branch, deviceVectors, fromHex, must, newBox, newPub, vectorTabKey } from '@/test-device';
import { TabDevice } from '@/tab/grant';
import {
  BUILD,
  base,
  connected,
  flush,
  FP,
  hostOffer,
  refusal,
  sdpWith,
  setup,
  terminal,
} from '@/test-connection';

type Answer = Extract<SignalingOut, { type: 'connection.answer' }>;
const answers = (s: { sent: SignalingOut[] }) =>
  s.sent.filter((m): m is Answer => m.type === 'connection.answer');

async function verifies(
  s: ReturnType<typeof setup>,
  a: Answer,
  over: { cid: string; res?: string; act?: 'terminal.attach' | 'app.open'; fpH?: Uint8Array },
): Promise<boolean> {
  const id = await s.device.identity();
  const m = deviceProofMessage({
    cpOrigin: base.cp_origin,
    cid: over.cid,
    machineId: base.machine_id,
    keyVersion: base.key_version,
    permitHash: await permitHash(base.permit),
    res: over.res ?? terminal.ref.id,
    act: over.act ?? 'terminal.attach',
    fpH: over.fpH ?? parseSdpFingerprint(base.offer_sdp),
    fpB: FP,
    dk: decodeBase64Url(a.dk),
    rosterSeq: a.rs,
    head: decodeBase64Url(a.rh),
  });
  return crypto.subtle.verify(SIG, id.keys.publicKey, decodeBase64Url(a.dp), m);
}

async function answered(s: ReturnType<typeof setup>, cid = base.cid) {
  s.signal(cid, {
    type: 'connection.offer',
    cid,
    sdp: base.offer_sdp,
    hp: base.proof,
    rs: base.roster_seq,
    rh: base.roster_head,
  });
  await flush();
  s.frame({ v: 1, t: 'answer', cid, sdp: sdpWith(FP) });
  await flush();
}

describe('ResourceConnection: this browser proves itself to the machine', () => {
  it('the answer carries dk, dp, rs and rh, and dp verifies over this connection with the stored key', async () => {
    const s = await connected(base);
    await answered(s);
    const [a] = answers(s);
    expect(a).toBeDefined();
    const id = await s.device.identity();
    expect(a).toMatchObject({
      type: 'connection.answer',
      cid: base.cid,
      dk: encodeBase64Url(id.dk),
      rs: 0,
      rh: encodeBase64Url(id.head),
    });
    expect(await verifies(s, must(a), { cid: base.cid })).toBe(true);
    // Not a proof for anything else: another resource, another action.
    expect(await verifies(s, must(a), { cid: base.cid, res: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9VX' })).toBe(false);
    expect(await verifies(s, must(a), { cid: base.cid, act: 'app.open' })).toBe(false);
  });

  it("an app's proof names app.open and the app", async () => {
    const s = await connected(base, { kind: 'app' });
    await answered(s);
    const [a] = answers(s);
    expect(
      await verifies(s, must(a), { cid: base.cid, res: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9VW', act: 'app.open' }),
    ).toBe(true);
  });

  it("a second connection's proof is its own: it verifies for its cid only", async () => {
    const s = await connected(base);
    await answered(s);
    s.signal(base.cid, { type: 'connection.closed', cid: base.cid, reason: 'peer' });
    await flush();
    expect(s.creates).toHaveLength(2);
    const cid2 = encodeBase64Url(new Uint8Array(16).fill(2));
    // The vector's offer proof is for its own cid: the second offer needs one of its own, so the
    // second proof is checked as made, by hand, before the frame would see it.
    const [first] = answers(s);
    expect(await verifies(s, must(first), { cid: cid2 })).toBe(false);
    const p2 = await s.device.prove({
      cpOrigin: base.cp_origin,
      cid: cid2,
      machineId: base.machine_id,
      keyVersion: base.key_version,
      permit: base.permit,
      res: terminal.ref.id,
      act: 'terminal.attach',
      fpH: parseSdpFingerprint(base.offer_sdp),
      fpB: FP,
    });
    const second: Answer = { type: 'connection.answer', cid: cid2, sdp: '', ...p2 };
    expect(second.dp).not.toBe(must(first).dp);
    expect(await verifies(s, second, { cid: cid2 })).toBe(true);
    expect(await verifies(s, second, { cid: base.cid })).toBe(false);
  });

  it("an ICE restart's answer carries a proof of its own, as valid as the first", async () => {
    const s = await connected(base);
    await answered(s);
    s.signal(base.cid, { type: 'connection.established', cid: base.cid });
    s.frame({ v: 1, t: 'state', cid: base.cid, s: 'open', path: 'direct' });
    await flush();
    s.signal(base.cid, { type: 'connection.disconnected', cid: base.cid });
    s.signal(base.cid, { type: 'connection.restarting', cid: base.cid, ice_servers: [] });
    s.signal(base.cid, {
      type: 'connection.offer',
      cid: base.cid,
      sdp: base.offer_sdp,
      hp: base.proof,
      rs: base.roster_seq,
      rh: base.roster_head,
    });
    await flush();
    expect(s.posted.filter((m) => m.t === 'restart')).toHaveLength(1);
    s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
    const [first, again] = answers(s);
    expect(again).toBeDefined();
    expect(must(again).dp, 'signed again').not.toBe(must(first).dp);
    expect(await verifies(s, must(again), { cid: base.cid })).toBe(true);
    expect(s.creates).toHaveLength(1);
  });

  it('no answer without the proof having been made after the offer checked out', async () => {
    const s = await connected(base);
    s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
    await flush();
    expect(answers(s)).toHaveLength(0);
  });
});

describe('ResourceConnection: the machine key is the one this browser pinned', () => {
  async function attackerOffer(): Promise<{ pub: string; sdp: string; hp: string }> {
    const k = (await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify'])) as CryptoKeyPair;
    const pub = new Uint8Array(await crypto.subtle.exportKey('raw', k.publicKey));
    const msg = encodeHostProof({
      cpOrigin: base.cp_origin,
      cid: base.cid,
      machineId: base.machine_id,
      keyVersion: base.key_version,
      permitHash: await permitHash(base.permit),
      hostFingerprint: parseSdpFingerprint(base.offer_sdp),
      rosterSeq: base.roster_seq,
      rosterHead: decodeBase64Url(base.roster_head),
    });
    const hp = new Uint8Array(await crypto.subtle.sign('Ed25519', k.privateKey, msg));
    return { pub: encodeBase64Url(pub), sdp: base.offer_sdp, hp: encodeBase64Url(hp) };
  }

  it('an offer signed by a key the CP put in is refused, even when the create response names that key', async () => {
    const evil = await attackerOffer();
    const s = await connected(base, { hostKey: { pub: evil.pub, key_version: base.key_version } });
    s.signal(base.cid, {
      type: 'connection.offer',
      cid: base.cid,
      sdp: evil.sdp,
      hp: evil.hp,
      rs: base.roster_seq,
      rh: base.roster_head,
    });
    await flush();
    expect(s.conn.snapshot.status).toBe('identity_failed');
    expect(
      s.posted.some((m) => m.t === 'offer'),
      'the frame saw the offer',
    ).toBe(false);
    s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
    await flush();
    expect(answers(s), 'an answer or a proof was sent').toHaveLength(0);
    expect(s.sent).toContainEqual({
      type: 'connection.client_error',
      cid: base.cid,
      code: 'host_identity_check_failed',
    });
  });

  it('no pin: no permit is asked for, and the pane says to link the machine', async () => {
    const s = await connected(base, { pinned: false });
    expect(s.creates).toHaveLength(0);
    expect(s.posted.some((m) => m.t === 'prepare')).toBe(false);
    expect(s.conn.snapshot).toMatchObject({ status: 'unlinked', detail: UNLINKED_TEXT });
    const left = s.limiter.left(s.key);
    await s.conn.reconnect();
    await flush();
    expect(s.creates).toHaveLength(0);
    expect(s.limiter.left(s.key), 'a reconnect was spent on nothing').toBe(left);
    // Linked since: it connects, against the new pin.
    await s.device.setPin(base.machine_id, {
      pub: base.host_key,
      key_version: base.key_version,
      hostname: 'box',
    });
    s.conn.linked();
    await flush();
    expect(s.creates).toHaveLength(1);
    await answered(s);
    expect(answers(s)).toHaveLength(1);
  });

  it('an engine too old to carry the proof: said so, in fixed words', async () => {
    const s = setup(base);
    s.refuseCreate.push(refusal(409, 'engine_outdated'));
    void s.conn.start(document.createElement('div'));
    s.frame({ v: 1, t: 'ready', build: BUILD });
    await flush();
    expect(s.conn.snapshot).toMatchObject({ status: 'failed', detail: OUTDATED_TEXT });
  });
});

describe("ResourceConnection: a resource's own tab has no key of this browser", () => {
  it('fails closed before any permit request', async () => {
    vi.useFakeTimers();
    try {
      const s = setup(base);
      const deps = { ...s.deps, device: undefined };
      s.conn.close();
      const conn = new ResourceConnection(deps);
      void conn.start(document.createElement('div'));
      s.frame({ v: 1, t: 'ready', build: BUILD });
      await flush();
      expect(s.creates).toHaveLength(0);
      expect(conn.snapshot).toMatchObject({ status: 'failed', detail: NO_KEY_TEXT.tab });
      await conn.reconnect();
      await flush();
      expect(s.creates).toHaveLength(0);
      conn.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ResourceConnection: a resource's own tab with the browser's grant", () => {
  const r = deviceVectors.roster;
  async function tabConn(entries: string[] = [r.entry_json]) {
    const s = setup(base);
    s.conn.close();
    const k = await vectorTabKey();
    const g = deviceVectors.delegation;
    const device = new TabDevice(
      k.key,
      k.jwk,
      encodeBase64Url(fromHex(g.o_hex)),
      {
        sig: fromHex(g.sig_hex),
        notAfterMs: 0,
        dk: fromHex(g.dk_hex),
        seq: 0,
        head: fromHex(g.roster_head_hex),
        machinePub: base.host_key,
        keyVersion: base.key_version,
        entries,
      },
      g.t_origin,
    );
    const conn = new ResourceConnection({ ...s.deps, device });
    void conn.start(document.createElement('div'));
    s.frame({ v: 1, t: 'ready', build: BUILD });
    await flush();
    return { ...s, conn, tabPub: k.pub };
  }
  const tabSigned = async (pub: CryptoKey, a: Answer) =>
    crypto.subtle.verify(
      SIG,
      pub,
      decodeBase64Url(a.dp),
      deviceProofMessage({
        cpOrigin: base.cp_origin,
        cid: a.cid,
        machineId: base.machine_id,
        keyVersion: base.key_version,
        permitHash: await permitHash(base.permit),
        res: terminal.ref.id,
        act: 'terminal.attach',
        fpH: parseSdpFingerprint(base.offer_sdp),
        fpB: FP,
        dk: decodeBase64Url(a.dk),
        rosterSeq: a.rs,
        head: decodeBase64Url(a.rh),
      }),
    );

  it('answers with dk, dp, rs, rh and dg; dp is by the tab key; a restart proves again with dg', async () => {
    const s = await tabConn();
    expect(s.creates).toHaveLength(1);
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
    await flush();
    const [a] = answers(s);
    expect(a).toMatchObject({
      dk: encodeBase64Url(fromHex(deviceVectors.delegation.dk_hex)),
      rs: 0,
      rh: encodeBase64Url(fromHex(deviceVectors.delegation.roster_head_hex)),
      dg: deviceVectors.delegation.dg,
    });
    expect(a).not.toHaveProperty('rc');
    expect(await tabSigned(s.tabPub, must(a))).toBe(true);
    s.signal(base.cid, { type: 'connection.established', cid: base.cid });
    s.frame({ v: 1, t: 'state', cid: base.cid, s: 'open', path: 'direct' });
    await flush();
    s.signal(base.cid, { type: 'connection.disconnected', cid: base.cid });
    s.signal(base.cid, { type: 'connection.restarting', cid: base.cid, ice_servers: [] });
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
    await flush();
    const [, again] = answers(s);
    expect(again).toMatchObject({ dg: deviceVectors.delegation.dg });
    expect(must(again).dp).not.toBe(must(a).dp);
    expect(await tabSigned(s.tabPub, must(again))).toBe(true);
    s.conn.close();
  });

  it('brings a machine behind its roster the entries it lacks', async () => {
    const s = await tabConn([r.entry_json, r.add.entry_json]);
    s.signal(base.cid, {
      type: 'connection.offer',
      cid: base.cid,
      ...(await hostOffer(base, { rc: [r.entry_json] })),
    });
    await flush();
    s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
    await flush();
    const [a] = answers(s);
    expect(must(a).rc).toEqual([r.add.entry_json]);
    s.conn.close();
  });

  it('checks the offer against the machine the browser pinned when it signed', async () => {
    const s = setup(base);
    s.conn.close();
    const device = {
      pin: async () => ({
        pub: encodeBase64Url(new Uint8Array(32).fill(7)),
        key_version: base.key_version,
        hostname: '',
      }),
      prove: vi.fn(),
    };
    const conn = new ResourceConnection({ ...s.deps, device });
    void conn.start(document.createElement('div'));
    s.frame({ v: 1, t: 'ready', build: BUILD });
    await flush();
    s.signal(base.cid, {
      type: 'connection.offer',
      cid: base.cid,
      sdp: base.offer_sdp,
      hp: base.proof,
      rs: base.roster_seq,
      rh: base.roster_head,
    });
    await flush();
    expect(conn.snapshot.status).toBe('identity_failed');
    expect(device.prove).not.toHaveBeenCalled();
    conn.close();
  });
});

describe("ResourceConnection: the machine's roster on the offer", () => {
  // signed: the chain the machine signed the head of, when the relay swapped in another.
  async function offered(
    rc: (s: ReturnType<typeof setup>) => Promise<string[]>,
    signed?: (s: ReturnType<typeof setup>) => Promise<string[]>,
  ) {
    const s = await connected(base);
    await s.device.identity();
    const chain = await rc(s);
    const genuine = await hostOffer(base, { rc: signed === undefined ? chain : await signed(s) });
    s.signal(base.cid, { type: 'connection.offer', cid: base.cid, ...genuine, rc: chain });
    // Judging the machine's roster is crypto work of its own length: the offer reaches the frame,
    // or the attempt ends, before the frame answers.
    await vi.waitFor(() => {
      const st = s.conn.snapshot.status;
      if (!s.posted.some((m) => m.t === 'offer') && st !== 'failed' && st !== 'identity_failed')
        throw new Error('not yet');
    });
    s.frame({ v: 1, t: 'answer', cid: base.cid, sdp: sdpWith(FP) });
    await flush();
    return s;
  }
  const stored = (s: ReturnType<typeof setup>) => must(s.store.ids.get('u_1')).entries;

  it('the same roster: the answer carries no rc', async () => {
    const s = await offered(async (x) => (await x.device.identity()).entries);
    const [a] = answers(s);
    expect(a).toBeDefined();
    expect(a).not.toHaveProperty('rc');
    expect(must(a).rs).toBe(0);
  });

  it('the machine is ahead: this browser takes the longer roster and proves under its head', async () => {
    let longer: string[] = [];
    const s = await offered(async (x) => {
      longer = (await branch(x.store).addBrowser(await newPub(), await newBox())).entries;
      return longer;
    });
    expect(stored(s)).toEqual(longer);
    const [a] = answers(s);
    const id = await s.device.identity();
    expect(a).toMatchObject({ rs: 1, rh: encodeBase64Url(id.head) });
    expect(a).not.toHaveProperty('rc');
    expect(await verifies(s, must(a), { cid: base.cid })).toBe(true);
  });

  it('the machine is behind: the answer carries exactly the entries it lacks', async () => {
    let first: string[] = [];
    const s = await offered(async (x) => {
      first = (await x.device.identity()).entries;
      await x.device.addBrowser(await newPub(), await newBox());
      await x.device.addBrowser(await newPub(), await newBox());
      return first;
    });
    const [a] = answers(s);
    expect(must(a).rc).toEqual(stored(s).slice(1));
    expect(must(a).rc).toHaveLength(2);
    expect(must(a).rs).toBe(2);
  });

  it('the relay swapped rc for another validly signed chain: refused as a changed message, no roster alarm, nothing stored', async () => {
    let before: string[] = [];
    const s = await offered(
      // A longer chain of this very roster, every entry signed by a member, in place of the one the
      // machine signed for, which is this browser's own.
      async (x) => {
        const other = (await branch(x.store).addBrowser(await newPub(), await newBox())).entries;
        before = [...stored(x)];
        return other;
      },
      async (x) => (await x.device.identity()).entries,
    );
    expect(answers(s)).toHaveLength(0);
    expect(s.conn.snapshot).toMatchObject({ status: 'failed', detail: ALTERED_TEXT });
    expect(Object.values(ROSTER_TEXT)).not.toContain(s.conn.snapshot.detail);
    expect(stored(s)).toEqual(before);
    expect(
      s.posted.some((m) => m.t === 'offer'),
      'the frame saw the offer',
    ).toBe(false);
  });

  it("the relay swapped rc for another account's chain: the same, not 'a different set of browsers'", async () => {
    const s = await offered(
      async () =>
        (await new Device('u_1', new MemoryDeviceStore(), { suffix: 'u.lem.test', locks: null }).identity())
          .entries,
      async (x) => (await x.device.identity()).entries,
    );
    expect(answers(s)).toHaveLength(0);
    expect(s.conn.snapshot).toMatchObject({ status: 'failed', detail: ALTERED_TEXT });
  });

  it('the relay dropped the last entry of a longer chain the machine signed: refused as a changed message', async () => {
    let longer: string[] = [];
    const s = await offered(
      async (x) => {
        longer = (await branch(x.store).addBrowser(await newPub(), await newBox())).entries;
        return longer.slice(0, -1);
      },
      async () => longer,
    );
    expect(answers(s)).toHaveLength(0);
    expect(s.conn.snapshot).toMatchObject({ status: 'failed', detail: ALTERED_TEXT });
  });

  const refusedCases: [string, (s: ReturnType<typeof setup>) => Promise<string[]>, string][] = [
    [
      'a fork',
      async (x) => {
        // Both grow from this browser's first entry, each by another browser.
        const other = branch(x.store);
        await x.device.addBrowser(await newPub(), await newBox());
        return (await other.addBrowser(await newPub(), await newBox())).entries;
      },
      ROSTER_TEXT.fork,
    ],
    [
      'another root',
      async () =>
        (await new Device('u_1', new MemoryDeviceStore(), { suffix: 'u.lem.test', locks: null }).identity())
          .entries,
      ROSTER_TEXT.foreign,
    ],
    [
      'an entry that does not verify',
      async (x) => {
        const e = (await branch(x.store).addBrowser(await newPub(), await newBox())).entries;
        return [must(e[0]), must(e[1]).replace('"epoch":0', '"epoch":1')];
      },
      ROSTER_TEXT.foreign,
    ],
  ];
  for (const [what, rc, text] of refusedCases) {
    it(`${what}: no answer, said so, and the stored roster is unchanged`, async () => {
      let before: string[] = [];
      const s = await offered(async (x) => {
        const chain = await rc(x);
        before = [...stored(x)];
        return chain;
      });
      expect(answers(s)).toHaveLength(0);
      expect(s.conn.snapshot).toMatchObject({ status: 'failed', detail: text });
      expect(stored(s)).toEqual(before);
    });
  }
});

describe('ResourceConnection: what only a view takes from its frame', () => {
  it('a view_size and a stream_end on a connection that is not a view change nothing', async () => {
    const s = await connected(base);
    await answered(s);
    s.signal(base.cid, { type: 'connection.established', cid: base.cid });
    s.frame({ v: 1, t: 'state', cid: base.cid, s: 'open', path: 'direct' });
    await flush();
    const before = { ...s.conn.snapshot };
    s.frame({ v: 1, t: 'view_size', cid: base.cid, cols: 132, rows: 50 });
    s.frame({ v: 1, t: 'stream_end', cid: base.cid, reason: 'refused' });
    await flush();
    expect(s.conn.snapshot.viewSize).toBeUndefined();
    expect(s.conn.snapshot.viewEnd).toBeUndefined();
    expect(s.conn.snapshot.status).toBe(before.status);
    expect(s.conn.snapshot.status).toBe('open');
  });
});
