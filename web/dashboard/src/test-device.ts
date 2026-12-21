// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

/** The device vectors and fakes the device and connection tests share. */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import { ascii, concat, sha256 } from '@/device/codec';
import type { LinkEnrol } from '@/device/link';
import { entryJson, entryMessage, verifyRoster } from '@/device/roster';
import { boxesFor, boxPublic, newAccountKey, newBoxKey } from '@/device/account';
import type { TabJwk } from '@/api/types';
import { ProblemError } from '@/api/client';
import { Device, signP1363, type RosterAck } from '@/device/device';
import { MemoryDeviceStore } from '@/device/store';

export interface Proof {
  id: string;
  cp_origin: string;
  cid: string;
  machine_id: string;
  key_version: number;
  permit: string;
  res: string;
  act: 'terminal.attach' | 'app.open';
  fp_h_hex: string;
  fp_b_hex: string;
  dk_hex: string;
  roster_seq: number;
  roster_head_hex: string;
  message_hex: string;
  pub_hex: string;
  sig_hex: string;
  ok: boolean;
}

export interface Key {
  pub_hex: string;
  dk_hex: string;
  fingerprint: string;
  box_pub_hex: string;
}

export const deviceVectors = JSON.parse(
  readFileSync(resolve(process.cwd(), '../../protocol/device-v1-vectors.json'), 'utf8'),
) as {
  device: Key;
  other_device: Key;
  roster: {
    root_hex: string;
    entry_json: string;
    message_hex: string;
    sig_hex: string;
    hash_hex: string;
    refused: { id: string; entry_json: string }[];
    add: { entry_json: string; message_hex: string; sig_hex: string; hash_hex: string };
    chain_refused: { id: string; entries_json: string[] }[];
    offer_head: {
      id: string;
      entries_json: string[];
      roster_seq: number;
      roster_head_hex: string;
      ok: boolean;
    }[];
  };
  proofs: Proof[];
  delegation: Delegation;
  link: LinkVectors;
};

// A browser's delegation to a resource's own tab; signed by deviceVectors.device.
export interface Delegation {
  tab_d_hex: string;
  tab_pub_hex: string;
  jwk_x: string;
  jwk_y: string;
  jkt_hex: string;
  o_hex: string;
  binding_hex: string;
  cp_origin: string;
  t_origin: string;
  machine_id: string;
  res: string;
  not_after_ms: number;
  dk_hex: string;
  roster_seq: number;
  roster_head_hex: string;
  message_hex: string;
  sig_hex: string;
  dg: string;
  proof_sig_hex: string;
}

// The vectors' signing browser as a Device: its key, and its roster of one.
export async function vectorDevice(
  userId = 'u_1',
  suffix = 'u.lem.test',
): Promise<{ device: Device; store: MemoryDeviceStore }> {
  const k = deviceVectors.device as Key & { d_hex: string; box_d_hex: string };
  const pub = fromHex(k.pub_hex);
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    x: encodeBase64Url(pub.slice(1, 33)),
    y: encodeBase64Url(pub.slice(33, 65)),
  };
  const alg = { name: 'ECDSA', namedCurve: 'P-256' };
  const privateKey = await crypto.subtle.importKey(
    'jwk',
    { ...jwk, d: encodeBase64Url(fromHex(k.d_hex)) },
    alg,
    false,
    ['sign'],
  );
  const publicKey = await crypto.subtle.importKey('jwk', jwk, alg, true, ['verify']);
  const boxPub = fromHex(k.box_pub_hex);
  const boxJwk = {
    kty: 'EC',
    crv: 'P-256',
    x: encodeBase64Url(boxPub.slice(1, 33)),
    y: encodeBase64Url(boxPub.slice(33, 65)),
  };
  const ecdh = { name: 'ECDH', namedCurve: 'P-256' };
  const box = {
    privateKey: await crypto.subtle.importKey(
      'jwk',
      { ...boxJwk, d: encodeBase64Url(fromHex(k.box_d_hex)) },
      ecdh,
      false,
      ['deriveBits'],
    ),
    publicKey: await crypto.subtle.importKey('jwk', boxJwk, ecdh, true, []),
  };
  const r = deviceVectors.roster;
  const store = new MemoryDeviceStore();
  store.ids.set(userId, {
    keys: { privateKey, publicKey },
    box,
    entries: [r.entry_json],
    root: fromHex(r.root_hex),
    seq: 0,
    head: fromHex(r.hash_hex),
    suffix,
  });
  return { device: new Device(userId, store, { suffix, locks: null, name: 'Firefox on Linux' }), store };
}

