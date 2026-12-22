// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

/** The sealed vectors and the fake machine the link and operation tests share. */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { decodeBase64Url, encodeBase64Url } from '@lem/runtime/lem-protocol.js';
import type { HeldSecret } from '@/api/operations';
import type {
  HostKey,
  OperationCreateRequest,
  OperationDoc,
  OperationReply,
  SecretCreateRequest,
} from '@/api/types';
import { ascii, concat, sha256, u32 } from '@/machine/codec';
import type { LinkEnrol } from '@/machine/link';
import {
  OP_REPLY_PLAIN,
  opInfo,
  pad,
  replyMessage,
  requestHash,
  secretInfo,
  secretReplyMessage,
  type OpBinding,
} from '@/machine/operate';

export interface LinkRefusal {
  id: string;
  note: string;
  side: 'hello' | 'reply';
  keys_hex: string;
  sealed_hex: string;
  mac_hex: string;
}

export interface LinkWay {
  link?: string;
  k_mac_hex: string;
  k_enc_hex: string;
  hello_nonce_hex: string;
  hello_plaintext: string;
  hello_sealed_hex: string;
  hello_mac_hex: string;
  reply_nonce_hex: string;
  reply_plaintext: string;
  reply_sealed_hex: string;
  reply_mac_hex: string;
  refused: LinkRefusal[];
}

export interface LinkVectors {
  rid_hex: string;
  secret_hex: string;
  token: string;
  hostname: string;
  name: string;
  keys_hex: string;
  enrol: string;
  // The install line's token.
  line: LinkWay;
  // The link a machine shows.
  shown: LinkWay;
}

export interface SecretVectors {
  km_hex: string;
  epoch: number;
  cp_origin: string;
  machine_id: string;
  key_version: number;
  epk_d_hex: string;
  epk_hex: string;
  rqh_hex: string;
  machine_epk_d_hex: string;
  machine_epk_hex: string;
  info_hex: string;
  key_hex: string;
  nonce_hex: string;
  sealed_b64: string;
  reply_message_hex: string;
  machine_pub_hex: string;
  reply_sig_hex: string;
  refused: { id: string; note: string; sealed_b64?: string; epoch?: number; flip: number }[];
}

export interface OperationVectors {
  km_hex: string;
  cp_origin: string;
  machine_id: string;
  key_version: number;
  epoch: number;
  args_info_hex: string;
  reply_info_hex: string;
  args_key_hex: string;
  reply_key_hex: string;
  doc: string;
  nonce_hex: string;
  request_b64: string;
  request_hash_hex: string;
  reply: string;
  reply_nonce_hex: string;
  sealed_b64: string;
  reply_message_hex: string;
  machine_pub_hex: string;
  reply_sig_hex: string;
  refused: {
    id: string;
    note: string;
    side: 'request' | 'reply' | 'sig';
    flip: number;
    request_b64?: string;
    sealed_b64?: string;
  }[];
}

export interface LockBoxVectors {
  cp_origin: string;
  machine_id: string;
  key_version: number;
  lock_key_d_hex: string;
  lock_key_hex: string;
  shown: { plain_hex: string; sealed_hex: string };
  take: { plain_hex: string; sealed_hex: string };
  epk_d_hex: string;
  from: number;
  request_hex: string;
  report: { plain_hex: string; sealed_hex: string };
  report_message_hex: string;
  machine_pub_hex: string;
  report_sig_hex: string;
}

export const sealedVectors = JSON.parse(
  readFileSync(resolve(process.cwd(), '../../protocol/sealed-v1-vectors.json'), 'utf8'),
) as { link: LinkVectors; operation: OperationVectors; secret: SecretVectors; lock: LockBoxVectors };

export const fromHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
export const toHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');

export function must<T>(v: T | undefined | null, what = 'a value'): T {
  if (v === undefined || v === null) throw new Error(`no ${what}`);
  return v;
}

// A machine as an operation reaches it: its secret, its key, and what it opens and answers. The
// browser side under test never sees more than the key the control plane names (hostKey), and the
// secret only as the machine hands it over (answerSecret).
export class FakeMachine {
  private constructor(
    readonly b: OpBinding,
    readonly km: Uint8Array,
    private readonly key: CryptoKeyPair,
    readonly hostKey: HostKey,
  ) {}

  static async make(machineId = 'm_1', cpOrigin = 'https://app.lem.test', epoch = 1): Promise<FakeMachine> {
    const km = crypto.getRandomValues(new Uint8Array(32));
    const key = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const pub = new Uint8Array(await crypto.subtle.exportKey('raw', key.publicKey));
    return new FakeMachine({ cpOrigin, machineId, keyVersion: 1, epoch }, km, key, {
      pub: encodeBase64Url(pub),
      key_version: 1,
    });
  }

