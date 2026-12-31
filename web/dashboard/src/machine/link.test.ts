// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import {
  decodeBase64Url,
  encodeBase64Url,
  encodeStr16,
  humanFingerprint,
  shortCode,
} from '@lem/runtime/lem-protocol.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProblemError } from '@/api/client';
import type { LinkHello, MachineSummary } from '@/api/types';
import { LockStop, STOP_TEXT } from '@/lock/keeper';
import { setFlag } from '@/lock/store';
import {
  fakeLock,
  FakeAuthenticator,
  FakeControlPlane,
  LockedMachine,
  lockPage,
  memoryStorage,
  MemoryLockStore,
  type FakeLock,
} from '@/test-lock';
import { fromHex, machineReadsEnrolReply, must, sealedVectors, toHex, type LinkWay } from '@/test-machine';
import { ascii, concat, sha256 } from './codec';
import {
  aliasOf,
  ANSWER_MS,
  buildReply,
  checkHello,
  enrolCommand,
  EnrolFlow,
  ENROL_TEXT,
  LINK_MS,
  linkKeys,
  linkToken,
  parseMachineKeys,
  POLL_MS,
  replyPlaintext,
  seal,
  STARTING_MS,
  type EnrolApi,
  type EnrolLock,
  type EnrolState,
  type LinkEnrol,
} from './link';

const L = sealedVectors.link;
const rid = fromHex(L.rid_hex);
const secret = fromHex(L.secret_hex);
const keys = fromHex(L.keys_hex);
const enrol = JSON.parse(L.enrol) as LinkEnrol;
const b64 = (h: string) => encodeBase64Url(fromHex(h));

const helloOf = (w: LinkWay): LinkHello => ({
  kind: 'machine',
  keys: b64(L.keys_hex),
  mac: b64(w.hello_mac_hex),
  sealed: b64(w.hello_sealed_hex),
});

async function imported(w: LinkWay): Promise<{ mac: CryptoKey; enc: CryptoKey }> {
  return {
    mac: await crypto.subtle.importKey(
      'raw',
      fromHex(w.k_mac_hex),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign', 'verify'],
    ),
    enc: await crypto.subtle.importKey('raw', fromHex(w.k_enc_hex), 'AES-GCM', false, ['encrypt', 'decrypt']),
  };
}

// Each way in: the line's token (made here) and a link the machine showed.
for (const [way, shown] of [
  ['line', false],
  ['shown', true],
] as const) {
  const W = L[way];
  describe(`adding a machine, the ${way} (protocol/sealed-v1-vectors.json, link)`, () => {
    it('the keys made from the secret are the vector keys, and not the other way in', async () => {
      const k = await linkKeys(rid, secret, shown);
      const raw = await imported(W);
      const msg = ascii('any message');
      const sig = await crypto.subtle.sign('HMAC', raw.mac, msg);
      expect(await crypto.subtle.verify('HMAC', k.mac, sig, msg)).toBe(true);
      const other = await linkKeys(rid, secret, !shown);
      expect(await crypto.subtle.verify('HMAC', other.mac, sig, msg)).toBe(false);
    });

    it("the machine's hello checks out and says it is not enrolled", async () => {
      const ok = await checkHello(await linkKeys(rid, secret, shown), rid, helloOf(W));
      expect(ok?.hostname).toBe(L.hostname);
      expect(ok?.machine).toEqual({ pub: keys.slice(0, 32), machineId: '', keyVersion: 0 });
      expect(await checkHello(await linkKeys(rid, secret, !shown), rid, helloOf(W))).toBeNull();
    });

    for (const r of W.refused.filter((x) => x.side === 'hello')) {
      it(`refused hello ${r.id}`, async () => {
        const h: LinkHello = {
          kind: 'machine',
          keys: b64(r.keys_hex),
          mac: b64(r.mac_hex),
          sealed: b64(r.sealed_hex),
        };
        expect(await checkHello(await linkKeys(rid, secret, shown), rid, h)).toBeNull();
      });
    }

    it('the reply names this browser and the enrollment, byte for byte, and the machine reads it', async () => {
      expect(replyPlaintext(L.name, enrol)).toBe(W.reply_plaintext);
      const reply = await buildReply(
        await linkKeys(rid, secret, shown),
        rid,
        keys,
        L.name,
        enrol,
        fromHex(W.reply_nonce_hex),
      );
      expect(toHex(reply.sealed)).toBe(W.reply_sealed_hex);
      expect(toHex(reply.mac)).toBe(W.reply_mac_hex);
      expect(await machineReadsEnrolReply(await imported(W), rid, keys, reply)).toEqual({
        name: L.name,
        enrol,
      });
    });

    // What the engine refuses, the test's machine refuses too: the specs that read replies with it
    // read them as the engine does.
    for (const r of W.refused.filter((x) => x.side === 'reply')) {
      it(`refused reply ${r.id}`, async () => {
        const read = await machineReadsEnrolReply(await imported(W), rid, fromHex(r.keys_hex), {
          mac: fromHex(r.mac_hex),
          sealed: fromHex(r.sealed_hex),
        });
        expect(read).toBeNull();
      });
    }
  });
}