// The vectors' tab key: its private half, and its public JWK.
export async function vectorTabKey(): Promise<{ key: CryptoKey; pub: CryptoKey; jwk: TabJwk }> {
  const v = deviceVectors.delegation;
  const jwk: TabJwk = { kty: 'EC', crv: 'P-256', x: v.jwk_x, y: v.jwk_y };
  const alg = { name: 'ECDSA', namedCurve: 'P-256' };
  const key = await crypto.subtle.importKey(
    'jwk',
    { ...jwk, d: encodeBase64Url(fromHex(v.tab_d_hex)) },
    alg,
    false,
    ['sign'],
  );
  const pub = await crypto.subtle.importKey('jwk', jwk, alg, true, ['verify']);
  return { key, pub, jwk };
}

export const fromHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
export const toHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');

// A lock manager as navigator.locks is: one holder of a name at a time, in order.
export function fakeLocks() {
  const tails = new Map<string, Promise<unknown>>();
  const names: string[] = [];
  return {
    names,
    request: <T>(name: string, fn: () => Promise<T>): Promise<T> => {
      names.push(name);
      const prev = tails.get(name) ?? Promise.resolve();
      const run = prev.then(fn, fn);
      tails.set(
        name,
        run.catch(() => {}),
      );
      return run;
    },
  } as unknown as Pick<LockManager, 'request'> & { names: string[] };
}

export interface LinkVectors {
  rid_hex: string;
  secret_hex: string;
  token: string;
  k_mac_hex: string;
  k_enc_hex: string;
  hostname: string;
  machine: {
    pub_hex: string;
    machine_id: string;
    key_version: number;
    keys_hex: string;
    nonce_hex: string;
    plaintext: string;
    sealed_hex: string;
    mac_hex: string;
  };
  browser: { name: string; nonce_hex: string; plaintext: string; sealed_hex: string; mac_hex: string };
  refused: {
    id: string;
    side: 'machine' | 'browser';
    keys_hex: string;
    sealed_hex: string;
    mac_hex: string;
  }[];
  added_browser: {
    name: string;
    keys_hex: string;
    hello_nonce_hex: string;
    hello_plaintext: string;
    hello_sealed_hex: string;
    hello_mac_hex: string;
    reply_nonce_hex: string;
    reply_plaintext: string;
    reply_sealed_hex: string;
    reply_mac_hex: string;
    refused: { id: string; side: 'hello' | 'reply'; keys_hex: string; sealed_hex: string; mac_hex: string }[];
  };
  // A machine not enrolled yet that showed its own link: shown keys, and a reply naming its
  // enrollment.
  enrolling_machine: {
    link: string;
    k_mac_hex: string;
    k_enc_hex: string;
    keys_hex: string;
    hello_nonce_hex: string;
    hello_plaintext: string;
    hello_sealed_hex: string;
    hello_mac_hex: string;
    reply_nonce_hex: string;
    reply_plaintext: string;
    reply_sealed_hex: string;
    reply_mac_hex: string;
    refused: { id: string; side: 'hello' | 'reply'; keys_hex: string; sealed_hex: string; mac_hex: string }[];
  };
}

// A browser's public key, as another browser would bring it.
export async function newPub(): Promise<Uint8Array> {
  const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
    'verify',
  ]);
  return new Uint8Array(await crypto.subtle.exportKey('raw', k.publicKey));
}

// A browser's box key, as another browser would bring it.
export async function newBox(): Promise<Uint8Array> {
  const k = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.exportKey('raw', k.publicKey));
}

// The same browser's key and roster in a store of its own: a roster grown there is another
// branch of this one, as a tab of a profile that went its own way would make.
export function branch(store: MemoryDeviceStore, userId = 'u_1'): Device {
  const id = must(store.ids.get(userId), 'stored identity');
  const other = new MemoryDeviceStore();
  other.ids.set(userId, { ...id, entries: [...id.entries] });
  return new Device(userId, other, { suffix: 'u.lem.test', locks: null, name: 'Firefox on Linux' });
}

export function must<T>(v: T | undefined | null, what = 'a value'): T {
  if (v === undefined || v === null) throw new Error(`no ${what}`);
  return v;
}

