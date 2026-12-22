// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What this browser signs, with the key its pass names, for each connection, operation and request
// for a machine's operation secret.

// It is built here from named values, so nothing is ever signed that is not spelled out.

import { encodeDomain, validateOrigin } from '@lem/runtime/lem-protocol.js';
import { concat, isId, LockError, prefixed, text, u32, u64 } from './codec';
import { challenge } from './statements';

export interface Machine {
  cpOrigin: string;
  accountId: string;
  machineId: string;
  keyVersion: number;
}

// Where a proof is for, and under what.
export interface Binding extends Machine {
  // The head of the state this browser believes current.
  head: Uint8Array;
  // The statement the passkey signed, without its assertion: the pass, or the first state or change
  // that holds it.
  pass: Uint8Array;
}

export interface ConnectionProof extends Binding {
  connectionId: string;
  permitHash: Uint8Array;
  resource: string;
  action: string;
  // Of both ends' certificates, SHA-256.
  hostFingerprint: Uint8Array;
  browserFingerprint: Uint8Array;
}

export interface OperationProof extends Binding {
  requestHash: Uint8Array;
  // The sealed document's own key and not_after, in milliseconds.
  key: string;
  notAfter: number;
}

export interface SecretProof extends Binding {
  // Over the one-time key the secret is sealed to.
  requestHash: Uint8Array;
}

export function id(s: string): Uint8Array {
  if (!isId(s)) throw new LockError('binding');
  return prefixed(text(s));
}

export function hash(b: Uint8Array): Uint8Array {
  if (b.length !== 32) throw new LockError('binding');
  return b;
}

export function machineMessage(tag: string, b: Machine): Uint8Array {
  try {
    validateOrigin(b.cpOrigin);
  } catch {
    throw new LockError('binding');
  }
  if (!Number.isInteger(b.keyVersion) || b.keyVersion < 1 || b.keyVersion > 0xffffffff)
    throw new LockError('binding');
  return concat(encodeDomain(tag), id(b.cpOrigin), id(b.accountId), id(b.machineId), u32(b.keyVersion));
}

async function message(tag: string, b: Binding, ...rest: readonly Uint8Array[]): Promise<Uint8Array> {
  return concat(machineMessage(tag, b), hash(b.head), await challenge(b.pass), ...rest);
}

export async function connectionMessage(p: ConnectionProof): Promise<Uint8Array> {
  return message(
    'lem-lock-connection-v1',
    p,
    id(p.connectionId),
    hash(p.permitHash),
    id(p.resource),
    id(p.action),
    hash(p.hostFingerprint),
    hash(p.browserFingerprint),
  );
}

export async function operationMessage(p: OperationProof): Promise<Uint8Array> {
  if (!Number.isSafeInteger(p.notAfter) || p.notAfter < 0) throw new LockError('binding');
  return message('lem-lock-operation-v1', p, hash(p.requestHash), id(p.key), u64(p.notAfter));
}

// For asking a machine for its operation secret.
export async function secretMessage(p: SecretProof): Promise<Uint8Array> {
  return message('lem-lock-secret-v1', p, hash(p.requestHash));
}

const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

const sOf = (sig: Uint8Array): bigint => {
  let s = 0n;
  for (const b of sig.subarray(32)) s = (s << 8n) | BigInt(b);
  return s;
};

// WebCrypto returns either of the two signatures that verify; a machine takes only the one whose s
// is in the lower half.
export function lowS(sig: Uint8Array): Uint8Array {
  if (sig.length !== 64) throw new LockError('size');
  let s = sOf(sig);
  if (s <= P256_ORDER >> 1n) return sig;
  s = P256_ORDER - s;
  const out = new Uint8Array(sig);
  for (let i = 63; i >= 32; i--, s >>= 8n) out[i] = Number(s & 0xffn);
  return out;
}

export async function signProof(key: CryptoKey, message: Uint8Array): Promise<Uint8Array> {
  return lowS(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, message)));
}

// Throws for a point off the curve, and for the hybrid form, which WebCrypto may take and machines
// refuse.
export async function importBrowserKey(key: Uint8Array): Promise<CryptoKey> {
  if (key[0] !== 4) throw new LockError('browser-key');
  try {
    const curve = { name: 'ECDSA', namedCurve: 'P-256' };
    return await crypto.subtle.importKey('raw', new Uint8Array(key), curve, false, ['verify']);
  } catch {
    throw new LockError('browser-key');
  }
}

// Whether the browser that holds this key signed it, with the one signature a machine takes.
export async function verifyBrowser(key: Uint8Array, message: Uint8Array, sig: Uint8Array): Promise<boolean> {
  if (sig.length !== 64 || sOf(sig) > P256_ORDER >> 1n) return false;
  const k = await importBrowserKey(key).catch(() => null);
  if (k === null) return false;
  const alg = { name: 'ECDSA', hash: 'SHA-256' };
  return crypto.subtle.verify(alg, k, new Uint8Array(sig), new Uint8Array(message));
}
