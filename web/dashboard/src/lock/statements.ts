// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// What a passkey signs for Lock: a pass for one browser's key, or a change to the set of passkeys
// itself; and the first set, which nothing signs.

import { encodeDomain, validateOrigin } from '@lem/runtime/lem-protocol.js';
import { concat, LockError, prefixed, sha256, text, u32, u64 } from './codec';

export const ES256 = -7;
export const RS256 = -257;

export interface Passkey {
  credentialId: Uint8Array;
  // A COSE algorithm identifier: ES256 or RS256.
  algorithm: number;
  // SubjectPublicKeyInfo, as getPublicKey() returns it.
  publicKey: Uint8Array;
  // Unix seconds, like every time here.
  addedAt: number;
}

export interface Pass {
  accountId: string;
  // Uncompressed P-256, as WebCrypto exports it raw.
  browserKey: Uint8Array;
  issuedAt: number;
  notAfter: number;
  epoch: number;
}

export interface First {
  accountId: string;
  rpId: string;
  origins: readonly string[];
  passkeys: readonly Passkey[];
}

export interface Change extends First {
  seq: number;
  epoch: number;
  locked: boolean;
}

const MAX_PASSKEYS = 8;
const MAX_ORIGINS = 8;

function account(s: string): Uint8Array {
  if (!/^[\x21-\x7e]{1,255}$/.test(s)) throw new LockError('account-id');
  return prefixed(text(s));
}

function time(n: number): Uint8Array {
  if (!Number.isSafeInteger(n) || n < 0) throw new LockError('number');
  return u64(n);
}

function count(n: number): Uint8Array {
  if (!Number.isInteger(n) || n < 1 || n > 0xffffffff) throw new LockError('number');
  return u32(n);
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

const startsWith = (b: Uint8Array, prefix: readonly number[], at = 0) =>
  prefix.every((v, i) => b[at + i] === v);

// SubjectPublicKeyInfo up to an uncompressed P-256 point.
const P256_SPKI = [
  0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48,
  0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00, 0x04,
];
// SubjectPublicKeyInfo's algorithm for RSA, after an outer length of two bytes.
const RSA_ALGORITHM = [
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
];

// The modulus's size, or 0 for a key that is not RSA or is far below 2048 bits. From about there
// every length before the modulus takes two bytes, so it always stands at the same place.
function rsaBits(b: Uint8Array): number {
  if (!startsWith(b, [0x30, 0x82]) || !startsWith(b, RSA_ALGORITHM, 4)) return 0;
  if (!startsWith(b, [0x02, 0x82], 28)) return 0;
  const length = ((b[30] ?? 0) << 8) | (b[31] ?? 0);
  return length * 8 - Math.clz32(b[32] ?? 0) + 24;
}

// The key's shape, so that a passkey the machines would refuse is refused where it is made. The
// machines alone check that it is a key.
function checkKey(p: Passkey) {
  if (p.algorithm === ES256) {
    if (p.publicKey.length !== 91 || !startsWith(p.publicKey, P256_SPKI)) throw new LockError('public-key');
  } else if (p.algorithm === RS256) {
    const bits = rsaBits(p.publicKey);
    if (bits < 2048 || bits > 4096) throw new LockError('public-key');
  } else {
    throw new LockError('algorithm');
  }
}

export function checkPasskey(p: Passkey) {
  if (p.credentialId.length < 16 || p.credentialId.length > 1023) throw new LockError('passkeys');
  time(p.addedAt);
  checkKey(p);
}

const RP_ID = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function checkOrigin(origin: string, rpId: string) {
  try {
    validateOrigin(origin);
  } catch {
    throw new LockError('origins');
  }
  const host = origin.slice('https://'.length).replace(/:.*$/, '');
  if (host !== rpId && !host.endsWith(`.${rpId}`)) throw new LockError('origins');
}

function trust(f: First): Uint8Array {
  if (f.rpId.length > 253 || !RP_ID.test(f.rpId)) throw new LockError('rp-id');
  if (f.origins.length < 1 || f.origins.length > MAX_ORIGINS) throw new LockError('origins');
  if (new Set(f.origins).size !== f.origins.length) throw new LockError('origins');
  for (const o of f.origins) checkOrigin(o, f.rpId);
  if (f.passkeys.length < 1 || f.passkeys.length > MAX_PASSKEYS) throw new LockError('passkeys');
  f.passkeys.forEach((p, i) => {
    checkPasskey(p);
    for (const q of f.passkeys.slice(0, i))
      if (same(p.credentialId, q.credentialId) || same(p.publicKey, q.publicKey))
        throw new LockError('passkeys');
  });
  return concat(
    prefixed(text(f.rpId)),
    Uint8Array.of(f.origins.length),
    ...f.origins.map((o) => prefixed(text(o))),
    Uint8Array.of(f.passkeys.length),
    ...f.passkeys.map((p) =>
      concat(prefixed(p.credentialId), u32(p.algorithm >>> 0), prefixed(p.publicKey), u64(p.addedAt)),
    ),
  );
}

export function encodePass(p: Pass): Uint8Array {
  const id = account(p.accountId);
  if (p.browserKey.length !== 65 || p.browserKey[0] !== 4) throw new LockError('browser-key');
  return concat(
    encodeDomain('lem-lock-pass-v1'),
    id,
    prefixed(p.browserKey),
    time(p.issuedAt),
    time(p.notAfter),
    count(p.epoch),
  );
}

export function encodeChange(c: Change): Uint8Array {
  return concat(
    encodeDomain('lem-lock-change-v1'),
    account(c.accountId),
    count(c.seq),
    count(c.epoch),
    Uint8Array.of(c.locked ? 1 : 0),
    trust(c),
  );
}

export function encodeFirst(f: First): Uint8Array {
  return concat(encodeDomain('lem-lock-first-v1'), account(f.accountId), trust(f));
}

// What the passkey signs for an encoded statement.
export const challenge = (statement: Uint8Array): Promise<Uint8Array> => sha256(statement);