describe('the link and the token', () => {
  it('the token and the shown link carry rid and the secret', () => {
    expect(linkToken(rid, secret)).toBe(L.token);
    expect(L.shown.link).toBe(`https://app.lem.test/add#k=${encodeBase64Url(concat([rid, secret]))}`);
  });

  it('an id without a key version, or a key version without an id, is no machine', () => {
    const pub = keys.slice(0, 32);
    expect(parseMachineKeys(concat([pub, Uint8Array.of(0, 0), Uint8Array.of(0, 0, 0, 1)]))).toBeNull();
    expect(parseMachineKeys(concat([pub, encodeStr16('m_1'), Uint8Array.of(0, 0, 0, 0)]))).toBeNull();
    expect(parseMachineKeys(concat([pub, encodeStr16('m_1'), Uint8Array.of(0, 0, 0, 1)]))?.machineId).toBe(
      'm_1',
    );
  });

  it('the install line, as the page has it', () => {
    expect(enrolCommand('curl -fsSL https://x/install.sh | sh -s -- --cp https://cp', 'lem1_t')).toBe(
      'curl -fsSL https://x/install.sh | sh -s -- --cp https://cp lem1_t',
    );
    // Never an argument, where the machine's process list would show it.
    expect(enrolCommand(null, 'lem1_t')).toBe('LEM_TOKEN=lem1_t lem enroll');
  });

  it("the machine's name, as a label takes it", () => {
    expect(aliasOf('build#box\u202e')).toBe('buildbox');
    expect(aliasOf('build\u3164box\ufe0f')).toBe('buildbox');
    expect(aliasOf('#')).toBe('machine');
    expect(new TextEncoder().encode(aliasOf('é'.repeat(40))).length).toBeLessThanOrEqual(64);
  });
});

