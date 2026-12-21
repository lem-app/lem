// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// An operation as this browser sends it and takes its answer. The control plane relays both and
// can read neither: the request is sealed under the machine's secret, which only the machine and
// the browsers that linked it hold, and is always one size, so its length says nothing of what it
// asks. This browser's signature binds the sealed bytes to this machine and to a counter the machine
// takes once; the machine's signature binds its sealed answer to the request it answers. Each must
// match the engine's encoder byte for byte.

import { encodeDomain, encodeStr16, validateOrigin, verifyEd25519 } from '@lem/runtime/lem-protocol.js';
import { concat, exact, sha256, u32, u64 } from './codec';

export const OP_REQUEST_PLAIN = 8192;
export const OP_REPLY_PLAIN = 32768;
const NONCE = 12;
const TAG = 16;
export const OP_REQUEST_LEN = NONCE + OP_REQUEST_PLAIN + TAG;
export const OP_REPLY_LEN = NONCE + OP_REPLY_PLAIN + TAG;
export const MACHINE_SECRET_LEN = 32;

// The machine and control plane an operation is for: every key and signed message carries it.
export interface OpBinding {
  cpOrigin: string;
  machineId: string;
  keyVersion: number;
}

function binding(b: OpBinding): Uint8Array {
  validateOrigin(b.cpOrigin);
  if (!Number.isInteger(b.keyVersion) || b.keyVersion < 1) throw new Error('key_version below 1');
  return concat([encodeStr16(b.cpOrigin), encodeStr16(b.machineId), u32(b.keyVersion)]);
}

export function opInfo(label: 'lem-op-args-v1' | 'lem-op-reply-v1', b: OpBinding): Uint8Array {
  return concat([encodeDomain(label), binding(b)]);
}

export interface OpKeys {
  args: CryptoKey;
  reply: CryptoKey;
}

// Neither key can be exported, and each does one thing: the request key only seals, the reply key
// only opens.
export async function opKeys(km: Uint8Array, b: OpBinding): Promise<OpKeys> {
  const hk = await crypto.subtle.importKey(
    'raw',
    exact(km, MACHINE_SECRET_LEN, 'machine secret'),
    'HKDF',
    false,
    ['deriveKey'],
  );
  const derive = (label: 'lem-op-args-v1' | 'lem-op-reply-v1', use: KeyUsage) =>
    crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: opInfo(label, b) },
      hk,
      { name: 'AES-GCM', length: 256 },
      false,
      [use],
    );
  return {
    args: await derive('lem-op-args-v1', 'encrypt'),
    reply: await derive('lem-op-reply-v1', 'decrypt'),
  };
}

// u32 length ‖ doc ‖ zeros to n.
export function pad(doc: Uint8Array, n: number): Uint8Array<ArrayBuffer> {
  if (doc.length > n - 4) throw new Error('the operation is too large');
  const out = new Uint8Array(n);
  out.set(u32(doc.length), 0);
  out.set(doc, 4);
  return out;
}

// Strict: the length must fit and every byte after it be zero.
export function unpad(b: Uint8Array): Uint8Array {
  if (b.length < 4) throw new Error('padded value too short');
  const n = new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(0);
  if (n > b.length - 4) throw new Error('padded length out of range');
  for (let i = 4 + n; i < b.length; i++) if (b[i] !== 0) throw new Error('padding not zero');
  return b.slice(4, 4 + n);
}

export async function sealRequest(key: CryptoKey, doc: Uint8Array, nonce?: Uint8Array): Promise<Uint8Array> {
  const iv = nonce ?? crypto.getRandomValues(new Uint8Array(NONCE));
  exact(iv, NONCE, 'nonce');
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: new Uint8Array(iv) }, key, pad(doc, OP_REQUEST_PLAIN)),
  );
  return concat([iv, ct]);
}

export async function requestHash(request: Uint8Array): Promise<Uint8Array> {
  return sha256(concat([encodeDomain('lem-op-request-v1'), request]));
}

export interface OpProofFields extends OpBinding {
  requestHash: Uint8Array;
  dk: Uint8Array;
  rosterSeq: number;
  head: Uint8Array;
  ctr: number;
}

export function opProofMessage(f: OpProofFields): Uint8Array {
  if (f.ctr < 1) throw new Error('counter below 1');
  return concat([
    encodeDomain('lem-op-device-v1'),
    binding(f),
    exact(f.requestHash, 32, 'request hash'),
    exact(f.dk, 32, 'dk'),
    u32(f.rosterSeq),
    exact(f.head, 32, 'roster head'),
    u64(f.ctr),
  ]);
}

export async function replyMessage(b: OpBinding, rqh: Uint8Array, sealed: Uint8Array): Promise<Uint8Array> {
  return concat([
    encodeDomain('lem-sealed-reply-v1'),
    binding(b),
    exact(rqh, 32, 'request hash'),
    await sha256(sealed),
  ]);
}

// The reply's plaintext, only when the pinned machine key signed these sealed bytes as the answer
// to this very request; null for anything else, the control plane's own word above all.
export async function openReply(
  b: OpBinding,
  machinePub: Uint8Array,
  key: CryptoKey,
  rqh: Uint8Array,
  sealed: Uint8Array,
  sig: Uint8Array,
): Promise<Uint8Array | null> {
  if (sealed.length !== OP_REPLY_LEN) return null;
  if (!(await verifyEd25519(machinePub, await replyMessage(b, rqh, sealed), sig))) return null;
  return openSealedReply(key, rqh, sealed);
}

// Decryption alone: openReply checks the signature first.
export async function openSealedReply(
  key: CryptoKey,
  rqh: Uint8Array,
  sealed: Uint8Array,
): Promise<Uint8Array | null> {
  if (sealed.length !== OP_REPLY_LEN) return null;
  try {
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: sealed.slice(0, NONCE), additionalData: new Uint8Array(rqh) },
      key,
      sealed.slice(NONCE),
    );
    return unpad(new Uint8Array(pt));
  } catch {
    return null;
  }
}