// The machine's side of a reply to a machine not enrolled yet, as the Go engine reads it
// (internal/protocol/link.go openReply): sealed under the initiator label, its MAC over the
// roster's head and the browser's key name, exactly name, dk, roster, floors and enrol. Null for
// anything else. The vectors check it agrees with Go.
export async function machineReadsEnrolReply(
  k: { mac: CryptoKey; enc: CryptoKey },
  rid: Uint8Array,
  keys: Uint8Array,
  reply: { mac: Uint8Array; sealed: Uint8Array },
): Promise<{ name: string; dk: string; enrol: LinkEnrol } | null> {
  let text: string;
  try {
    const pt = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: reply.sealed.subarray(0, 12),
        additionalData: concat([ascii('lem-link-v1 initiator'), rid]),
      },
      k.enc,
      reply.sealed.subarray(12),
    );
    text = new TextDecoder('utf-8', { fatal: true }).decode(pt);
  } catch {
    return null;
  }
  const o = JSON.parse(text) as Record<string, unknown>;
  if (Object.keys(o).join() !== 'name,dk,roster,floors,enrol') return null;
  const e = o.enrol as Record<string, unknown>;
  if (typeof e !== 'object' || e === null || Object.keys(e).join() !== 'machine_id,key_version,owner,tenant')
    return null;
  const enrol = e as unknown as LinkEnrol;
  if (
    typeof enrol.machine_id !== 'string' ||
    enrol.machine_id === '' ||
    !Number.isInteger(enrol.key_version) ||
    enrol.key_version < 1 ||
    typeof enrol.owner !== 'string' ||
    enrol.owner === '' ||
    typeof enrol.tenant !== 'string' ||
    enrol.tenant === ''
  )
    return null;
  let head;
  try {
    head = await verifyRoster((o.roster as unknown[]).map((x) => JSON.stringify(x)));
  } catch {
    return null;
  }
  const dk = decodeBase64Url(o.dk as string);
  const seq = new Uint8Array(4);
  new DataView(seq.buffer).setUint32(0, head.seq);
  const msg = concat([
    ascii('lem-link-v1 initiator'),
    rid,
    keys,
    head.root,
    seq,
    head.hash,
    dk,
    await sha256(reply.sealed),
  ]);
  if (!(await crypto.subtle.verify('HMAC', k.mac, reply.mac, msg))) return null;
  return { name: o.name as string, dk: o.dk as string, enrol };
}

// The control plane's slot as it keeps it: one chain, written only over the version read.
export function slotOf() {
  const s = {
    version: 0,
    entries: [] as string[],
    // The machines' signed heads, as the control plane stores and serves them.
    acks: [] as RosterAck[],
    roster: () =>
      Promise.resolve({
        version: s.version,
        ...(s.entries.length > 0 ? { entries: [...s.entries] } : {}),
        ...(s.acks.length > 0 ? { acks: [...s.acks] } : {}),
      }),
    // Whether the session signed in again recently: a replace asks it.
    fresh: false,
    putRoster: (v: number, e: string[], replace = false) => {
      if (replace && !s.fresh)
        return Promise.reject(
          new ProblemError({
            type: 'about:blank',
            title: 'Recent sign-in required',
            status: 401,
            code: 'reauth_required',
          }),
        );
      if (v !== s.version)
        return Promise.resolve({ kind: 'conflict' as const, version: s.version, entries: [...s.entries] });
      s.version++;
      s.entries = [...e];
      return Promise.resolve({ kind: 'stored' as const, version: s.version });
    },
  };
  return s;
}

// Two browsers of one account, linked as the ceremony links them, sharing the slot.
export async function account(slot = slotOf()) {
  const aStore = new MemoryDeviceStore();
  const a = new Device('u_1', aStore, { suffix: 'u.lem.test', locks: null, name: 'Firefox on Linux', slot });
  const bStore = new MemoryDeviceStore();
  const b = new Device('u_1', bStore, { suffix: 'u.lem.test', locks: null, name: 'Safari on iPhone', slot });
  const bid = await b.identity();
  const t = await a.addBrowser(bid.pub, bid.boxPub, 'Safari on iPhone');
  await b.joinRoster(t.entries, [], 'u.lem.test');
  if ((await b.sync()) !== 'ok') throw new Error('the second browser did not join');
  return { a, b, aStore, bStore, slot, bid: await b.current(), aid: await a.current() };
}

// What the control plane can make on its own: a first entry under the account's root, signed by a
// key of its own that it lists as the account's only browser. Valid by itself; it connects to no
// browser's chain.
export async function forgedRoster(root: Uint8Array): Promise<string[]> {
  const keys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const sig = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
  const dev = { sig, box: await boxPublic(await newBoxKey()) };
  const e = {
    root,
    seq: 0,
    prev: new Uint8Array(32),
    op: 'add' as const,
    devices: [dev],
    epoch: 0,
    boxes: await boxesFor(newAccountKey(), [dev], root, 0),
    by: await sha256(sig),
  };
  return [entryJson({ ...e, sig: await signP1363(keys.privateKey, await entryMessage(e)) })];
}