describe('EnrolFlow', () => {
  const owner = { user: 'u_1', tenant: 't_1' };
  // An id of the control plane's shape.
  const NEW = 'm_01JZ0000000000000000000000';
  const listedAs = (machine_id: string, over: Partial<MachineSummary> = {}): MachineSummary => ({
    machine_id,
    alias: L.hostname,
    status: 'active',
    online: true,
    key_version: 1,
    ...over,
  });

  // The machine's hello under the token's keys, over keys and a name of the test's.
  async function tokenHello(k: Uint8Array, hostname = L.hostname): Promise<LinkHello> {
    const lk = await linkKeys(rid, secret);
    const sealed = await seal(lk, 'responder', rid, new TextEncoder().encode(JSON.stringify({ hostname })));
    const mac = new Uint8Array(
      await crypto.subtle.sign(
        'HMAC',
        lk.mac,
        concat([ascii('lem-link-v1 responder'), rid, encodeStr16('machine'), k, await sha256(sealed)]),
      ),
    );
    return {
      kind: 'machine',
      keys: encodeBase64Url(k),
      mac: encodeBase64Url(mac),
      sealed: encodeBase64Url(sealed),
    };
  }

  function harness(
    hello: LinkHello | null,
    opts: {
      claim?: ProblemError;
      claimed?: { machine_id: string; key_version: number };
      open?: ProblemError;
      reply?: Error;
      lock?: EnrolLock;
      machines?: MachineSummary[];
      joins?: () => MachineSummary[];
      shown?: () => Promise<void>;
    } = {},
  ) {
    const calls: string[] = [];
    const replies: { mac: string; sealed: string }[] = [];
    const claims: { rid: string; tenant: string; alias: string }[] = [];
    const opened: string[] = [];
    const api: EnrolApi = {
      machines: async () => {
        const added = calls.includes('reply') ? (opts.joins?.() ?? [listedAs(NEW)]) : null;
        if (opts.machines === undefined && added === null) throw new Error('offline');
        return { machines: [...(opts.machines ?? []), ...(added ?? [])] };
      },
      openLink: async (r) => {
        calls.push('open');
        if (opts.open !== undefined) throw opts.open;
        opened.push(r);
      },
      linkHello: async () => {
        calls.push('hello');
        return hello;
      },
      claimLink: async (r, tenant, alias) => {
        calls.push('claim');
        if (opts.claim !== undefined) throw opts.claim;
        claims.push({ rid: r, tenant, alias });
        return { machine_id: NEW, key_version: 1, ...opts.claimed, alias };
      },
      replyLink: async (_r, mac, sealed) => {
        calls.push('reply');
        if (opts.reply !== undefined) throw opts.reply;
        replies.push({ mac, sealed });
      },
    };
    const draws = [rid, secret];
    const lock = opts.lock ?? fakeLock();
    const flow = new EnrolFlow(
      api,
      L.name,
      owner,
      lock,
      () => draws.shift() ?? new Uint8Array(16),
      opts.shown ?? (() => Promise.resolve()),
    );
    const settled = (...s: string[]) =>
      vi.waitFor(() => expect(s).toContain(flow.snapshot.s), { timeout: 5000 });
    return { flow, calls, replies, claims, opened, settled };
  }

  const problem = (status: number, code: 'not_found' | 'conflict' | 'reauth_required') =>
    new ProblemError({ type: 'about:blank', title: code, status, code });

  it('an install line: it carries the token, and the machine that runs it is claimed and answered at the press', async () => {
    const h = harness(await tokenHello(keys));
    const shown: string[] = [];
    h.flow.subscribe(() => {
      const v = h.flow.snapshot;
      if (v.s === 'waiting') shown.push(v.command);
    });
    await h.flow.start('curl -fsSL https://lem.gg/install.sh | sh');
    await h.settled('confirm');
    expect(h.calls).toEqual(['open', 'hello']);
    await h.flow.add();
    await h.settled('added');
    expect(shown).toEqual([`curl -fsSL https://lem.gg/install.sh | sh -s -- ${L.token}`]);
    expect(h.opened).toEqual([encodeBase64Url(rid)]);
    expect(h.flow.snapshot).toEqual({
      s: 'added',
      hostname: L.hostname,
      name: L.hostname,
      machineId: NEW,
      up: 'online',
    });
    expect(h.calls).toEqual(['open', 'hello', 'claim', 'reply']);
    expect(h.claims).toEqual([{ rid: encodeBase64Url(rid), tenant: 't_1', alias: L.hostname }]);
    const reply = must(h.replies[0]);
    const read = await machineReadsEnrolReply(await linkKeys(rid, secret), rid, keys, {
      mac: decodeBase64Url(reply.mac),
      sealed: decodeBase64Url(reply.sealed),
    });
    expect(read).toEqual({
      name: L.name,
      enrol: { machine_id: NEW, key_version: 1, owner: 'u_1', tenant: 't_1' },
    });
  });

  const enrolled = concat([keys.slice(0, 32), encodeStr16('m_1'), Uint8Array.of(0, 0, 0, 1)]);
  const refusedHellos: [string, () => Promise<LinkHello>][] = [
    ['an enrolled machine', () => tokenHello(enrolled)],
    [
      'a wrong MAC',
      async () => {
        const h = await tokenHello(keys);
        const m = decodeBase64Url(h.mac);
        m[0] = must(m[0]) ^ 1;
        return { ...h, mac: encodeBase64Url(m) };
      },
    ],
    ['a hello under the shown keys', async () => helloOf(L.shown)],
    ['a hostname with a right-to-left override', () => tokenHello(keys, 'evil\u202excod.exe')],
  ];
  for (const [what, make] of refusedHellos) {
    it(`an install line answered by ${what}: nothing claimed or sent`, async () => {
      const h = harness(await make());
      await h.flow.start(null);
      await h.settled('bad');
      expect(h.calls).toEqual(['open', 'hello']);
    });
  }

  it('an install line needs a recent sign-in: said so, nothing polled', async () => {
    const h = harness(null, { open: problem(401, 'reauth_required') });
    await h.flow.start(null);
    expect(h.flow.snapshot).toEqual({ s: 'reauth' });
    expect(h.calls).toEqual(['open']);
  });

  it('a shown link: the machine is named, and nothing is claimed until the person adds it', async () => {
    const h = harness(helloOf(L.shown));
    await h.flow.open(rid, secret);
    await h.settled('confirm');
    expect(h.flow.snapshot).toEqual({
      s: 'confirm',
      hostname: L.hostname,
      code: await shortCode(keys.slice(0, 32)),
    });
    expect(h.calls).toEqual(['hello']);
    await h.flow.add();
    await h.settled('added');
    expect(h.calls).toEqual(['hello', 'claim', 'reply']);
    const reply = must(h.replies[0]);
    const read = await machineReadsEnrolReply(await linkKeys(rid, secret, true), rid, keys, {
      mac: decodeBase64Url(reply.mac),
      sealed: decodeBase64Url(reply.sealed),
    });
    expect(read?.enrol).toEqual({ machine_id: NEW, key_version: 1, owner: 'u_1', tenant: 't_1' });
  });

  it('a shown link whose hello was made under a token: refused, nothing claimed', async () => {
    const h = harness(await tokenHello(keys));
    await h.flow.open(rid, secret);
    await h.settled('bad');
    expect(h.calls).toEqual(['hello']);
  });

  // The control plane picks the id and key version; a version a new machine cannot have, or an id
  // of no id shape, is not sent on.
  for (const [what, claimed] of [
    ['key version 2', { machine_id: NEW, key_version: 2 }],
    ['key version 0', { machine_id: NEW, key_version: 0 }],
    ['an id of no id shape', { machine_id: 'm_new', key_version: 1 }],
  ] as const) {
    it(`a claim that names ${what}: bad, nothing sent`, async () => {
      const h = harness(helloOf(L.shown), { claimed });
      await h.flow.open(rid, secret);
      await h.settled('confirm');
      await h.flow.add();
      await h.settled('bad', 'added', 'failed');
      expect(h.flow.snapshot).toEqual({ s: 'bad' });
      expect(h.replies).toHaveLength(0);
      expect(h.calls).toEqual(['hello', 'claim']);
    });
  }

  // What a machine made of the reply.
  const readReply = async (r: { mac: string; sealed: string }) =>
    (
      await machineReadsEnrolReply(await linkKeys(rid, secret, true), rid, keys, {
        mac: decodeBase64Url(r.mac),
        sealed: decodeBase64Url(r.sealed),
      })
    )?.enrol;
  const LOCK = { id: new Uint8Array(32).fill(7), head: new Uint8Array(32).fill(9) };
  const NAMED = { lock_id: encodeBase64Url(LOCK.id), head: encodeBase64Url(LOCK.head) };
  const asked = async (opts: Parameters<typeof harness>[1]) => {
    const h = harness(helloOf(L.shown), opts);
    await h.flow.open(rid, secret);
    await h.settled('confirm');
    return h;
  };
  const what = (l: FakeLock) => l.calls.map((c) => c.what);

  it('under Lock the machine is told the lock, and its key is kept before it is told', async () => {
    const lock = fakeLock();
    lock.forNew = () => LOCK;
    const h = await asked({ lock });
    lock.answer('added', async () => void h.calls.push('added'));
    await h.flow.add();
    await h.settled('added');
    expect(h.calls).toEqual(['hello', 'claim', 'added', 'reply']);
    expect(lock.calls.at(-1)?.args).toEqual([NEW, keys.slice(0, 32), 1]);
    expect((await readReply(must(h.replies[0])))?.lock).toEqual(NAMED);
  });

  it('a claim that names a machine this browser knows by another key: bad, nothing sent or forgotten', async () => {
    const lock = fakeLock();
    lock.forNew = () => LOCK;
    lock.answer('added', async () => {
      throw new LockStop('identity');
    });
    const h = await asked({ lock });
    await h.flow.add();
    await h.settled('bad', 'added');
    expect(h.flow.snapshot).toEqual({ s: 'bad' });
    expect(h.replies).toHaveLength(0);
    expect(what(lock)).not.toContain('forget');
  });

  it('a machine that could not be kept for another reason: said as it is, nothing sent', async () => {
    const lock = fakeLock();
    lock.answer('added', async () => {
      throw new LockStop('storage');
    });
    const h = await asked({ lock });
    await h.flow.add();
    expect(h.flow.snapshot).toEqual({ s: 'failed', text: STOP_TEXT.storage });
    expect(h.replies).toHaveLength(0);
  });

  it('a lock this browser has not made sure of: nothing is claimed until it is unlocked, then it is named', async () => {
    const lock = fakeLock();
    lock.forNew = () => {
      throw new LockStop('unlock');
    };
    const h = await asked({ lock });
    await h.flow.add();
    expect(h.flow.snapshot.s).toBe('unlock');
    expect(h.calls).toEqual(['hello']);
    lock.forNew = () => LOCK;
    await h.flow.resume();
    expect(h.flow.snapshot.s).toBe('added');
    expect((await readReply(must(h.replies[0])))?.lock).toEqual(NAMED);
  });

  describe('a browser that knows no lock', () => {
    const clock = () => 1_800_000_000;
    const listed = (online: boolean, status = 'active') =>
      [{ machine_id: 'mch_1', online, status }] as unknown as MachineSummary[];

    const away = listedAs('mch_1', { online: false, last_seen: 1_000 });
    const added = listedAs('mch_1', { online: false });
    const there = listedAs('mch_2');

    // A machine with Lock on, and a browser that has never been here.
    async function fresh(online = true, list = listed(online)) {
      vi.stubGlobal('localStorage', memoryStorage());
      const m = await LockedMachine.make('mch_1');
      const cp = new FakeControlPlane([m], clock);
      const phone = new FakeAuthenticator();
      await lockPage(cp, { store: new MemoryLockStore(), clock }).turnOn(
        phone,
        'Lem',
        listed(true),
        (again) => again(),
      );
      expect(m.state).toBe('on');
      vi.stubGlobal('localStorage', memoryStorage());
      const lock = lockPage(cp, { store: new MemoryLockStore(), clock });
      const h = await asked({ lock, machines: list });
      return { ...h, cp, m, phone, page: lock };
    }

    // A machine with Lock on beside one without, and a browser that has never been here.
    async function beside() {
      vi.stubGlobal('localStorage', memoryStorage());
      const [m, off] = [await LockedMachine.make('mch_1'), await LockedMachine.make('mch_2')];
      const cp = new FakeControlPlane([m, off], clock);
      await lockPage(cp, { store: new MemoryLockStore(), clock }).turnOn(
        new FakeAuthenticator(),
        'Lem',
        listed(true),
        (again) => again(),
      );
      expect([m.state, off.state]).toEqual(['on', 'off']);
      vi.stubGlobal('localStorage', memoryStorage());
      return { cp, m };
    }
    const both = (online: boolean) => [...listed(online), { ...must(listed(true)[0]), machine_id: 'mch_2' }];

    // What mch_2 says: it has no lock.
    function saysNone() {
      const off = { stands: 'unlocked', off: true } as never;
      const lock = fakeLock({ offered: true, machines: new Map([['mch_2', off]]) });
      lock.answer('look', async () => 'none');
      return lock;
    }

    async function waited(flow: EnrolFlow) {
      vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
      try {
        const pressed = flow.add();
        await vi.advanceTimersByTimeAsync(STARTING_MS * 2);
        await pressed;
      } finally {
        vi.useRealTimers();
      }
    }

    it('finds the one the machines have, and the new machine joins it', async () => {
      const h = await fresh();
      await h.flow.add();
      expect(h.flow.snapshot.s).toBe('unlock');
      expect(h.calls).toEqual(['hello']);
      expect(await h.page.unlock(h.phone)).toBe('done');
      await h.flow.resume();
      expect(h.flow.snapshot.s).toBe('added');
      const named = (await readReply(must(h.replies[0])))?.lock;
      expect(named).toEqual({
        lock_id: encodeBase64Url(must(h.m.chain).state.lockId),
        head: encodeBase64Url(must(must(h.m.chain).heads.at(-1))),
      });
    });

    it('adds nothing while none of them answers, until the person says to go on without', async () => {
      const h = await fresh(false, [away]);
      vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
      try {
        for (const press of ['add', 'retry'] as const) {
          const pressed = h.flow[press]();
          await vi.advanceTimersByTimeAsync(STARTING_MS / 2);
          expect(h.flow.snapshot).toMatchObject(
            press === 'add' ? { s: 'adding' } : { s: 'unsure', asked: 'checking' },
          );
          await vi.advanceTimersByTimeAsync(STARTING_MS);
          await pressed;
          expect(h.flow.snapshot).toMatchObject({ s: 'unsure', asked: press === 'add' ? 'once' : 'again' });
        }
      } finally {
        vi.useRealTimers();
      }
      expect(h.calls).toEqual(['hello']);
      await h.flow.withoutLock();
      expect(h.flow.snapshot.s).toBe('added');
      expect((await readReply(must(h.replies[0])))?.lock).toBeUndefined();
    });

    it('waits for a machine that is just starting', async () => {
      const list = listed(false);
      const h = await fresh(false, list);
      vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
      try {
        const pressed = h.flow.add();
        await vi.advanceTimersByTimeAsync(STARTING_MS / 2);
        list.splice(0, 1, ...listed(true));
        await vi.advanceTimersByTimeAsync(STARTING_MS);
        await pressed;
      } finally {
        vi.useRealTimers();
      }
      expect(h.flow.snapshot.s).toBe('unlock');
      expect(h.calls).toEqual(['hello']);
    });

    it.each(['engine_outdated', 'rate_limited'] as const)('takes %s for no answer', async (code) => {
      const h = await fresh();
      h.cp.refuse = () => code;
      await waited(h.flow);
      expect(h.flow.snapshot.s).toBe('unsure');
      expect(h.calls).toEqual(['hello']);
    });

    it('takes one that is called too old for one that said nothing, whatever another says', async () => {
      const { cp } = await beside();
      cp.refuse = (q) => (q.machine_id === 'mch_1' ? 'engine_outdated' : null);
      const lock = lockPage(cp, { store: new MemoryLockStore(), clock });
      const h = await asked({ lock, machines: both(true) });
      await waited(h.flow);
      expect(h.flow.snapshot.s).toBe('unsure');
    });

    it('takes an answer under a key it refuses for none', async () => {
      const { cp, m } = await beside();
      const store = new MemoryLockStore();
      const lock = lockPage(cp, { store, clock });
      const { state } = m;
      m.state = 'off';
      expect(await lock.trust('mch_1', await humanFingerprint(m.machineKey))).toBe(true);
      m.state = state;
      cp.machines.set('mch_1', await LockedMachine.make('mch_1'));
      const h = await asked({ lock, machines: listed(true) });
      await waited(h.flow);
      expect(named(h.flow)).toEqual([['mch_1', 'changed']]);
    });

    const named = (flow: EnrolFlow) => {
      const now = flow.snapshot;
      return now.s === 'unsure' ? now.unheard.map((u) => [u.machine.machine_id, u.why]) : now.s;
    };

    it('names every machine where none is online, the one seen last first, and none that was removed', async () => {
      const off = (machine_id: string, last_seen?: number, status: 'active' | 'revoked' = 'active') =>
        listedAs(machine_id, { online: false, status, ...(last_seen === undefined ? {} : { last_seen }) });
      const machines = [off('never'), off('old', 1_000), off('gone', 3_000, 'revoked'), off('new', 2_000)];
      const lock = fakeLock({ offered: true });
      lock.answer('look', async () => 'silent');
      const h = await asked({ lock, machines });
      await waited(h.flow);
      expect(h.flow.snapshot).toMatchObject({ s: 'unsure', noneOnline: true });
      expect(named(h.flow)).toEqual([
        ['new', 'offline'],
        ['old', 'offline'],
        ['never', 'offline'],
      ]);
    });

    it('blames no machine where there were too many requests', async () => {
      const lock = fakeLock({ offered: true });
      lock.answer('look', async () => {
        throw new LockStop('busy');
      });
      const h = await asked({ lock, machines: listed(false) });
      await h.flow.add();
      expect(h.flow.snapshot).toMatchObject({ s: 'unsure', unheard: [], noneOnline: false });
    });

    it('names a machine that is called too old, and one that says nothing', async () => {
      const { cp } = await beside();
      cp.refuse = () => 'engine_outdated';
      const ask = async () => {
        const lock = lockPage(cp, { store: new MemoryLockStore(), clock });
        const h = await asked({ lock, machines: [...both(true), listedAs('away', { online: false })] });
        await waited(h.flow);
        return named(h.flow);
      };
      expect(await ask()).toEqual([
        ['mch_1', 'old'],
        ['mch_2', 'old'],
      ]);
      cp.refuse = () => null;
      cp.drop = (q) => q.machine_id === 'mch_1';
      expect(await ask()).toEqual([['mch_1', 'silent']]);
    });

    it('with the last one that could not say removed, asks who is left before it goes on', async () => {
      const machines = [...listed(false), listedAs('mch_2', { online: false })];
      const lock = fakeLock({ offered: true });
      lock.answer('look', async (list: MachineSummary[]) => (list.length === 0 ? 'none' : 'silent'));
      const h = await asked({ lock, machines });
      await waited(h.flow);
      machines.splice(0, 1);
      await h.flow.removed('mch_1');
      expect(named(h.flow)).toEqual([['mch_2', 'offline']]);
      expect(h.calls).toEqual(['hello']);
      machines.splice(0, 1);
      const asks = lock.calls.filter((c) => c.what === 'look').length;
      await h.flow.removed('mch_2');
      expect(h.flow.snapshot.s).toBe('added');
      expect(lock.calls.filter((c) => c.what === 'look').length).toBe(asks + 1);
    });

    it('finds a lock that was turned on after the card opened', async () => {
      const m = await LockedMachine.make('mch_1');
      const cp = new FakeControlPlane([m], clock);
      const page = () => {
        vi.stubGlobal('localStorage', memoryStorage());
        return lockPage(cp, { store: new MemoryLockStore(), clock });
      };
      const here = page();
      expect(await here.look(listed(true))).toBe('none');
      const h = await asked({ lock: here, machines: listed(true) });
      await page().turnOn(new FakeAuthenticator(), 'Lem', listed(true), (again) => again());
      expect(m.state).toBe('on');
      await h.flow.add();
      expect(h.flow.snapshot.s).toBe('unlock');
      expect(h.calls).toEqual(['hello']);
    });

    it('waits for no machine to start where the card was open for as long already', async () => {
      const lock = fakeLock({ offered: true });
      lock.answer('look', async () => 'silent');
      const h = await asked({ lock, machines: listed(false) });
      vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
      try {
        vi.setSystemTime(Date.now() + STARTING_MS);
        await h.flow.add();
      } finally {
        vi.useRealTimers();
      }
      expect(named(h.flow)).toEqual([['mch_1', 'offline']]);
    });

    it.each([
      ['Lock is offered', true],
      ['the control plane leaves out that it offers one', false],
    ])(
      'asks where it knew a lock and lost what it kept of it, though a machine says there is none: %s',
      async (_, offered) => {
        const { cp } = await beside();
        setFlag('u_1', 'on');
        const lock = lockPage(cp, { store: new MemoryLockStore(), clock, offered });
        await lock.look(both(false));
        const h = await asked({ lock, machines: both(true).slice(1) });
        await waited(h.flow);
        expect(h.flow.snapshot).toMatchObject({ s: 'unsure', noneOnline: false });
        expect(h.calls).toEqual(['hello']);
      },
    );

    it('finds a new one where the lock it knew is over and the control plane leaves out that it offers one', async () => {
      const { cp } = await beside();
      setFlag('u_1', 'over');
      const lock = lockPage(cp, { store: new MemoryLockStore(), clock, offered: false });
      const h = await asked({ lock, machines: both(true) });
      await h.flow.add();
      expect(h.flow.snapshot.s).toBe('unlock');
      expect(h.calls).toEqual(['hello']);
    });

    it('asks nobody where it never knew a lock and none is offered', async () => {
      const { cp } = await beside();
      const lock = lockPage(cp, { store: new MemoryLockStore(), clock, offered: false });
      const h = await asked({ lock, machines: both(true) });
      await h.flow.add();
      expect(h.flow.snapshot.s).toBe('added');
      expect(h.calls).toEqual(['hello', 'claim', 'reply']);
    });

    it('adds nothing where the machine list does not come, and can be asked again', async () => {
      const h = await asked({ lock: fakeLock({ offered: true }) });
      await h.flow.add();
      expect(h.flow.snapshot.s).toBe('unsure');
      expect(h.calls).toEqual(['hello']);
    });

    it.each([
      ['there and says nothing', true],
      ['not there', false],
    ])(
      'with one machine that says it has no lock and another %s it adds nothing, until the person says to go on without',
      async (_, online) => {
        const { cp } = await beside();
        cp.drop = (q) => q.machine_id === 'mch_1';
        const lock = lockPage(cp, { store: new MemoryLockStore(), clock });
        const h = await asked({ lock, machines: both(online) });
        await waited(h.flow);
        expect(h.flow.snapshot.s).toBe('unsure');
        expect(h.calls).toEqual(['hello']);
        await h.flow.withoutLock();
        expect(h.flow.snapshot.s).toBe('added');
        expect((await readReply(must(h.replies[0])))?.lock).toBeUndefined();
      },
    );

    it.each([
      ['first', [away, there]],
      ['last', [there, away]],
      ['before one added a moment ago', [away, there, listedAs('mch_3', { online: false })]],
    ])(
      'waits for no machine that is away once another says that it has no lock, and names it: listed %s',
      async (_, machines) => {
        const lock = saysNone();
        const h = await asked({ lock, machines });
        await waited(h.flow);
        expect(lock.calls.filter((c) => c.what === 'look')).toHaveLength(1);
        const off = machines.filter((m) => !m.online);
        expect(named(h.flow)).toEqual(off.map((m) => [m.machine_id, 'offline']));
      },
    );

    it.each([
      ['connects: it goes on by itself', true],
      ['does not connect: it asks after the wait', false],
    ])(
      'where another says that it has no lock, waits for a machine added a moment ago, which %s',
      async (_, online) => {
        const machines = [added, there];
        const h = await asked({ lock: saysNone(), machines });
        vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
        try {
          const pressed = h.flow.add();
          await vi.advanceTimersByTimeAsync(STARTING_MS / 2);
          expect(h.flow.snapshot.s).toBe('adding');
          expect(h.calls).toEqual(['hello']);
          machines.splice(0, 1, { ...added, online });
          await vi.advanceTimersByTimeAsync(STARTING_MS);
          await pressed;
        } finally {
          vi.useRealTimers();
        }
        expect(named(h.flow)).toEqual(online ? 'added' : [['mch_1', 'offline']]);
        expect(h.calls).toEqual(online ? ['hello', 'claim', 'reply'] : ['hello']);
      },
    );

    it('goes on by itself where each machine that was not removed says that it has no lock', async () => {
      const { cp } = await beside();
      const lock = lockPage(cp, { store: new MemoryLockStore(), clock });
      const h = await asked({ lock, machines: [...both(true).slice(1), ...listed(false, 'revoked')] });
      await h.flow.add();
      expect(h.flow.snapshot.s).toBe('added');
    });

    it('asks for the passkey where the lock is learnt while the question stands', async () => {
      const h = await fresh(false);
      await waited(h.flow);
      expect(h.flow.snapshot.s).toBe('unsure');
      await h.page.look(listed(true));
      await h.flow.withoutLock();
      expect(h.flow.snapshot.s).toBe('unlock');
      expect(h.calls).toEqual(['hello']);
    });

    it('adds nothing once the page is closed, whatever the machines then say', async () => {
      const lock = fakeLock({ offered: true });
      const h = await asked({ lock, machines: listed(true) });
      lock.answer('look', async () => {
        h.flow.stop();
        return 'none';
      });
      await h.flow.add();
      expect(h.calls).toEqual(['hello']);
    });

    it('asks no machine that was removed, and goes on where there is none', async () => {
      const lock = fakeLock({ offered: true });
      const h = await asked({ lock, machines: listed(false, 'revoked') });
      await h.flow.add();
      expect(h.flow.snapshot.s).toBe('added');
      expect(lock.calls.find((c) => c.what === 'look')?.args[0]).toEqual([]);
    });
  });

  it('any other stop adds nothing and says why', async () => {
    const lock = fakeLock();
    lock.forNew = () => {
      throw new LockStop('account');
    };
    const h = await asked({ lock });
    await h.flow.add();
    expect(h.flow.snapshot).toEqual({ s: 'failed', text: STOP_TEXT.account });
    expect(h.calls).toEqual(['hello']);
  });

  it.each([
    ['answered already, before the page was loaded again', problem(409, 'conflict')],
    ['the answer sent, and no word of it', new Error('offline')],
  ])('%s: the machine is kept, and said to be added once it is', async (_, reply) => {
    const lock = fakeLock();
    const h = await asked({ lock, reply });
    await h.flow.add();
    expect(h.flow.snapshot).toMatchObject({ s: 'added', name: L.hostname, up: 'online' });
    expect(lock.calls.map((c) => c.what)).toContain('added');
    expect(lock.calls.map((c) => c.what)).not.toContain('forget');
  });

  it('a reply that was refused, or a page closed before it: the machine is not kept', async () => {
    const lock = fakeLock();
    const h = await asked({ lock, reply: problem(404, 'not_found') });
    await h.flow.add();
    expect(h.flow.snapshot).toEqual({ s: 'failed', text: ENROL_TEXT.replyFailed });
    expect(lock.calls.at(-1)).toEqual({ what: 'forget', args: [NEW] });

    const other = fakeLock();
    const g = await asked({ lock: other });
    other.answer('added', async () => g.flow.stop());
    await g.flow.add();
    expect(g.replies).toHaveLength(0);
    expect(other.calls.at(-1)).toEqual({ what: 'forget', args: [NEW] });
  });

  describe('a machine that was sent its answer', () => {
    const unread = (): MachineSummary[] => {
      throw new Error('offline');
    };
    async function sent(joins: () => MachineSummary[], shown?: () => Promise<void>) {
      const h = harness(helloOf(L.shown), { joins, ...(shown && { shown }) });
      await h.flow.open(rid, secret);
      await h.settled('confirm');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      void h.flow.add();
      await vi.waitFor(() => expect(h.replies).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(0);
      return h;
    }
    afterEach(() => vi.useRealTimers());
    const up = (h: Awaited<ReturnType<typeof sent>>) =>
      h.flow.snapshot.s === 'added' ? h.flow.snapshot.up : h.flow.snapshot.s;

    it('is added once the account lists it, and online once it is', async () => {
      let list: MachineSummary[] = [];
      const h = await sent(() => list);
      expect(up(h)).toBe('adding');
      list = [listedAs('m_01JZ0000000000000000000009')];
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(up(h)).toBe('adding');
      list = [listedAs(NEW, { online: false })];
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(up(h)).toBe('connecting');
      list = [listedAs(NEW)];
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(up(h)).toBe('online');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('and never confirms is not called added, until it does after all', async () => {
      let list: MachineSummary[] = [];
      const h = await sent(() => list);
      await vi.advanceTimersByTimeAsync(ANSWER_MS - POLL_MS);
      expect(up(h)).toBe('adding');
      await vi.advanceTimersByTimeAsync(2 * POLL_MS);
      expect(h.flow.snapshot).toEqual({ s: 'silent', name: L.hostname });
      list = [listedAs(NEW, { online: false })];
      await vi.advanceTimersByTimeAsync(2 * POLL_MS);
      expect(up(h)).toBe('offline');
    });

    it.each([
      ['gone from the list', () => []],
      ['listed as removed', () => [listedAs(NEW, { status: 'revoked' })]],
    ])('and is removed before it is online: %s', async (_, gone) => {
      let list = [listedAs(NEW, { online: false })];
      const h = await sent(() => list);
      expect(up(h)).toBe('connecting');
      list = gone();
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(h.flow.snapshot).toEqual({ s: 'removed', name: L.hostname });
      expect(vi.getTimerCount()).toBe(0);
    });

    it('where the list cannot be read: is not said to be silent, nor to be adding for ever', async () => {
      let list = unread;
      const h = await sent(() => list());
      await vi.advanceTimersByTimeAsync(ANSWER_MS - POLL_MS);
      expect(up(h)).toBe('adding');
      await vi.advanceTimersByTimeAsync(2 * POLL_MS);
      expect(h.flow.snapshot).toEqual({ s: 'unread', name: L.hostname });
      await vi.advanceTimersByTimeAsync(LINK_MS / 2);
      expect(up(h)).toBe('unread');
      list = () => [listedAs(NEW)];
      await vi.advanceTimersByTimeAsync(2 * POLL_MS);
      expect(up(h)).toBe('online');
    });

    it('listed, then the list cannot be read: added, and no word of where it stands', async () => {
      let list = () => [listedAs(NEW, { online: false })];
      const h = await sent(() => list());
      list = unread;
      await vi.advanceTimersByTimeAsync(ANSWER_MS + POLL_MS);
      expect(h.flow.snapshot).toMatchObject({ s: 'added', up: null });
    });

    it('is asked after every second, and every other one once it is late', async () => {
      const asked = vi.fn((): MachineSummary[] => []);
      await sent(asked);
      await vi.advanceTimersByTimeAsync(ANSWER_MS);
      asked.mockClear();
      await vi.advanceTimersByTimeAsync(10 * POLL_MS);
      expect(asked).toHaveBeenCalledTimes(5);
    });

    it('is not asked after while the page is hidden, and is as soon as it shows', async () => {
      const asked = vi.fn((): MachineSummary[] => []);
      let see = () => {};
      let shown = Promise.resolve();
      const h = await sent(asked, () => shown);
      shown = new Promise((r) => (see = r));
      asked.mockClear();
      await vi.advanceTimersByTimeAsync(2 * LINK_MS);
      expect(asked).not.toHaveBeenCalled();
      expect(up(h)).toBe('adding');
      see();
      await vi.advanceTimersByTimeAsync(0);
      expect(asked).toHaveBeenCalledTimes(1);
      expect(up(h), 'the time out of sight counted as its silence').toBe('adding');
    });

    it('is asked after no more once the page is left while a list is on its way', async () => {
      let answer = (): MachineSummary[] => [];
      const h = await sent(() => answer());
      const now = h.flow.snapshot;
      const list = vi.fn(() => {
        h.flow.stop();
        return [listedAs(NEW, { online: false })];
      });
      answer = list;
      await vi.advanceTimersByTimeAsync(ANSWER_MS);
      expect(list).toHaveBeenCalledTimes(1);
      expect(h.flow.snapshot).toEqual(now);
    });

    it('is asked after no longer than its link lasts, nor once the page is left', async () => {
      const asked = vi.fn((): MachineSummary[] => []);
      const h = await sent(asked);
      await vi.advanceTimersByTimeAsync(LINK_MS);
      expect(vi.getTimerCount()).toBe(0);
      expect(h.flow.snapshot.s).toBe('silent');
      const g = await sent(asked);
      g.flow.stop();
      asked.mockClear();
      await vi.advanceTimersByTimeAsync(ANSWER_MS);
      expect(asked).not.toHaveBeenCalled();
    });
  });

  const claimRefusals: [ProblemError, EnrolState][] = [
    [problem(409, 'conflict'), { s: 'claimed', hostname: L.hostname }],
    [problem(404, 'not_found'), { s: 'expired' }],
    [problem(401, 'reauth_required'), { s: 'reauth' }],
  ];
  for (const [e, want] of claimRefusals) {
    it(`a claim answered ${e.problem.code}: ${want.s}, nothing sent`, async () => {
      const h = harness(helloOf(L.shown), { claim: e });
      await h.flow.open(rid, secret);
      await h.settled('confirm');
      await h.flow.add();
      await h.settled(want.s);
      expect(h.flow.snapshot).toEqual(want);
      expect(h.replies).toHaveLength(0);
    });
  }
});
