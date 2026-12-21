// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

/** The device vectors and fakes the device and connection tests share. */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import type { TabJwk } from '@/api/types';
import { Device } from '@/device/device';
import { pad, opInfo, requestHash, replyMessage, OP_REPLY_PLAIN, type OpBinding } from '@/device/operate';
import { MemoryDeviceStore, type MachinePin } from '@/device/store';
import type { OperationDoc, OperationReply } from '@/api/types';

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
  operation: OperationVectors;
};

export interface OperationVectors {
  km_hex: string;
  cp_origin: string;
  machine_id: string;
  key_version: number;
  args_info_hex: string;
  reply_info_hex: string;
  doc: string;
  nonce_hex: string;
  request_b64: string;
  request_hash_hex: string;
  dk_hex: string;
  roster_seq: number;
  roster_head_hex: string;
  ctr: number;
  proof_message_hex: string;
  proof_sig_hex: string;
  reply: string;
  sealed_b64: string;
  reply_message_hex: string;
  machine_pub_hex: string;
  reply_sig_hex: string;
  refused: {
    id: string;
    side: 'request' | 'reply' | 'sig';
    flip: number;
    request_b64?: string;
    sealed_b64?: string;
  }[];
}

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
  const k = deviceVectors.device as Key & { d_hex: string };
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
  const r = deviceVectors.roster;
  const store = new MemoryDeviceStore();
  store.ids.set(userId, {
    keys: { privateKey, publicKey },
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
}

// A browser's public key, as another browser would bring it.
export async function newPub(): Promise<Uint8Array> {
  const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
    'verify',
  ]);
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

// A machine as an operation reaches it: its secret, its key, and what it opens and answers. The
// browser side under test never sees more than the pin.
export class FakeMachine {
  private constructor(
    readonly b: OpBinding,
    readonly km: Uint8Array,
    private readonly key: CryptoKeyPair,
    readonly pin: MachinePin,
  ) {}

  static async make(machineId = 'm_1', cpOrigin = 'https://app.lem.test'): Promise<FakeMachine> {
    const km = crypto.getRandomValues(new Uint8Array(32));
    const key = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const pub = new Uint8Array(await crypto.subtle.exportKey('raw', key.publicKey));
    const pin = { pub: encodeBase64Url(pub), key_version: 1, hostname: 'box', km: encodeBase64Url(km) };
    return new FakeMachine({ cpOrigin, machineId, keyVersion: 1 }, km, key, pin);
  }

  private async aes(label: 'lem-op-args-v1' | 'lem-op-reply-v1'): Promise<CryptoKey> {
    const hk = await crypto.subtle.importKey('raw', this.km, 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: opInfo(label, this.b) },
      hk,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
  }

  async open(requestB64: string): Promise<OperationDoc> {
    const r = decodeBase64Url(requestB64);
    const pt = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: r.slice(0, 12) },
        await this.aes('lem-op-args-v1'),
        r.slice(12),
      ),
    );
    const n = new DataView(pt.buffer).getUint32(0);
    return JSON.parse(new TextDecoder().decode(pt.slice(4, 4 + n))) as OperationDoc;
  }

  // The machine's answer to requestB64, sealed and signed as the engine does; by: another machine's
  // key signs instead.
  async answer(
    requestB64: string,
    reply: OperationReply,
    by?: FakeMachine,
  ): Promise<{ sealed: string; sig: string }> {
    const rqh = await requestHash(decodeBase64Url(requestB64));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: rqh },
        await this.aes('lem-op-reply-v1'),
        pad(new TextEncoder().encode(JSON.stringify(reply)), OP_REPLY_PLAIN),
      ),
    );
    const sealed = new Uint8Array(12 + ct.length);
    sealed.set(iv);
    sealed.set(ct, 12);
    const signer = by ?? this;
    const sig = new Uint8Array(
      await crypto.subtle.sign(
        { name: 'Ed25519' },
        signer.key.privateKey,
        await replyMessage(this.b, rqh, sealed),
      ),
    );
    return { sealed: encodeBase64Url(sealed), sig: encodeBase64Url(sig) };
  }
}
