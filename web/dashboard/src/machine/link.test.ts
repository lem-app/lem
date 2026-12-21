// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import {
  decodeBase64Url,
  encodeBase64Url,
  encodeStr16,
  humanFingerprint,
} from '@lem/runtime/lem-protocol.js';
import { describe, expect, it, vi } from 'vitest';
import { ProblemError } from '@/api/client';
import type { LinkHello } from '@/api/types';
import { fromHex, machineReadsEnrolReply, must, sealedVectors, toHex, type LinkWay } from '@/test-machine';
import { ascii, concat, sha256 } from './codec';
import {
  aliasOf,
  buildReply,
  checkHello,
  enrolCommand,
  EnrolFlow,
  linkKeys,
  linkToken,
  parseMachineKeys,
  replyPlaintext,
  seal,
  type EnrolApi,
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
    expect(aliasOf('#')).toBe('machine');
    expect(new TextEncoder().encode(aliasOf('é'.repeat(40))).length).toBeLessThanOrEqual(64);
  });
});

describe('EnrolFlow', () => {
  const owner = { user: 'u_1', tenant: 't_1' };
  // An id of the control plane's shape.
  const NEW = 'm_01JZ0000000000000000000000';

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
    } = {},
  ) {
    const calls: string[] = [];
    const replies: { mac: string; sealed: string }[] = [];
    const claims: { rid: string; tenant: string; alias: string }[] = [];
    const opened: string[] = [];
    const api: EnrolApi = {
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
        replies.push({ mac, sealed });
      },
    };
    const draws = [rid, secret];
    const flow = new EnrolFlow(api, L.name, owner, () => draws.shift() ?? new Uint8Array(16));
    const settled = (...s: string[]) =>
      vi.waitFor(() => expect(s).toContain(flow.snapshot.s), { timeout: 5000 });
    return { flow, calls, replies, claims, opened, settled };
  }

  const problem = (status: number, code: 'not_found' | 'conflict' | 'reauth_required') =>
    new ProblemError({ type: 'about:blank', title: code, status, code });

  it('an install line: it carries the token, and the machine that runs it is claimed and answered', async () => {
    const h = harness(await tokenHello(keys));
    const shown: string[] = [];
    h.flow.subscribe(() => {
      const v = h.flow.snapshot;
      if (v.s === 'waiting') shown.push(v.command);
    });
    await h.flow.start('curl -fsSL https://lem.gg/install.sh | sh');
    await h.settled('added');
    expect(shown).toEqual([`curl -fsSL https://lem.gg/install.sh | sh -s -- ${L.token}`]);
    expect(h.opened).toEqual([encodeBase64Url(rid)]);
    expect(h.flow.snapshot).toEqual({
      s: 'added',
      hostname: L.hostname,
      fingerprint: await humanFingerprint(keys.slice(0, 32)),
      machineId: NEW,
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
      fingerprint: await humanFingerprint(keys.slice(0, 32)),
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