  /** The same machine once it made a new secret. */
  renewed(): FakeMachine {
    const b = { ...this.b, epoch: this.b.epoch + 1 };
    return new FakeMachine(b, crypto.getRandomValues(new Uint8Array(32)), this.key, this.hostKey);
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

  // The secret as a page holds it once it asked for it: for tests that are not about the asking.
  async held(): Promise<HeldSecret> {
    const key = await crypto.subtle.importKey('raw', this.km, 'HKDF', false, ['deriveKey']);
    return {
      key,
      epoch: this.b.epoch,
      pub: decodeBase64Url(this.hostKey.pub),
      keyVersion: this.hostKey.key_version,
    };
  }

  // The document a request carries, not_after included.
  async open(requestB64: string): Promise<OperationDoc & { not_after: number }> {
    const r = decodeBase64Url(requestB64);
    const pt = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: r.slice(0, 12) },
        await this.aes('lem-op-args-v1'),
        r.slice(12),
      ),
    );
    const n = new DataView(pt.buffer).getUint32(0);
    return JSON.parse(new TextDecoder().decode(pt.slice(4, 4 + n))) as OperationDoc & { not_after: number };
  }

  async sign(msg: Uint8Array, by?: FakeMachine): Promise<string> {
    const signer = by ?? this;
    return encodeBase64Url(
      new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, signer.key.privateKey, msg)),
    );
  }

  // The machine's answer to req, sealed and signed as the engine does. by: another machine's key
  // signs instead; forRequest: the signature names another request; plain: these bytes are sealed
  // instead of the reply.
  async answer(
    req: Pick<OperationCreateRequest, 'request'>,
    reply: OperationReply,
    opts: { by?: FakeMachine; forRequest?: Uint8Array; plain?: Uint8Array } = {},
  ): Promise<{ sealed: string; sig: string }> {
    const rqh = await requestHash(decodeBase64Url(req.request));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: rqh },
        await this.aes('lem-op-reply-v1'),
        pad(opts.plain ?? new TextEncoder().encode(JSON.stringify(reply)), OP_REPLY_PLAIN),
      ),
    );
    const sealed = new Uint8Array(12 + ct.length);
    sealed.set(iv);
    sealed.set(ct, 12);
    const sig = await this.sign(await replyMessage(this.b, opts.forRequest ?? rqh, sealed), opts.by);
    return { sealed: encodeBase64Url(sealed), sig };
  }

  // The machine's secret sealed to the request's key and signed, as the engine answers a secret
  // request. epoch, by, sealEpoch: another epoch named, signer, or epoch sealed under.
  async answerSecret(
    req: Pick<SecretCreateRequest, 'epk'>,
    opts: { epoch?: number; by?: FakeMachine; sealEpoch?: number } = {},
  ): Promise<{ sealed: string; epoch: number; sig: string }> {
    const epk = decodeBase64Url(req.epk);
    const peer = await crypto.subtle.importKey('raw', epk, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const mine = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
      'deriveBits',
    ])) as CryptoKeyPair;
    const mepk = new Uint8Array(await crypto.subtle.exportKey('raw', mine.publicKey));
    const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, mine.privateKey, 256);
    const hk = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
    const aes = await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: secretInfo(this.b, epk, mepk) },
      hk,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt'],
    );
    const epoch = opts.epoch ?? this.b.epoch;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: u32(opts.sealEpoch ?? epoch) },
        aes,
        this.km,
      ),
    );
    const sealed = new Uint8Array(65 + 12 + ct.length);
    sealed.set(mepk);
    sealed.set(iv, 65);
    sealed.set(ct, 77);
    const sig = await this.sign(await secretReplyMessage(this.b, epoch, epk, sealed), opts.by);
    return { sealed: encodeBase64Url(sealed), epoch, sig };
  }
}

// The machine's side of a reply to a machine not enrolled yet, as the Go engine reads it: sealed
// under the initiator label, its MAC over the keys the machine sent, exactly name and enrol. Null
// for anything else. The vectors check it agrees with Go.
export async function machineReadsEnrolReply(
  k: { mac: CryptoKey; enc: CryptoKey },
  rid: Uint8Array,
  keys: Uint8Array,
  reply: { mac: Uint8Array; sealed: Uint8Array },
): Promise<{ name: string; enrol: LinkEnrol } | null> {
  const msg = concat([ascii('lem-link-v1 initiator'), rid, keys, await sha256(reply.sealed)]);
  if (!(await crypto.subtle.verify('HMAC', k.mac, reply.mac, msg))) return null;
  // Only a machine not enrolled yet takes a reply: keys end in an empty id and version 0.
  if (keys.length !== 32 + 2 + 4 || keys.subarray(32).some((b) => b !== 0)) return null;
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
  if (Object.keys(o).join() !== 'name,enrol' || typeof o.name !== 'string') return null;
  const e = o.enrol as Record<string, unknown>;
  if (typeof e !== 'object' || e === null) return null;
  const members = 'machine_id,key_version,owner,tenant';
  if (![members, `${members},lock`].includes(Object.keys(e).join())) return null;
  if ('lock' in e) {
    const l = e.lock as Record<string, unknown>;
    if (Object.keys(l).join() !== 'lock_id,head') return null;
    for (const v of Object.values(l)) if (typeof v !== 'string' || v.length !== 43) return null;
  }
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
  return { name: o.name, enrol };
}
