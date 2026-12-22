// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What this browser and a machine tell each other about Lock, sealed so that the control plane that
// relays it does not read it. That is privacy and no proof: what is inside counts by its own
// signatures.

import { encodeDomain, encodeStr16, validateOrigin, verifyEd25519 } from '@lem/runtime/lem-protocol.js';
import type { SecretBinding } from '@/machine/operate';
import { concat, LockError, sha256, u32 } from './codec';

const KEY = 65;
const NONCE = 12;
const TAG = 16;

export type Use = 'lem-lock-shown-v1' | 'lem-lock-take-v1' | 'lem-lock-answer-v1';

const curve = { name: 'ECDH', namedCurve: 'P-256' };

function binding(b: SecretBinding): Uint8Array {
  try {
    validateOrigin(b.cpOrigin);
  } catch {
    throw new LockError('binding');
  }
  if (!Number.isInteger(b.keyVersion) || b.keyVersion < 1 || b.keyVersion > 0xffffffff)
    throw new LockError('binding');
  return concat(encodeStr16(b.cpOrigin), encodeStr16(b.machineId), u32(b.keyVersion));
}

// one: the one-time key. mine is the private half of whichever of the two the other side is not.
async function boxKey(
  use: Use,
  b: SecretBinding,
  mine: CryptoKey,
  to: Uint8Array,
  one: Uint8Array,
  of: 'to' | 'one',
) {
  const peer = await crypto.subtle.importKey('raw', new Uint8Array(of === 'to' ? to : one), curve, false, []);
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, mine, 256);
  const hk = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const info = new Uint8Array(concat(encodeDomain(use), binding(b), to, one));
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info },
    hk,
    { name: 'AES-GCM', length: 256 },
    false,
    [of === 'to' ? 'encrypt' : 'decrypt'],
  );
}

// A key pair for one box or one request; nothing exports its private half.
export async function onceKey(): Promise<{ priv: CryptoKey; pub: Uint8Array }> {
  const kp = await crypto.subtle.generateKey(curve, false, ['deriveBits']);
  return { priv: kp.privateKey, pub: new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)) };
}

export async function sealBox(
  use: Use,
  b: SecretBinding,
  to: Uint8Array,
  plain: Uint8Array,
): Promise<Uint8Array> {
  const { priv, pub } = await onceKey();
  const key = await boxKey(use, b, priv, to, pub, 'to');
  const iv = crypto.getRandomValues(new Uint8Array(NONCE));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new Uint8Array(plain));
  return concat(pub, iv, new Uint8Array(ct));
}

// to is priv's own public key. Null for anything that does not open.
export async function openBox(
  use: Use,
  b: SecretBinding,
  priv: CryptoKey,
  to: Uint8Array,
  sealed: Uint8Array,
): Promise<Uint8Array | null> {
  if (sealed.length < KEY + NONCE + TAG) return null;
  try {
    const key = await boxKey(use, b, priv, to, sealed.slice(0, KEY), 'one');
    const iv = sealed.slice(KEY, KEY + NONCE);
    return new Uint8Array(
      await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, sealed.slice(KEY + NONCE)),
    );
  } catch {
    return null;
  }
}

// What a lock.request carries: from is the last sequence number this browser holds, take a sealed
// lock_take or nothing.
export const lockRequest = (
  once: Uint8Array,
  from: number,
  take: Uint8Array = new Uint8Array(),
): Uint8Array => concat(once, u32(from), take);

export async function reportMessage(
  b: SecretBinding,
  request: Uint8Array,
  sealed: Uint8Array,
): Promise<Uint8Array> {
  return concat(encodeDomain('lem-lock-report-v1'), binding(b), await sha256(request), await sha256(sealed));
}

// The report's plaintext, only when that machine key signed it as the answer to this very request.
export async function openReport(
  b: SecretBinding,
  machineKey: Uint8Array,
  once: { priv: CryptoKey; pub: Uint8Array },
  request: Uint8Array,
  sealed: Uint8Array,
  sig: Uint8Array,
): Promise<Uint8Array | null> {
  try {
    if (!(await verifyEd25519(machineKey, await reportMessage(b, request, sealed), sig))) return null;
  } catch {
    return null;
  }
  return openBox('lem-lock-answer-v1', b, once.priv, once.pub, sealed);
}
