// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// An operation as this page sends it and takes its answer. The request is sealed under the
// machine's secret and is always one size, so neither its bytes nor its length tell the relay
// what it asks; the machine's signature binds its sealed answer to the very request it answers.
// The secret comes from the machine, sealed to a key this page made for the one request, under a
// permit the control plane binds to that key. Each must match the engine's encoder byte for byte.

import { encodeDomain, encodeStr16, validateOrigin, verifyEd25519 } from '@lem/runtime/lem-protocol.js';
import { concat, exact, sha256, u32 } from './codec';

export const OP_REQUEST_PLAIN = 8192;
export const OP_REPLY_PLAIN = 32768;
const NONCE = 12;
const TAG = 16;
export const OP_REQUEST_LEN = NONCE + OP_REQUEST_PLAIN + TAG;
export const OP_REPLY_LEN = NONCE + OP_REPLY_PLAIN + TAG;
export const MACHINE_SECRET_LEN = 32;

// The machine and control plane a request for the machine's secret is for.
export interface SecretBinding {
  cpOrigin: string;
  machineId: string;
  keyVersion: number;
}

// The machine and control plane an operation is for, and which of the machine's secrets it is
// sealed under: every key and signed message carries it.
export interface OpBinding extends SecretBinding {
  epoch: number;
}

function secretBinding(b: SecretBinding): Uint8Array {
  validateOrigin(b.cpOrigin);
  if (!Number.isInteger(b.keyVersion) || b.keyVersion < 1) throw new Error('key_version below 1');
  return concat([encodeStr16(b.cpOrigin), encodeStr16(b.machineId), u32(b.keyVersion)]);
}

function binding(b: OpBinding): Uint8Array {
  if (!Number.isInteger(b.epoch) || b.epoch < 1) throw new Error('epoch below 1');
  return concat([secretBinding(b), u32(b.epoch)]);
}

export function opInfo(label: 'lem-op-args-v1' | 'lem-op-reply-v1', b: OpBinding): Uint8Array {
  return concat([encodeDomain(label), binding(b)]);
}

export interface OpKeys {
  args: CryptoKey;
  reply: CryptoKey;
}

// Neither key can be exported, and each does one thing: the request key only seals, the reply key
// only opens. km: the machine's secret as this browser holds it, a key nothing can export; bytes
// only in the shared vectors.
export async function opKeys(km: CryptoKey | Uint8Array, b: OpBinding): Promise<OpKeys> {
  const hk =
    km instanceof Uint8Array
      ? await crypto.subtle.importKey('raw', exact(km, MACHINE_SECRET_LEN, 'machine secret'), 'HKDF', false, [
          'deriveKey',
        ])
      : km;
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

// What the machine signs over its answer: the request it answers and the answer's bytes.
export async function replyMessage(b: OpBinding, rqh: Uint8Array, sealed: Uint8Array): Promise<Uint8Array> {
  return concat([
    encodeDomain('lem-sealed-reply-v2'),
    binding(b),
    exact(rqh, 32, 'request hash'),
    await sha256(sealed),
  ]);
}

// The reply's plaintext, only when the machine key signed these sealed bytes as the answer to this
// very request; null for anything else.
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

// The machine's secret, asked of the machine itself: this page makes a P-256 key pair for the one
// request, which the permit binds; the machine seals the secret to it and signs the answer. The
// secret is unwrapped straight into a key nothing can export, so it never exists here as bytes.
export const SECRET_KEY_LEN = 65;
export const SECRET_SEALED_LEN = SECRET_KEY_LEN + NONCE + MACHINE_SECRET_LEN + TAG;

export async function secretRequestHash(epk: Uint8Array): Promise<Uint8Array> {
  return sha256(concat([encodeDomain('lem-secret-request-v1'), exact(epk, SECRET_KEY_LEN, 'epk')]));
}

export async function secretReplyMessage(
  b: SecretBinding,
  epoch: number,
  epk: Uint8Array,
  sealed: Uint8Array,
): Promise<Uint8Array> {
  return concat([
    encodeDomain('lem-secret-reply-v2'),
    secretBinding(b),
    u32(epoch),
    exact(epk, SECRET_KEY_LEN, 'epk'),
    await sha256(sealed),
  ]);
}

export function secretInfo(b: SecretBinding, epk: Uint8Array, machineEpk: Uint8Array): Uint8Array {
  return concat([
    encodeDomain('lem-secret-v1'),
    secretBinding(b),
    exact(epk, SECRET_KEY_LEN, 'epk'),
    exact(machineEpk, SECRET_KEY_LEN, 'machine epk'),
  ]);
}

// One request's key pair: the private half only derives, and nothing exports it.
export async function secretKeyPair(): Promise<{ priv: CryptoKey; epk: Uint8Array }> {
  const kp = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, [
    'deriveBits',
  ])) as CryptoKeyPair;
  return { priv: kp.privateKey, epk: new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)) };
}

// The machine's secret as a key that derives the operation keys and nothing else, and cannot be
// exported; null unless the machine key signed this answer to this request's key, and it opens with
// that key under the epoch signed.
export async function openSecret(
  b: SecretBinding,
  machinePub: Uint8Array,
  priv: CryptoKey,
  epk: Uint8Array,
  epoch: number,
  sealed: Uint8Array,
  sig: Uint8Array,
): Promise<CryptoKey | null> {
  if (sealed.length !== SECRET_SEALED_LEN || !Number.isInteger(epoch) || epoch < 1 || epoch > 0xffffffff)
    return null;
  try {
    if (!(await verifyEd25519(machinePub, await secretReplyMessage(b, epoch, epk, sealed), sig))) return null;
    const machineEpk = sealed.slice(0, SECRET_KEY_LEN);
    const peer = await crypto.subtle.importKey(
      'raw',
      machineEpk,
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      [],
    );
    const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, priv, 256);
    const hk = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
    const wrap = await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: secretInfo(b, epk, machineEpk) },
      hk,
      { name: 'AES-GCM', length: 256 },
      false,
      ['unwrapKey'],
    );
    return await crypto.subtle.unwrapKey(
      'raw',
      sealed.slice(SECRET_KEY_LEN + NONCE),
      wrap,
      {
        name: 'AES-GCM',
        iv: sealed.slice(SECRET_KEY_LEN, SECRET_KEY_LEN + NONCE),
        additionalData: u32(epoch),
      },
      'HKDF',
      false,
      ['deriveKey'],
    );
  } catch {
    return null;
  }
}
