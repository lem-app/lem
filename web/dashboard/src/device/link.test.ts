// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { decodeBase64Url, encodeBase64Url, encodeStr16 } from '@lem/runtime/lem-protocol.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProblemError } from '@/api/client';
import type { LinkHello } from '@/api/types';
import { ascii, concat, sha256 } from './codec';
import { Device } from './device';
import {
  buildReply,
  checkHello,
  LINK_MS,
  LinkFlow,
  linkKeys,
  linkToken,
  POLL_MS,
  replyPlaintext,
  seal,
  type LinkApi,
} from './link';
import { MemoryDeviceStore } from './store';
import { deviceVectors, fromHex, must, toHex } from '@/test-device';

const L = deviceVectors.link;
const R = deviceVectors.roster;
const rid = fromHex(L.rid_hex);
const secret = fromHex(L.secret_hex);
const b64 = (h: string) => encodeBase64Url(fromHex(h));

const goodHello: LinkHello = {
  kind: 'machine',
  keys: b64(L.machine.keys_hex),
  mac: b64(L.machine.mac_hex),
  sealed: b64(L.machine.sealed_hex),
};

const imported = async () => ({
  mac: await crypto.subtle.importKey('raw', fromHex(L.k_mac_hex), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]),
  enc: await crypto.subtle.importKey('raw', fromHex(L.k_enc_hex), 'AES-GCM', false, ['encrypt', 'decrypt']),
});

async function openAs(enc: CryptoKey, label: string, sealed: Uint8Array): Promise<string> {
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: sealed.subarray(0, 12), additionalData: concat([ascii(label), rid]) },
    enc,
    sealed.subarray(12),
  );
  return new TextDecoder().decode(pt);
}

// A machine's hello as the vector's machine would make it, over keys and a plaintext of the test's.
async function helloOf(keys: Uint8Array, plaintext: string): Promise<LinkHello> {
  const k = await linkKeys(rid, secret);
  const sealed = await seal(k, 'responder', rid, new TextEncoder().encode(plaintext));
  const raw = await imported();
  const msg = concat([
    ascii('lem-link-v1 responder'),
    rid,
    encodeStr16('machine'),
    keys,
    await sha256(sealed),
  ]);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', raw.mac, msg));
  return {
    kind: 'machine',
    keys: encodeBase64Url(keys),
    mac: encodeBase64Url(mac),
    sealed: encodeBase64Url(sealed),
  };
}

describe('link ceremony: the shared vectors', () => {
  it('the line a person runs, and the keys made from it', async () => {
    expect(linkToken(rid, secret)).toBe(L.token);
    const k = await linkKeys(rid, secret);
    const raw = await imported();
    const msg = ascii('any message');
    expect(
      await crypto.subtle.verify('HMAC', k.mac, await crypto.subtle.sign('HMAC', raw.mac, msg), msg),
    ).toBe(true);
    const iv = new Uint8Array(12);
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, raw.enc, msg);
    expect(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, k.enc, ct))).toEqual(msg);
    // Neither key leaves WebCrypto.
    expect(k.mac.extractable).toBe(false);
    expect(k.enc.extractable).toBe(false);
  });

  it("the machine's hello checks out and opens to its name; its keys are read exactly", async () => {
    const ok = await checkHello(await linkKeys(rid, secret), rid, goodHello);
    expect(ok?.hostname).toBe(L.hostname);
    expect(ok?.machine).toEqual({
      pub: fromHex(L.machine.pub_hex),
      machineId: L.machine.machine_id,
      keyVersion: L.machine.key_version,
    });
  });

  for (const r of L.refused.filter((x) => x.side === 'machine')) {
    it(`refused hello ${r.id}`, async () => {
      const h: LinkHello = {
        kind: 'machine',
        keys: b64(r.keys_hex),
        mac: b64(r.mac_hex),
        sealed: b64(r.sealed_hex),
      };
      expect(await checkHello(await linkKeys(rid, secret), rid, h)).toBeNull();
    });
  }

  it("the browser's reply, with the vector's nonce, byte for byte", async () => {
    const id = {
      name: L.browser.name,
      dk: fromHex(deviceVectors.device.dk_hex),
      root: fromHex(R.root_hex),
      seq: 0,
      head: fromHex(R.hash_hex),
      entry: R.entry_json,
    };
    expect(replyPlaintext(id)).toBe(L.browser.plaintext);
    const reply = await buildReply(
      await linkKeys(rid, secret),
      rid,
      fromHex(L.machine.keys_hex),
      id,
      fromHex(L.browser.nonce_hex),
    );
    expect(toHex(reply.sealed)).toBe(L.browser.sealed_hex);
    expect(toHex(reply.mac)).toBe(L.browser.mac_hex);
  });
});

