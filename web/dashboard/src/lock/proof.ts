// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What this browser signs, with the key its pass names, for each connection, operation and request
// for a machine's operation secret.

import { encodeDomain } from '@lem/runtime/lem-protocol.js';
import { concat, LockError, sha256 } from './codec';
import { challenge } from './statements';

const MAX_TRANSCRIPT = 65536;

// pass: the encoded pass, without its assertion.
export async function connectionMessage(pass: Uint8Array, transcript: Uint8Array): Promise<Uint8Array> {
  if (transcript.length < 1 || transcript.length > MAX_TRANSCRIPT) throw new LockError('size');
  return concat(encodeDomain('lem-lock-connection-v1'), await challenge(pass), await sha256(transcript));
}

export async function operationMessage(pass: Uint8Array, requestHash: Uint8Array): Promise<Uint8Array> {
  if (requestHash.length !== 32) throw new LockError('size');
  return concat(encodeDomain('lem-lock-operation-v1'), await challenge(pass), requestHash);
}

// For asking a machine for its operation secret.
export async function secretMessage(pass: Uint8Array, requestHash: Uint8Array): Promise<Uint8Array> {
  if (requestHash.length !== 32) throw new LockError('size');
  return concat(encodeDomain('lem-lock-secret-v1'), await challenge(pass), requestHash);
}

const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

// WebCrypto returns either of the two signatures that verify; a machine takes only the one whose s
// is in the lower half.
export function lowS(sig: Uint8Array): Uint8Array {
  if (sig.length !== 64) throw new LockError('size');
  let s = 0n;
  for (const b of sig.subarray(32)) s = (s << 8n) | BigInt(b);
  if (s <= P256_ORDER >> 1n) return sig;
  s = P256_ORDER - s;
  const out = new Uint8Array(sig);
  for (let i = 63; i >= 32; i--, s >>= 8n) out[i] = Number(s & 0xffn);
  return out;
}

export async function signProof(key: CryptoKey, message: Uint8Array): Promise<Uint8Array> {
  return lowS(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, message)));
}
