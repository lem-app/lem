// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import {
  decodeBase64Url,
  encodeBase64Url,
  encodeStr16,
  humanFingerprint,
} from '@lem/runtime/lem-protocol.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProblemError } from '@/api/client';
import type { LinkHello } from '@/api/types';
import { ascii, concat, sha256 } from './codec';
import { Device } from './device';
import {
  buildBrowserHello,
  buildReply,
  checkBrowserHello,
  checkBrowserReply,
  checkHello,
  JoinFlow,
  LINK_MS,
  LINK_TEXT,
  LinkFlow,
  linkKeys,
  linkToken,
  parseLinkToken,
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
      entries: [R.entry_json],
      // Not sent to a machine.
      suffix: 'lem.test',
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

  function harness(
    hello: LinkHello | null,
    opts: { rid?: Uint8Array; refuseOpen?: ProblemError; machineId?: string } = {},
  ) {
    const store = new MemoryDeviceStore();
    const device = new Device('u_1', store, { suffix: 'u.lem.test', locks: null, name: 'Firefox on Linux' });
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
    const flow = new LinkFlow(
      api,
      device,
      () => draws.shift() ?? new Uint8Array(16),
      opts.machineId === undefined ? {} : { machineId: opts.machineId },
    );
    return { flow, store, device, replies, opened, polls: () => polls };
  }

  // Until the flow leaves waiting: WebCrypto's work completes on the real event loop, in its own
  // time, so the bound is generous and a flow that has moved on ends the wait at once.
  const run = async (h: ReturnType<typeof harness>) => {
    await h.flow.start();
    for (let i = 0; i < 2000 && ['opening', 'waiting'].includes(h.flow.snapshot.s); i++) {
      // The clock moves only until the hello has been handed over: the rest is real work.
      if (h.polls() < 2) await vi.advanceTimersByTimeAsync(POLL_MS);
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
      roster: id.entries.map((e) => JSON.parse(e) as unknown),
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

  it('opened for one machine, run on another: nothing pinned, no reply, and it says so', async () => {
    const h = harness(goodHello, { machineId: 'm_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ' });
    await run(h);
    expect(h.flow.snapshot).toEqual({ s: 'elsewhere', hostname: L.hostname });
    expect(h.store.pinned.size).toBe(0);
    expect(h.replies).toHaveLength(0);
  });

  // The hello's machine id is its own word: a machine whose roster row the host relabelled, or
  // that lies, answers as X.
  const X = L.machine.machine_id;
  const C = 'm_01JDX5Q0Z8K3M4N5P6R7S8T9CC';
  const XPIN = { pub: encodeBase64Url(new Uint8Array(32).fill(5)), key_version: 1, hostname: 'x-box' };
  const helloPin = { pub: b64(L.machine.pub_hex), key_version: L.machine.key_version, hostname: L.hostname };

  const change = async () => ({
    s: 'change',
    machineId: X,
    was: { hostname: XPIN.hostname, fingerprint: await humanFingerprint(new Uint8Array(32).fill(5)) },
    now: { hostname: L.hostname, fingerprint: await humanFingerprint(fromHex(L.machine.pub_hex)) },
  });

  for (const line of ['not made for X', 'made for X from its pane'] as const) {
    it(`a hello naming X, which this browser pinned to another key, on a line ${line}: both keys shown, X's pin kept and no reply until the person replaces it`, async () => {
      const h = harness(goodHello, line === 'not made for X' ? {} : { machineId: X });
      h.store.pinned.set('u_1', new Map([[X, XPIN]]));
      await run(h);
      expect(h.flow.snapshot).toEqual(await change());
      await vi.advanceTimersByTimeAsync(POLL_MS * 3);
      await settle();
      expect(h.store.pinned.get('u_1')).toEqual(new Map([[X, XPIN]]));
      expect(h.replies).toHaveLength(0);
    });
  }

  it("X's key changed and the person replaces it: the new key is pinned, then the machine is answered", async () => {
    const h = harness(goodHello, { machineId: X });
    h.store.pinned.set('u_1', new Map([[X, XPIN]]));
    await run(h);
    expect(h.flow.snapshot).toMatchObject({ s: 'change' });
    await h.flow.replaceKey();
    expect(h.flow.snapshot).toMatchObject({ s: 'approve', machineId: X });
    expect(h.store.pinned.get('u_1')).toEqual(new Map([[X, helloPin]]));
    expect(h.replies).toHaveLength(1);
  });

  it("X's pin changed in another tab while the person read the keys: nothing replaced, no reply", async () => {
    const h = harness(goodHello);
    h.store.pinned.set('u_1', new Map([[X, XPIN]]));
    await run(h);
    const other = { ...XPIN, pub: encodeBase64Url(new Uint8Array(32).fill(6)) };
    h.store.pinned.set('u_1', new Map([[X, other]]));
    await h.flow.replaceKey();
    expect(h.flow.snapshot).toEqual({ s: 'failed', text: LINK_TEXT.changed });
    expect(h.store.pinned.get('u_1')).toEqual(new Map([[X, other]]));
    expect(h.replies).toHaveLength(0);
  });

  it('a key already pinned as machine C, offered as X: refused, nothing pinned, no reply', async () => {
    const h = harness(goodHello);
    h.store.pinned.set('u_1', new Map([[C, helloPin]]));
    await run(h);
    expect(h.flow.snapshot).toMatchObject({ s: 'refused', why: 'taken' });
    expect(h.store.pinned.get('u_1')).toEqual(new Map([[C, helloPin]]));
    expect(h.replies).toHaveLength(0);
  });

  it('a key already pinned as C, offered as X on a line made for X: still refused', async () => {
    const h = harness(goodHello, { machineId: X });
    h.store.pinned.set('u_1', new Map([[C, helloPin]]));
    await run(h);
    expect(h.flow.snapshot).toMatchObject({ s: 'refused', why: 'taken' });
    expect(h.replies).toHaveLength(0);
  });

  it('the same key for X again, on any line: linked as before', async () => {
    const h = harness(goodHello);
    h.store.pinned.set('u_1', new Map([[X, helloPin]]));
    await run(h);
    expect(h.flow.snapshot).toMatchObject({ s: 'approve', machineId: X });
    expect(h.replies).toHaveLength(1);
  });

  it('opened for the machine that answers: pinned as usual', async () => {
    const h = harness(goodHello, { machineId: L.machine.machine_id });
    await run(h);
    expect(h.flow.snapshot).toMatchObject({ s: 'approve' });
    expect(h.replies).toHaveLength(1);
  });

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

describe('adding a browser: the shared vectors', () => {
  const A = L.added_browser;
  const keys = fromHex(A.keys_hex);
  const selfDk = fromHex(deviceVectors.other_device.dk_hex);
  const browserHello: LinkHello = {
    kind: 'browser',
    keys: b64(A.keys_hex),
    mac: b64(A.hello_mac_hex),
    sealed: b64(A.hello_sealed_hex),
  };

  it("the new browser's hello, with the vector's nonce, byte for byte", async () => {
    const k = await linkKeys(rid, secret);
    const h = await buildBrowserHello(k, rid, keys, A.name, fromHex(A.hello_nonce_hex));
    expect(toHex(h.sealed)).toBe(A.hello_sealed_hex);
    expect(toHex(h.mac)).toBe(A.hello_mac_hex);
  });

  it('the browser on the roster reads the hello: its keys, name and fingerprint', async () => {
    const ok = await checkBrowserHello(await linkKeys(rid, secret), rid, browserHello);
    expect(ok?.name).toBe(A.name);
    expect(toHex(must(ok).dk)).toBe(deviceVectors.other_device.dk_hex);
    expect(ok?.fingerprint).toBe(deviceVectors.other_device.fingerprint);
  });

  it('a hello of the other kind is refused by each dialog', async () => {
    const k = await linkKeys(rid, secret);
    expect(await checkBrowserHello(k, rid, goodHello)).toBeNull();
    expect(await checkHello(k, rid, browserHello)).toBeNull();
    // Relabelled: the kind is under the MAC.
    expect(await checkBrowserHello(k, rid, { ...goodHello, kind: 'browser' })).toBeNull();
    expect(await checkHello(k, rid, { ...browserHello, kind: 'machine' })).toBeNull();
    // Each made whole for its own kind, with keys and a name the other dialog would read: the kind
    // alone refuses it.
    const as = async (
      kind: 'machine' | 'browser',
      keys: Uint8Array,
      plaintext: string,
    ): Promise<LinkHello> => {
      const sealed = await seal(k, 'responder', rid, new TextEncoder().encode(plaintext));
      const msg = concat([
        ascii('lem-link-v1 responder'),
        rid,
        encodeStr16(kind),
        keys,
        await sha256(sealed),
      ]);
      const mac = new Uint8Array(await crypto.subtle.sign('HMAC', k.mac, msg));
      return {
        kind,
        keys: encodeBase64Url(keys),
        mac: encodeBase64Url(mac),
        sealed: encodeBase64Url(sealed),
      };
    };
    const machineShaped = await as('browser', fromHex(L.machine.keys_hex), '{"hostname":"build-box"}');
    expect(await checkHello(k, rid, machineShaped)).toBeNull();
    const browserShaped = await as('machine', keys, '{"name":"Safari on iPhone"}');
    expect(await checkBrowserHello(k, rid, browserShaped)).toBeNull();
  });

  it("the new browser takes the vector's reply: the roster, its sender and the machines", async () => {
    const ok = await checkBrowserReply(await linkKeys(rid, secret), rid, keys, selfDk, {
      mac: b64(A.reply_mac_hex),
      sealed: b64(A.reply_sealed_hex),
    });
    expect(ok?.name).toBe('Firefox on Linux');
    expect(toHex(must(ok).head.hash)).toBe(R.add.hash_hex);
    expect(ok?.entries).toEqual([R.entry_json, R.add.entry_json]);
    expect(ok?.suffix).toBe('lem.test');
    expect(ok?.machines).toEqual([
      [
        L.machine.machine_id,
        { pub: b64(L.machine.pub_hex), key_version: L.machine.key_version, hostname: L.hostname },
      ],
    ]);
  });

  for (const r of A.refused) {
    it(`refused ${r.side} ${r.id}`, async () => {
      const k = await linkKeys(rid, secret);
      if (r.side === 'hello') {
        const h: LinkHello = {
          kind: 'browser',
          keys: b64(r.keys_hex),
          mac: b64(r.mac_hex),
          sealed: b64(r.sealed_hex),
        };
        expect(await checkBrowserHello(k, rid, h)).toBeNull();
      } else {
        const reply = { mac: b64(r.mac_hex), sealed: b64(r.sealed_hex) };
        expect(await checkBrowserReply(k, rid, fromHex(r.keys_hex), selfDk, reply)).toBeNull();
      }
    });
  }

  it('a reply is refused by a browser that is not on its roster', async () => {
    const reply = { mac: b64(A.reply_mac_hex), sealed: b64(A.reply_sealed_hex) };
    const stranger = new Uint8Array(32).fill(9);
    expect(await checkBrowserReply(await linkKeys(rid, secret), rid, keys, stranger, reply)).toBeNull();
  });

  it('the token is read from a bare token, a pasted link, or neither', () => {
    expect(parseLinkToken(L.token)).toEqual({ rid, secret });
    expect(parseLinkToken(`  https://lem.example/#add-browser=${L.token}\n`)).toEqual({ rid, secret });
    expect(parseLinkToken('lem1_AAAA')).toBeNull();
    expect(parseLinkToken('hello')).toBeNull();
  });
});

describe('adding a browser: the two pages, through a relay', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // The control plane's rid: one hello, one reply, each given once.
  function relay() {
    let hello: LinkHello | null = null;
    let reply: { mac: string; sealed: string } | null = null;
    const r = {
      tamperReply: null as null | ((x: { mac: string; sealed: string }) => { mac: string; sealed: string }),
      tamperHello: null as null | ((x: LinkHello) => LinkHello),
      api: {
        openLink: async () => {},
        linkHello: async () => hello,
        replyLink: async (_: string, mac: string, sealed: string) => {
          reply = r.tamperReply === null ? { mac, sealed } : r.tamperReply({ mac, sealed });
        },
        sendLinkHello: async (_: string, h: LinkHello) => {
          if (hello !== null)
            throw new ProblemError({ type: 'about:blank', title: 'x', status: 409, code: 'conflict' });
          hello = r.tamperHello === null ? h : r.tamperHello(h);
        },
        linkReply: async () => {
          const v = reply;
          reply = null;
          return v;
        },
      },
    };
    return r;
  }

  // Each poll moves the fake clock one step; the signing and sealing between polls is real work,
  // given real time (Date is not faked here) rather than a count of turns a loaded runner outlasts.
  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 40 && !cond(); i++) {
      await vi.advanceTimersByTimeAsync(POLL_MS);
      const end = Date.now() + 250;
      while (!cond() && Date.now() < end) await new Promise((x) => setImmediate(x));
    }
  };
  // For what must not happen: as many polls as until, and the work each would start.
  const settle = async () => {
    for (let i = 0; i < 40; i++) {
      await vi.advanceTimersByTimeAsync(POLL_MS);
      for (let j = 0; j < 40; j++) await new Promise((x) => setImmediate(x));
    }
  };

  async function pages(trustedSuffix = 'u.lem.test') {
    const trustedStore = new MemoryDeviceStore();
    const trusted = new Device('u_1', trustedStore, {
      suffix: trustedSuffix,
      locks: null,
      name: 'Firefox on Linux',
    });
    await trusted.identity();
    await trusted.setPin('m_1', { pub: b64(L.machine.pub_hex), key_version: 1, hostname: 'build-box' });
    const newStore = new MemoryDeviceStore();
    const added = new Device('u_1', newStore, {
      suffix: 'u.lem.test',
      locks: null,
      name: 'Safari on iPhone',
    });
    await added.identity();
    const r = relay();
    const shown = new LinkFlow(r.api, trusted, undefined, { kind: 'browser' });
    const join = new JoinFlow(r.api, added);
    return { trusted, trustedStore, added, newStore, r, shown, join };
  }

  it('shown, pasted, compared and added: both hold one roster, and the new one trusts the machines', async () => {
    const p = await pages();
    await p.shown.start();
    const w = p.shown.snapshot;
    if (w.s !== 'waiting') throw new Error(w.s);
    void p.join.start(w.token);
    await until(() => p.shown.snapshot.s === 'confirm');
    const own = await p.added.identity();
    expect(p.shown.snapshot).toEqual({
      s: 'confirm',
      name: 'Safari on iPhone',
      fingerprint: own.fingerprint,
    });
    // Nothing is added before the person says so.
    expect(must(p.trustedStore.ids.get('u_1')).entries).toHaveLength(1);
    await p.shown.confirm();
    expect(p.shown.snapshot).toMatchObject({ s: 'added', name: 'Safari on iPhone' });
    await until(() => p.join.snapshot.s === 'joined');
    expect(p.join.snapshot).toEqual({ s: 'joined', name: 'Firefox on Linux' });
    const t = must(p.trustedStore.ids.get('u_1'));
    expect(t.entries).toHaveLength(2);
    expect(must(p.newStore.ids.get('u_1')).entries).toEqual(t.entries);
    expect(await p.added.pin('m_1')).toEqual({
      pub: b64(L.machine.pub_hex),
      key_version: 1,
      hostname: 'build-box',
    });
  });

  it("a join whose sealed suffix is not the page's: refused, and the new browser keeps its own roster and pins nothing", async () => {
    // The adding browser was set up under another suffix than the page the new one is on says.
    const p = await pages('apps.other.example');
    const before = must(p.newStore.ids.get('u_1'));
    await p.shown.start();
    const w = p.shown.snapshot;
    if (w.s !== 'waiting') throw new Error(w.s);
    void p.join.start(w.token);
    await until(() => p.shown.snapshot.s === 'confirm');
    await p.shown.confirm();
    await until(() => p.join.snapshot.s !== 'waiting' && p.join.snapshot.s !== 'sending');
    expect(p.join.snapshot).toEqual({ s: 'origin', theirs: 'apps.other.example', here: 'u.lem.test' });
    expect(must(p.newStore.ids.get('u_1')).entries).toEqual(before.entries);
    expect(must(p.newStore.ids.get('u_1')).suffix).toBe('u.lem.test');
    expect(p.newStore.pinned.size).toBe(0);
  });

  it("a browser already set up pastes another's link: it sends no hello, keeps its roster and pins, and says so", async () => {
    const p = await pages();
    const mine = { pub: 'A'.repeat(43), key_version: 1, hostname: 'build-box' };
    await p.added.setPin('m_1', mine);
    const before = must(p.newStore.ids.get('u_1')).entries;
    await p.shown.start();
    const w = p.shown.snapshot;
    if (w.s !== 'waiting') throw new Error(w.s);
    await p.join.start(w.token);
    expect(p.join.snapshot).toEqual({ s: 'set-up' });
    await settle();
    // Nothing reached the other browser: it is still waiting for a hello.
    expect(p.shown.snapshot.s).toBe('waiting');
    expect(must(p.trustedStore.ids.get('u_1')).entries).toHaveLength(1);
    expect(must(p.newStore.ids.get('u_1')).entries).toEqual(before);
    expect(await p.added.pin('m_1')).toEqual(mine);
  });

  it('a hello whose keys the relay swapped: nothing added, no reply', async () => {
    const p = await pages();
    const swapped = must(L.added_browser.refused.find((x) => x.id === 'hello-key-swapped'));
    p.r.tamperHello = (h) => ({ ...h, keys: b64(swapped.keys_hex) });
    await p.shown.start();
    const w = p.shown.snapshot;
    if (w.s !== 'waiting') throw new Error(w.s);
    void p.join.start(w.token);
    await until(() => p.shown.snapshot.s !== 'waiting');
    expect(p.shown.snapshot).toEqual({ s: 'bad' });
    expect(must(p.trustedStore.ids.get('u_1')).entries).toHaveLength(1);
  });

  it('a reply the relay changed: the new browser keeps its own roster and pins nothing', async () => {
    const p = await pages();
    p.r.tamperReply = (x) => {
      const m = decodeBase64Url(x.mac);
      m[0] = must(m[0]) ^ 1;
      return { ...x, mac: encodeBase64Url(m) };
    };
    const before = must(p.newStore.ids.get('u_1')).entries;
    await p.shown.start();
    const w = p.shown.snapshot;
    if (w.s !== 'waiting') throw new Error(w.s);
    void p.join.start(w.token);
    await until(() => p.shown.snapshot.s === 'confirm');
    await p.shown.confirm();
    await until(() => p.join.snapshot.s !== 'waiting' && p.join.snapshot.s !== 'sending');
    expect(p.join.snapshot).toEqual({ s: 'bad' });
    expect(must(p.newStore.ids.get('u_1')).entries).toEqual(before);
    expect(p.newStore.pinned.size).toBe(0);
  });

  it('the machine dialog refuses a browser hello, and the add-browser dialog a machine hello', async () => {
    const p = await pages();
    const asMachine = new LinkFlow(
      { ...p.r.api, linkHello: async () => ({ ...goodHello }) },
      p.trusted,
      () => new Uint8Array(16),
      { kind: 'browser' },
    );
    await asMachine.start();
    await until(() => asMachine.snapshot.s !== 'waiting');
    expect(asMachine.snapshot).toEqual({ s: 'bad' });
    const k = await linkKeys(rid, secret);
    const h = await buildBrowserHello(k, rid, fromHex(L.added_browser.keys_hex), 'x');
    const draws = [rid, secret];
    const asBrowser = new LinkFlow(
      {
        ...p.r.api,
        linkHello: async () => ({
          kind: 'browser',
          keys: b64(L.added_browser.keys_hex),
          mac: encodeBase64Url(h.mac),
          sealed: encodeBase64Url(h.sealed),
        }),
      },
      p.trusted,
      () => draws.shift() ?? new Uint8Array(16),
    );
    await asBrowser.start();
    await until(() => asBrowser.snapshot.s !== 'waiting');
    expect(asBrowser.snapshot).toEqual({ s: 'bad' });
    expect(must(p.trustedStore.ids.get('u_1')).entries).toHaveLength(1);
  });
});