describe('LinkFlow: linking a machine from this page', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const settle = async () => {
    for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r));
  };

  function harness(hello: LinkHello | null, opts: { rid?: Uint8Array; refuseOpen?: ProblemError } = {}) {
    const store = new MemoryDeviceStore();
    const device = new Device('u_1', store, { locks: null, name: 'Firefox on Linux' });
    const replies: { rid: string; mac: string; sealed: string }[] = [];
    const opened: string[] = [];
    let polls = 0;
    const api: LinkApi = {
      openLink: async (r) => {
        if (opts.refuseOpen !== undefined) throw opts.refuseOpen;
        opened.push(r);
      },
      linkHello: async () => {
        polls++;
        return polls < 2 ? null : hello;
      },
      replyLink: async (r, mac, sealed) => {
        replies.push({ rid: r, mac, sealed });
      },
    };
    const draws = [opts.rid ?? rid, secret];
    const flow = new LinkFlow(api, device, () => draws.shift() ?? new Uint8Array(16));
    return { flow, store, device, replies, opened, polls: () => polls };
  }

  // Until the flow leaves waiting: WebCrypto's work completes on the real event loop.
  const run = async (h: ReturnType<typeof harness>) => {
    await h.flow.start();
    for (let i = 0; i < 20 && ['opening', 'waiting'].includes(h.flow.snapshot.s); i++) {
      await vi.advanceTimersByTimeAsync(POLL_MS);
      await settle();
    }
  };

  it('a good hello: the line is shown, the key in keys is pinned, and the reply opens to this browser', async () => {
    const h = harness(goodHello);
    const shown: string[] = [];
    h.flow.subscribe(() => {
      const v = h.flow.snapshot;
      if (v.s === 'waiting') shown.push(v.command);
    });
    await run(h);
    expect(shown).toEqual([`lem approve ${L.token}`]);
    expect(h.opened).toEqual([encodeBase64Url(rid)]);
    expect(h.flow.snapshot).toEqual({ s: 'approve', hostname: L.hostname, machineId: L.machine.machine_id });
    expect(h.store.pinned.get('u_1')).toEqual(
      new Map([
        [
          L.machine.machine_id,
          { pub: b64(L.machine.pub_hex), key_version: L.machine.key_version, hostname: L.hostname },
        ],
      ]),
    );
    expect(h.replies).toHaveLength(1);
    const reply = must(h.replies[0]);
    expect(reply.rid).toBe(encodeBase64Url(rid));
    // Re-derived from the line alone, as the terminal does.
    const raw = await imported();
    const sealed = decodeBase64Url(reply.sealed);
    const body = JSON.parse(await openAs(raw.enc, 'lem-link-v1 initiator', sealed)) as {
      name: string;
      dk: string;
      roster: unknown[];
      floors: unknown[];
    };
    const id = await h.device.identity();
    expect(body).toEqual({
      name: 'Firefox on Linux',
      dk: encodeBase64Url(id.dk),
      roster: [JSON.parse(id.entry)],
      floors: [],
    });
    const msg = concat([
      ascii('lem-link-v1 initiator'),
      rid,
      fromHex(L.machine.keys_hex),
      id.root,
      new Uint8Array(4),
      id.head,
      id.dk,
      await sha256(sealed),
    ]);
    const k = await linkKeys(rid, secret);
    expect(await crypto.subtle.verify('HMAC', k.mac, decodeBase64Url(reply.mac), msg)).toBe(true);
  });

  const swappedKey = must(L.refused.find((r) => r.id === 'machine-key-swapped'));
  const bad: [string, () => Promise<LinkHello>, Uint8Array?][] = [
    ['a swapped machine key', async () => ({ ...goodHello, keys: b64(swappedKey.keys_hex) })],
    [
      'a flipped sealed byte',
      async () => {
        const s = fromHex(L.machine.sealed_hex);
        s[20] = must(s[20]) ^ 1;
        return { ...goodHello, sealed: encodeBase64Url(s) };
      },
    ],
    [
      'a wrong MAC',
      async () => {
        const m = fromHex(L.machine.mac_hex);
        m[0] = must(m[0]) ^ 1;
        return { ...goodHello, mac: encodeBase64Url(m) };
      },
    ],
    [
      'an unknown member in the sealed name',
      () => helloOf(fromHex(L.machine.keys_hex), '{"hostname":"build-box","pin":"AAAA"}'),
    ],
    [
      'a name with a control character',
      () => helloOf(fromHex(L.machine.keys_hex), '{"hostname":"build\\u001bbox"}'),
    ],
    [
      'keys with bytes after the key version',
      () => helloOf(concat([fromHex(L.machine.keys_hex), new Uint8Array(1)]), '{"hostname":"build-box"}'),
    ],
    ['a hello for another line', async () => goodHello, new Uint8Array(16).fill(7)],
  ];
  for (const [what, make, otherRid] of bad) {
    it(`${what}: nothing pinned, no reply, and the line did not check out`, async () => {
      const h = harness(await make(), otherRid === undefined ? {} : { rid: otherRid });
      await run(h);
      expect(h.flow.snapshot).toEqual({ s: 'bad' });
      expect(h.store.pinned.size).toBe(0);
      expect(h.replies).toHaveLength(0);
      // Stopped: no more polls.
      const polls = h.polls();
      await vi.advanceTimersByTimeAsync(10 * POLL_MS);
      expect(h.polls()).toBe(polls);
    });
  }

  it('ten minutes with no hello: expired, and asking stops', async () => {
    const h = harness(null);
    await h.flow.start();
    await vi.advanceTimersByTimeAsync(LINK_MS);
    await settle();
    expect(h.flow.snapshot).toEqual({ s: 'expired' });
    const polls = h.polls();
    await vi.advanceTimersByTimeAsync(10 * POLL_MS);
    expect(h.polls()).toBe(polls);
  });

  it('too many lines open: said so, nothing polled', async () => {
    const h = harness(goodHello, {
      refuseOpen: new ProblemError({ type: 'about:blank', title: 'x', status: 429, code: 'limit_reached' }),
    });
    await run(h);
    expect(h.flow.snapshot).toMatchObject({ s: 'failed' });
    expect(h.polls()).toBe(0);
  });
});
